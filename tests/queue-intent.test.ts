import { afterEach, describe, expect, it, vi } from 'vitest'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import type { QueuedMessage } from '@deepseek-ai/dsh-client-runtime/node-client'
import { MessageId } from '@deepseek-ai/dsh-llm'
import type { Component, TUI } from '@mariozechner/pi-tui'
import { SessionQueueMirror } from '../vendor/client-runtime/client/sessions/queue-mirror.js'
import { TuiActions, type TuiActionHost } from '../src/client/actions.ts'
import type { HarnessTuiCapabilities } from '../src/client/capabilities.ts'
import { setUiLocale } from '../src/client/locale.ts'
import { OverlayQueue, type OverlayChoice, type OverlayNavigation, type OverlayPrompts, type SelectOverlayRequest } from '../src/client/overlays.ts'

function message(id: string, placement: QueuedMessage['placement'] = 'queued'): QueuedMessage {
  return { id: MessageId(id), messageId: MessageId('message-' + id), placement, preview: id, text: id, content: [{ type: 'text', text: id }] }
}

function chat(turn: number) {
  return { timeline: { turnOrder: [turn], turns: new Map([[turn, { turn, status: 'open', start: { seq: turn * 5 } }]]) } }
}

/** Drive the public command through its navigation callbacks, with mutable Host snapshots. */
function fixture(rows = [message('first'), message('second')]) {
  const state = { sessionId: 'one', queue: rows, running: true, chat: chat(1) }
  const notice = vi.fn()
  const updateQueue = vi.fn(async (_id: string, _action: { kind: string }) => {})
  const active = () => ({ sessionId: state.sessionId, session: { getSnapshot: () => state } })
  const select = vi.fn(async (_request: SelectOverlayRequest) => ({ id: 'steer', label: '' }))
  const confirm = vi.fn(async () => true)
  const multilineInput = vi.fn(async () => 'revised')
  const run = vi.fn(async (_request: SelectOverlayRequest, _choose: (choice: OverlayChoice) => Promise<void>) => {})
  const controller = new AbortController()
  const nav = { selectPage: run, select, confirm, multilineInput, signal: controller.signal, updateChoices: vi.fn() }
  const overlays = { navigate: async (open: (nav: OverlayNavigation) => Promise<void>) => open(nav as unknown as OverlayNavigation) }
  const actions = new TuiActions(
    { active, updateQueue } as unknown as HarnessTuiCapabilities,
    { overlays, notice } as unknown as TuiActionHost,
  )
  async function open(onList: Parameters<typeof run.mockImplementation>[0]) {
    run.mockImplementation(onList)
    await actions.execute('queue', '')
    expect(run).toHaveBeenCalledOnce()
    // execute() reports thrown errors as notices. Let assertion failures surface directly.
    await run.mock.results[0]?.value
  }
  return { state, notice, updateQueue, select, confirm, multilineInput, open, actions, controller }
}

afterEach(() => { setUiLocale('zh') })

