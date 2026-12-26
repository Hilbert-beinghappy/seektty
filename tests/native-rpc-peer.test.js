import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import * as inProcess from '../src/host/in-process.ts'
import { terminalPeer } from '../src/host/terminal-peer.ts'

it('binds command RPC to the terminal Peer and rejects calls after disposal', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(inProcess)
    const connection = ctx.get('connection')
    const client = connection.clientRpcFor(ctx)
    const expected = terminalPeer(ctx)
    const seen = []
    const handler = async (_endpoint, _payload, signal, peer) => {
      expect(signal.aborted).toBe(false)
      seen.push(peer)
      return { ok: true, value: true }
    }
    connection.rpc.intercept('/api', () => true, handler, { authority: 'loopback' })
    await client.call('/api', 'commands/list', { peer: 'ignored' })
    await client.call('/api', 'commands/list', {}, new AbortController().signal)
    expect(seen).toHaveLength(2)
    expect(seen[0] === expected).toBe(true)
    expect(seen[1] === expected).toBe(true)
    await expected.dispose()
    await expect(client.call('/api', 'commands/list', {})).rejects.toThrow(/disposed/)
    expect(seen).toHaveLength(2)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('cancels pending native commands with their caller or terminal scope', async () => {
  const root = new Context()
  try {
    await root.plugin(inProcess)
    let owner
    const runner = await root.plugin({ name: 'terminal-runner-fixture', apply(ctx) { owner = ctx } })
    const connection = owner.get('connection')
    const client = connection.clientRpcFor(owner)
    const peer = terminalPeer(owner)
    const calls = []
    connection.rpc.handle('/fixture', async (_endpoint, _payload, signal) => {
      calls.push(signal)
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }, { authority: 'loopback' })
    const caller = new AbortController()
    const first = client.call('/fixture', 'wait', {}, caller.signal)
    caller.abort(new Error('caller cancelled'))
    await expect(first).rejects.toThrow('caller cancelled')
    expect(calls[0].aborted).toBe(true)
    expect(peer.signal.aborted).toBe(false)
    const second = expect(client.call('/fixture', 'wait', {})).rejects.toThrow(/disposed/)
    await runner.dispose()
    expect(peer.signal.aborted).toBe(true)
    expect(calls[1].aborted).toBe(true)
    await second
  } finally {
    await root.fiber.dispose()
  }
})
