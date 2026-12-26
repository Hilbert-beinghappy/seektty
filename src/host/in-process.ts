/** Network-free Host/Client carrier for one-process product surfaces. */

import { Context, Service } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type { RpcResult } from '@deepseek-ai/dsh-host-apiproxy/api'
import type {
  ClientConnectionRpc,
  ConnectionRpcEndpointMatcher,
  ConnectionRpcHandler,
  ConnectionRpcHandlerOptions,
  HostConnectionHandle,
  HostConnectionRpc,
} from '@deepseek-ai/dsh-client-connection'
import { terminalPeer } from './terminal-peer.ts'
import { ConnectionRpcRegistry } from './rpc-registry.ts'

/** Exact Fetch seam published by dsh-client-connection 0.1.5-rc.1. */
export interface NativeFetchRoute {
  readonly path: string
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
  readonly requestBody: 'buffered' | 'streaming'
  readonly fetch: (request: Request) => Promise<Response>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host Connection transport and RPC registrations. */
    connection: HostConnectionHandle
  }
}

/** Host handle exposed by the network-free Connection carrier. */
export interface InProcessConnectionHandle extends HostConnectionHandle {
  /** Client caller paired with this exact Host registry. */
  clientRpcFor(owner: Context): ClientConnectionRpc
}

/**
 * Owns an in-process logical RPC registry. The process boundary is already
 * loopback-trusted; authority policies remain part of each registration so a
 * later network carrier cannot silently weaken them.
 */
export class InProcessConnectionService extends Service implements InProcessConnectionHandle {
  private readonly registry = new ConnectionRpcRegistry()
  private readonly fetchRoutes = new Map<string, NativeFetchRoute>()

  /** Match the official 0.3 Connection lifecycle. The client alias is a
   * transport snapshot, so resolve Peer from the hosting dsh installation. */
  createPeer(options: Parameters<HostConnectionHandle['createPeer']>[0]): PeerScope {
    const { Peer }: { Peer: new (owner: Context, options: Parameters<HostConnectionHandle['createPeer']>[0]) => PeerScope }
      = createRequire(import.meta.url)('@deepseek-ai/dsh-client-connection')
    return new Peer(this.ctx, options)
  }

  /** Host-owned streaming upload routes remain entirely in-process. */
  get fetch() {
    const owner = this.ctx
    return { register: (route: NativeFetchRoute) => owner.effect(() => {
      if (!route.path.startsWith('/api/') && !route.path.startsWith('/api.')) throw new Error('Fetch route must be below /api')
      if (/[?#]/u.test(route.path) || route.methods.length === 0) throw new Error('Invalid exact Fetch route')
      if (this.fetchRoutes.has(route.path)) throw new Error(`Duplicate Fetch route: ${route.path}`)
      this.fetchRoutes.set(route.path, route)
      return () => { if (this.fetchRoutes.get(route.path) === route) this.fetchRoutes.delete(route.path) }
    }, `seektty: Fetch route ${route.path}`) }
  }

  createSharedFetchHandler(channel: '/api') {
    if (channel !== '/api') throw new Error('Unsupported shared Fetch channel')
    const routeFor = (method: string, url: URL) => {
      const route = this.fetchRoutes.get(url.pathname)
      return route?.methods.some(candidate => candidate === method) ? route : undefined
    }
    return {
      requestBodyMode: (request: { method: string; url: URL }) => routeFor(request.method, request.url)?.requestBody ?? 'buffered',
      fetch: async (request: Request): Promise<Response> => {
        request.signal.throwIfAborted()
        const route = routeFor(request.method, new URL(request.url))
        return route === undefined ? new Response('Not found', { status: 404 }) : route.fetch(request)
      },
    }
  }

  /** Client caller paired with this service's registry. */
  clientRpcFor(owner: Context): ClientConnectionRpc {
    const peer = terminalPeer(owner)
    return { call: (channel, endpoint, payload, signal) =>
      this.call(channel, endpoint, payload, peer, signal) }
  }

  /**
   * Provide the Host half without a Web server or listening socket.
   * @param ctx - owning Host Cordis context.
   */
  constructor(ctx: Context) {
    super(ctx, 'connection')
  }

  /** Generic channel registry scoped to the Context reading this service. */
  get rpc(): HostConnectionRpc {
    const owner = this.ctx
    return {
      handle: (channel, handler, options) => this.register(owner, channel, handler, options),
      intercept: (channel, matches, handler, options) =>
        this.registerInterceptor(owner, channel, matches, handler, options),
    }
  }

  private register(
    owner: Context,
    channel: string,
    handler: ConnectionRpcHandler,
    options: ConnectionRpcHandlerOptions,
  ): () => Promise<void> {
    return owner.effect(
      () => this.registry.register(channel, handler, options),
      `client-connection-in-process: ${channel} rpc channel`,
    )
  }

  private registerInterceptor(
    owner: Context,
    channel: '/api',
    matches: ConnectionRpcEndpointMatcher,
    handler: ConnectionRpcHandler,
    options: ConnectionRpcHandlerOptions,
  ): () => Promise<void> {
    return owner.effect(
      () => this.registry.intercept(channel, matches, handler, options),
      `client-connection-in-process: ${channel} rpc interceptor`,
    )
  }

  private async call(
    channel: string,
    endpoint: string,
    payload: unknown,
    peer: PeerScope,
    caller?: AbortSignal,
  ): Promise<RpcResult<unknown>> {
    const signal = caller ? AbortSignal.any([caller, peer.signal]) : peer.signal
    signal.throwIfAborted()
    try {
      return await abortInProcessCall(
        inner => this.registry.dispatch(channel, endpoint, payload, inner, peer),
        signal,
      )
    } catch (error) {
      if (signal.aborted) throw abortReason(signal)
      throw new Error(
        `transport failure for ${channel}/${endpoint}: handler failure: ${String(error)}`,
        { cause: error },
      )
    }
  }
}

/** Stable Cordis plugin name. */
export const name = 'client-connection-in-process'

/** Required services (none — this is a network-free transport root). */
export const inject: string[] = []

/**
 * Provide one in-process Connection service.
 * @param ctx - Host Cordis context.
 */
export function apply(ctx: Context): void {
  new InProcessConnectionService(ctx)
}

/**
 * Run one RPC handler under a caller AbortSignal, aborting the handler when
 * the wrapper is cancelled instead of only rejecting the outer promise.
 * @param run - handler invocation that observes the inner signal.
 * @param signal - caller cancellation signal.
 */
export function abortInProcessCall<T>(
  run: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const inner = new AbortController()
  const combined = AbortSignal.any([signal, inner.signal])
  const pending = run(combined)
  return abortable(pending, signal, () => {
    if (!inner.signal.aborted) inner.abort(signal.reason)
  })
}

function abortable<T>(
  pending: Promise<T>,
  signal: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      onAbort?.()
      reject(abortReason(signal))
    }
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener('abort', abort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('connection request aborted', { cause: signal.reason })
}
