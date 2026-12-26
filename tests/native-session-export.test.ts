import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionSeq, SessionLogOffset, SESSION_FORMAT_VERSION, type SessionEvent } from '@deepseek-ai/dsh-session'
import { MessageId } from '@deepseek-ai/dsh-llm'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import { readSessionConversation, sessionExportSource, type SessionExportSource } from '../src/host/session-export.ts'
import { conversationMarkdown } from '../src/client/conversation-markdown.ts'

function fixture() {
  const signal = new AbortController().signal
  const events: SessionEvent[] = [{ type: 'user/message', seq: SessionSeq(0), time: 1, surfaceOp: 'append',
    data: { id: MessageId('prompt'), role: 'user', source: { kind: 'user' }, content: [
      { type: 'text', text: 'preserve this conversation' },
      { type: 'image', attachment: { attachmentId: AttachmentId('image'), bytes: 3, width: 1, height: 1, mediaType: 'image/png' } },
    ] } }]
  const inspect = vi.fn<SessionExportSource['inspect']>(async (id: SessionId) => ({ meta: { version: SESSION_FORMAT_VERSION, id, createdAt: 1, isSeeded: false },
    inheritedEventCount: SessionLogOffset(0), events }))
  const source: SessionExportSource = { inspect, presenter: async () => ({ present: () => undefined, async [Symbol.asyncDispose]() {} }) }
  return { source, signal, events, inspect }
}

describe('native logical Session export', () => {
  it('reads one detached session-query snapshot and preserves inherited history', async () => {
    const ctx = new Context()
    const { signal, events } = fixture()
    const id = SessionId('fork')
    const session = { version: SESSION_FORMAT_VERSION, id, createdAt: 1, isSeeded: true } as const
    const inheritedEventCount = SessionLogOffset(1)
    const readSession = vi.fn<Context['sessionQuery']['readSession']>(async () => ({ session, inheritedEventCount, events }))
    ctx.provide('sessionQuery')
    ctx.set('sessionQuery', { readSession })
    try {
      expect(await sessionExportSource(ctx).inspect(id, signal)).toEqual({ meta: session, inheritedEventCount, events })
      expect(readSession).toHaveBeenCalledExactlyOnceWith(id)
    } finally { await ctx.fiber.dispose() }
  })

  it('rejects a cancelled query or mismatched header before acquiring a presenter', async () => {
    const ctx = new Context()
    const { signal, events } = fixture()
    const controller = new AbortController()
    const session = { version: SESSION_FORMAT_VERSION, id: SessionId('other'), createdAt: 1, isSeeded: false } as const
    const readSession = vi.fn<Context['sessionQuery']['readSession']>(async () => ({
      session, inheritedEventCount: SessionLogOffset(0), events,
    }))
    ctx.provide('sessionQuery')
    ctx.set('sessionQuery', { readSession })
    const source = sessionExportSource(ctx)
    const presenter = vi.spyOn(source, 'presenter')
    try {
      const pending = readSessionConversation(source, 'root', controller.signal)
      controller.abort(new Error('cancelled during query'))
      await expect(pending).rejects.toThrow('cancelled during query')
      await expect(readSessionConversation(source, 'root', signal)).rejects.toThrow('Session export identity mismatch')
      expect(presenter).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('reads a complete authoritative conversation without a legacy ZIP parser', async () => {
    const f = fixture()
    const snapshot = await readSessionConversation(f.source, 'root', f.signal)
    expect(conversationMarkdown(snapshot.title, snapshot.nodes)).toContain('preserve this conversation')
    expect(f.inspect).toHaveBeenCalledWith('root', f.signal)
  })

  it('keeps append-origin human history when a model-context replacement exists', async () => {
    const f = fixture()
    const first = f.events[0]!
    if (first.type !== 'user/message') throw new Error('fixture must be a user message')
    f.events.push({ ...first, seq: SessionSeq(1), surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) } })
    const snapshot = await readSessionConversation(f.source, 'root', f.signal)
    const markdown = conversationMarkdown(snapshot.title, snapshot.nodes)
    expect(markdown.match(/preserve this conversation/gu)).toHaveLength(1)
  })

  it('honors cancellation before inspecting any Session', async () => {
    const f = fixture()
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(readSessionConversation(f.source, 'root', controller.signal)).rejects.toThrow('cancelled')
    expect(f.inspect).not.toHaveBeenCalled()
  })
})

it.each([true, false])('exports flat V4 tool content and failure state: isError=%s', async isError => {
  const { sessionV4Fixture } = await import('./helpers/session-v4-fixture.ts')
  const f = sessionV4Fixture(isError)
  const release = vi.fn(async () => {})
  const source: SessionExportSource = { inspect: async () => f.inspection,
    presenter: async () => ({ present: () => ({ card: 'generic', title: 'Write file', kind: 'edit', locations: [{ path: 'output.txt' }] }), [Symbol.asyncDispose]: release }) }
  const snapshot = await readSessionConversation(source, f.id, new AbortController().signal)
  const result = f.events.find(event => event.type === 'tool/result')
  if (result?.type !== 'tool/result') throw new Error('Missing tool result fixture')
  expect(snapshot.nodes).toContainEqual({ kind: 'tool-result', content: result.data.message.content, isError })
  expect(conversationMarkdown(snapshot.title, snapshot.nodes)).toContain(isError ? '## Tool result (error)\n\npermission denied' : '## Tool result\n\nwritten')
  expect(snapshot.producedFiles).toEqual(isError ? [] : [{ turn: 1, paths: ['output.txt'] }])
  expect(release).toHaveBeenCalledOnce()
})

it('releases the cold presenter after conversion fails', async () => {
  const f = fixture()
  const release = vi.fn(async () => {})
  f.source.presenter = async () => ({ present: () => undefined, [Symbol.asyncDispose]: release })
  // An inspection implementation failure must still end the acquired lease.
  Object.defineProperty(f.events, Symbol.iterator, { value: () => { throw new Error('conversion failed') } })
  await expect(readSessionConversation(f.source, 'root', f.signal)).rejects.toThrow('conversion failed')
  expect(release).toHaveBeenCalledOnce()
})
