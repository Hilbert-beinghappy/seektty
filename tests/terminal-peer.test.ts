import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { terminalGateway, terminalPeer } from '../src/host/terminal-peer.ts'
import { nativePeer } from './helpers/native-peer.ts'

describe('in-process terminal Peer', () => {
  it('reuses a scoped Connection Peer and leaves disposal to its owner', async () => {
    const root = new Context()
    const createPeer = vi.fn(() => nativePeer(root))
    let consumer!: Context
    try {
      await root.plugin({ name: 'fixture-connection', apply(ctx) { ctx.provide('connection', { createPeer }) } })
      await root.plugin({ name: 'terminal-consumer', apply(ctx) { consumer = ctx } })
      expect(() => consumer.connection).toThrow(/without inject/)
      const peer = terminalPeer(consumer)
      expect(terminalPeer(consumer)).toBe(peer)
      expect(createPeer).toHaveBeenCalledExactlyOnceWith({ principal: { kind: 'owner' } })
      expect(peer.signal.aborted).toBe(false)
    } finally { await root.fiber.dispose() }
    expect(createPeer.mock.results[0]?.value.signal.aborted).toBe(true)
  })

  it('binds unary and streaming requests to the same host-created Peer on a plain host handle', async () => {
    const root = new Context()
    onTestFinished(() => root.fiber.dispose())
    const peer = nativePeer(root)
    const createPeer = vi.fn(() => peer)
    const invoke = vi.fn(), stream = vi.fn()
    const ctx = { connection: { createPeer }, typertGateway: { invoke, stream } } as unknown as Context
    const gateway = terminalGateway(ctx)
    const request = { namespace: 'fixture', method: 'read', args: {}, peer: nativePeer(root) }
    await gateway.invoke(request)
    await gateway.stream(request)
    expect(invoke).toHaveBeenCalledExactlyOnceWith({ ...request, peer })
    expect(stream).toHaveBeenCalledExactlyOnceWith({ ...request, peer })
    expect(createPeer).toHaveBeenCalledOnce()
  })
})
