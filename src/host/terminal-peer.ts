import type { Context } from '@deepseek-ai/cordis'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type { InvokeRemoteRequest, TypertGateway } from '@deepseek-ai/dsh-api-gateway/types'

const peers = new WeakMap<Context, PeerScope>()

/** The local terminal is an in-process Host client. Connection owns the scope
 * and disposes it with the reading Cordis Context. Never accept a wire peer. */
export function terminalPeer(ctx: Context): PeerScope {
  const current = peers.get(ctx)
  if (current) return current
  // Scoped Cordis consumers can read an optional service through get() even
  // when no direct getter was injected. Plain host handles own the field.
  const connection = ctx.get?.('connection') ?? (Object.hasOwn(ctx, 'connection') ? ctx.connection : undefined)
  if (typeof connection?.createPeer !== 'function') throw new Error('Terminal Connection is unavailable')
  const peer = connection.createPeer({ principal: { kind: 'owner' } })
  peers.set(ctx, peer)
  return peer
}

export interface TerminalGateway {
  invoke(request: Omit<InvokeRemoteRequest, 'peer'>): ReturnType<TypertGateway['invoke']>
  stream(request: Omit<InvokeRemoteRequest, 'peer'>): ReturnType<TypertGateway['stream']>
}

/** Bind at the transport boundary so a retained terminal request cannot
 * substitute a caller or outlive the owning connection. */
export function terminalGateway(ctx: Context): TerminalGateway {
  return {
    invoke: request => ctx.typertGateway.invoke({ ...request, peer: terminalPeer(ctx) }),
    stream: request => ctx.typertGateway.stream({ ...request, peer: terminalPeer(ctx) }),
  }
}