describe('queue action snapshots', () => {
  it('rejects an old selection when a different Session reuses an item id', async () => {
    const f = fixture()
    await f.open(async (request, choose) => {
      f.state.sessionId = 'two'
      await choose(request.choices[0]!)
    })
    expect(f.updateQueue).not.toHaveBeenCalled()
    expect(f.notice).toHaveBeenCalledWith(expect.stringContaining('会话'), 'warning')
  })

  it('does not rebind an open queue to another Session on refresh', async () => {
    const f = fixture()
    await f.open(async request => {
      f.state.sessionId = 'two'
      const refreshed = await request.refreshChoices!()
      expect(refreshed.choices).toHaveLength(1)
      expect(refreshed.choices[0]!.disabledReason).toMatch(/会话/u)
    })
    expect(f.notice).not.toHaveBeenCalled()
  })

  it('disables steering for an idle Session in the context menu as well as the list', async () => {
    setUiLocale('en')
    const f = fixture()
    f.state.running = false
    await f.open(async request => {
      const menu = f.actions.contextMenuFor(request.choices[0]!.contextTarget!)
      expect(menu?.nodes.find(node => node.id === 'steer')).toMatchObject({ disabledReason: expect.stringMatching(/turn/i) })
      expect(request.choices.find(row => row.id === '__all_steer__')!.disabledReason).toMatch(/turn/i)
    })
    expect(f.notice).not.toHaveBeenCalled()
  })

  it('does not steer a replacement message after the item menu opened', async () => {
    const f = fixture()
    f.select.mockImplementation(async () => {
      f.state.queue[0] = { ...message('first'), messageId: MessageId('new-message') }
      return { id: 'steer', label: '' }
    })
    await f.open(async (request, choose) => choose(request.choices[0]!))
    expect(f.updateQueue).not.toHaveBeenCalled()
    expect(f.notice).toHaveBeenCalledWith(expect.any(String), 'warning')
  })

  it('revalidates the original text after a context-menu edit, even if the message id is unchanged', async () => {
    const f = fixture()
    f.multilineInput.mockImplementation(async () => {
      f.state.queue[0] = { ...message('first'), text: 'edited elsewhere' }
      return 'my edit'
    })
    await f.open(async request => {
      const target = request.choices[0]!.contextTarget!
      await f.actions.executeContext({ target, actionId: 'edit' }, { multilineInput: f.multilineInput } as unknown as OverlayPrompts)
    })
    expect(f.multilineInput).toHaveBeenCalledOnce()
    expect(f.updateQueue).not.toHaveBeenCalled()
    expect(f.notice).toHaveBeenCalledWith(expect.any(String), 'warning')
  })

  it('steers just the selected occurrence and reports acceptance without claiming delivery', async () => {
    setUiLocale('en')
    const f = fixture()
    await f.open(async (request, choose) => choose(request.choices[1]!))
    expect(f.select.mock.calls[0]![0].choices[0]!.description).toMatch(/without (stopping|interrupting)/i)
    expect(f.updateQueue.mock.calls.map(([id, action]) => [id, action.kind])).toEqual([['second', 'steer']])
    expect(f.notice).toHaveBeenCalledWith(expect.stringMatching(/accepted.*steer/i), 'success')
  })

  it('does not steer after the running turn has ended', async () => {
    const f = fixture()
    f.select.mockImplementation(async () => {
      f.state.running = false
      return { id: 'steer', label: '' }
    })
    await f.open(async (request, choose) => choose(request.choices[0]!))
    expect(f.updateQueue).not.toHaveBeenCalled()
    expect(f.notice).toHaveBeenCalledWith(expect.any(String), 'warning')
  })

  it('does not steer the next turn when the Session stayed busy across a turn boundary', async () => {
    const f = fixture()
    f.select.mockImplementation(async () => {
      f.state.chat = chat(2)
      return { id: 'steer', label: '' }
    })
    await f.open(async (request, choose) => choose(request.choices[0]!))
    expect(f.updateQueue).not.toHaveBeenCalled()
    expect(f.notice).toHaveBeenCalledWith(expect.stringMatching(/轮次/u), 'warning')
  })

  it('stops a batch when the Host starts a different turn without an observed idle state', async () => {
    const f = fixture()
    f.updateQueue.mockImplementationOnce(async () => { f.state.chat = chat(2) })
    await f.open(async (request, choose) => choose(request.choices.find(row => row.id === '__all_steer__')!))
    expect(f.updateQueue.mock.calls.map(([id]) => id)).toEqual(['first'])
    expect(f.notice).toHaveBeenCalledWith(expect.stringMatching(/1.*未尝试.*1.*轮次/u), 'warning')
  })

  it('removes only still-queued items from the displayed batch and preserves new arrivals', async () => {
    const f = fixture([message('first'), message('second'), message('third'), message('ongoing', 'context')])
    f.confirm.mockImplementation(async () => {
      f.state.queue[1] = message('second', 'steering')
      return true
    })
    await f.open(async (request, choose) => {
      f.state.queue.push(message('new'))
      await choose(request.choices.find(row => row.id === '__clear__')!)
    })
    expect(f.updateQueue.mock.calls.map(([id, action]) => [id, action.kind])).toEqual([
      ['first', 'remove'], ['third', 'remove'],
    ])
    expect(f.notice).toHaveBeenCalledWith(expect.stringMatching(/2.*跳过.*1/u), 'warning')
  })

  it('skips a replaced image with the same preview but clears unchanged images after a queue refresh', async () => {
    const mirror = new SessionQueueMirror()
    function images(first: string) {
      mirror.replace([first, 'unchanged'].map((image, index) => ({
        id: MessageId(`row-${index}`), placement: 'queued',
        message: { id: MessageId(`message-${index}`), content: [{
          type: 'image', attachment: { attachmentId: AttachmentId(image), bytes: 3, width: 1, height: 1, mediaType: 'image/png' },
        }] },
      })))
      return [...mirror.snapshot()]
    }
    const f = fixture(images('original'))
    f.confirm.mockImplementation(async () => {
      f.state.queue = images('replacement')
      return true
    })
    await f.open(async (request, choose) => choose(request.choices.find(row => row.id === '__clear__')!))
    expect(f.updateQueue).toHaveBeenCalledExactlyOnceWith('row-1', { kind: 'remove' }, 'one')
  })

  it('stops a batch on Session change and never sends remaining ids to the new Session', async () => {
    const f = fixture()
    f.updateQueue.mockImplementationOnce(async () => { f.state.sessionId = 'two' })
    await f.open(async (request, choose) => choose(request.choices.find(row => row.id === '__all_steer__')!))
    expect(f.updateQueue.mock.calls.map(([id]) => id)).toEqual(['first'])
    expect(f.notice).toHaveBeenCalledWith(expect.stringMatching(/1.*未尝试.*1.*会话/u), 'warning')
  })

  it('stops after the in-flight action and reports the partial result on cancellation', async () => {
    const f = fixture()
    f.updateQueue.mockImplementationOnce(async () => { f.controller.abort() })
    await f.open(async (request, choose) => choose(request.choices.find(row => row.id === '__all_steer__')!))
    expect(f.updateQueue.mock.calls.map(([id]) => id)).toEqual(['first'])
    expect(f.notice).toHaveBeenCalledWith(expect.stringMatching(/1.*未尝试.*1.*取消/u), 'warning')
  })

  it('reports partial failure and leaves the unattempted remainder alone without retrying', async () => {
    const f = fixture([message('first'), message('second'), message('third')])
    f.updateQueue.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('offline'))
    await f.open(async (request, choose) => choose(request.choices.find(row => row.id === '__all_steer__')!))
    expect(f.updateQueue.mock.calls.map(([id]) => id)).toEqual(['first', 'second'])
    expect(f.notice).toHaveBeenCalledWith(expect.stringMatching(/1.*未确认.*1.*未尝试.*1.*offline/u), 'error')
  })
})

describe('queue navigation', () => {
  function openQueue() {
    vi.useFakeTimers()
    let mounted: Component
    const overlays = new OverlayQueue({
      showOverlay: (component: Component) => { mounted = component; return { hide: vi.fn() } },
      requestRender: vi.fn(),
      terminal: { rows: 24, cols: 80 },
    } as unknown as TUI)
    const state = { sessionId: 'one', queue: [message('first')], running: true, chat: chat(1) }
    const active = () => ({ sessionId: state.sessionId, session: { getSnapshot: () => ({ ...state }) } })
    const updateQueue = vi.fn(async () => undefined)
    const actions = new TuiActions(
      { active, updateQueue } as unknown as HarnessTuiCapabilities,
      { overlays, notice: vi.fn() } as unknown as TuiActionHost,
    )
    const pending = actions.execute('queue', '')
    const press = (key: string) => mounted.handleInput!(key)
    return { state, overlays, actions, updateQueue, pending, press, render: () => mounted.render(90).join('\n') }
  }

  afterEach(() => { vi.useRealTimers() })

  it('preserves a context menu generation until the displayed queue changes', async () => {
    const f = openQueue()
    await vi.advanceTimersByTimeAsync(0)
    const generation = f.overlays.activeGeneration()
    const target = f.overlays.contextTarget('queue:first')!
    expect(f.actions.contextMenuFor(target)?.nodes.some(node => node.id === 'edit')).toBe(true)
    await vi.advanceTimersByTimeAsync(2100)
    expect(f.overlays.activeGeneration()).toBe(generation)
    f.state.queue = [...f.state.queue, message('second')]
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.render()).toContain('second')
    expect(f.overlays.activeGeneration()).toBeGreaterThan(generation)
    f.press('\u001b')
    await f.pending
  })

  it('leaves a right-click editor alone, then refreshes its owner and accepts a keyboard selection', async () => {
    const f = openQueue()
    await vi.advanceTimersByTimeAsync(0)
    const target = f.overlays.contextTarget('queue:first')!
    const prompts = f.overlays.contextPrompts(f.overlays.activeGeneration())!
    const edit = f.actions.executeContext({ target, actionId: 'edit' }, prompts)
    expect(f.render()).toContain('编辑排队消息')
    f.state.queue = [...f.state.queue, message('second')]
    await vi.advanceTimersByTimeAsync(2100)
    expect(f.render()).toContain('编辑排队消息')
    f.press('\u001b')
    await edit
    await f.overlays.refreshContextPrompts(prompts)
    expect(f.render()).toContain('second')
    f.press('\u001b[B')
    f.press('\r')
    await vi.advanceTimersByTimeAsync(0)
    f.press('\r')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.updateQueue).toHaveBeenCalledExactlyOnceWith('second', { kind: 'steer' }, 'one')
    f.press('\u001b')
    await f.pending
  })
})
