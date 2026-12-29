/** Optional published speech descriptor admission: tested dsh 0.4.0-rc.1 only.
 * Uses the installed descriptor codecs and existing Gateway authentication.
 * No optional plugin dependency, credential, route or download protocol is added.
 */
import type { Context } from '@deepseek-ai/cordis'
import { terminalPeer } from './terminal-peer.ts'
import type {} from '@deepseek-ai/dsh-typert-registry'
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { RemoteOperationScope } from '../client/remote-operation.ts'
import { UnknownSpeechOutcome, type SpeechMethod, type WavSpeechPort, type SpeechCatalog, type SpeechTranscript } from '../client/speech-contract.ts'
import type { OptionalViewScope } from '../client/optional-view-lifetime.ts'

const pkg = '@deepseek-ai/dsh-experimental-api-speech-to-text'
const core = '@deepseek-ai/dsh-experimental-speech-to-text/types#'
const parameters: Record<SpeechMethod, readonly [name: string, typeSymbol: string, optional?: true][]> = {
  catalog: [], follow: [],
  cancelPreparation: [['providerId', `${core}SpeechProviderId`]],
  configure: [['patch', `${core}SpeechSelectionPatch`]],
  prepare: [['providerId', `${core}SpeechProviderId`], ['options', `${core}SpeechPreparationOptions`, true]],
  transcribe: [['request', `${pkg}/types#TranscriptionRequest`]],
}
function strictCodec(codec: InvocationDescriptor['result'], typeSymbol: string): boolean {
  return codec.mode === 'strict' && codec.typeSymbol === typeSymbol && typeof codec.create === 'function'
    && codec.decode === undefined && codec.encode === undefined
}
// dsh 0.4.0-rc.1 exposes codec fields through getters. Inspect the public
// invocation contract directly, without serializing runtime caches or docs.
function matchesSpeechDescriptor(d: InvocationDescriptor, method: SpeechMethod): boolean {
  const expected = parameters[method]
  const result = method === 'catalog' || method === 'follow' ? `${pkg}/types#SpeechCatalog`
    : method === 'transcribe' ? `${core}Transcript` : `${pkg}#speech/${method}:result`
  return d.id === `${pkg}#speech/${method}` && d.service === 'speechController'
    && d.namespace === 'speech' && d.method === method && d.implementation === undefined
    && d.invocation.kind === 'direct' && d.scope === undefined && d.uplink === undefined
    && d.mode === (method === 'follow' ? 'stream' : undefined)
    && (method === 'follow' || method === 'transcribe' ? d.cancellation?.parameter === 'signal' : d.cancellation === undefined)
    && d.parameters.length === expected.length && expected.every(([name, symbol, optional], index) => {
      const p = d.parameters[index]!
      return p.name === name && p.wire === name && p.source === 'json' && p.lookup === undefined
        && p.acceptsUndefined === optional && strictCodec(p.codec, symbol)
    }) && strictCodec(d.result, result)
}
function parse(codec: InvocationDescriptor['result'], value: unknown): unknown {
  if (codec.mode !== 'strict') throw new Error('Published speech strict codec unavailable')
  return codec.create().parse(value)
}

export function createWavSpeechPort(ctx: Context, target: OptionalViewScope, current: () => OptionalViewScope,
  timeoutMs = 15_000): WavSpeechPort {
  const bound = { ...target }
  const reason = (method: SpeechMethod): string | undefined => {
    const scope = current()
    if (!bound.ready || !scope.ready || !bound.sessionId || scope.sessionId !== bound.sessionId || scope.generation !== bound.generation) return 'Speech Session/connection changed; refresh'
    try {
      const descriptor = ctx.get('typert')?.local.get(`speech/${method}`)
      if (!descriptor || !matchesSpeechDescriptor(descriptor, method)) return 'Published speech descriptor absent or incompatible (tested dsh 0.4.0-rc.1)'
      const receiver: unknown = ctx.get('speechController' as never)
      if (!receiver || typeof Reflect.get(Object(receiver), method) !== 'function'
        || typeof ctx.get('typertGateway')?.[method === 'follow' ? 'stream' : 'invoke'] !== 'function') return 'Native speech service/Gateway is not mounted'
    } catch { return 'Speech capability is unknown' }
    return undefined
  }
  const descriptor = (method: SpeechMethod): InvocationDescriptor => {
    const unavailable = reason(method)
    if (unavailable) throw new Error(unavailable)
    return ctx.get('typert')!.local.get(`speech/${method}`)!
  }
  const invoke = async <T>(method: Exclude<SpeechMethod, 'follow'>, args: Record<string, unknown>, signal: AbortSignal): Promise<T> => {
    let sent = false, refused = false
    try { return await new RemoteOperationScope().run(async inner => {
      const d = descriptor(method)
      const wire = Object.fromEntries(d.parameters.map(p => [p.wire, parse(p.codec, args[p.wire])]))
      inner.throwIfAborted()
      const peer = terminalPeer(ctx)
      inner.throwIfAborted(); sent = true
      let value: unknown
      try { value = await ctx.get('typertGateway')!.invoke({ peer, namespace: 'speech', method, args: wire, signal: inner }) }
      catch (error) { refused = remoteErrorOf(error) !== undefined; throw error }
      inner.throwIfAborted(); descriptor(method)
      return parse(d.result, value) as T
    }, timeoutMs, signal) } catch (error) {
      if (method !== 'catalog' && sent && !refused) throw new UnknownSpeechOutcome(`speech/${method}`, error)
      throw error
    }
  }
  return { reason,
    catalog: signal => invoke<SpeechCatalog>('catalog', {}, signal),
    configure: (patch, signal) => invoke('configure', { patch }, signal),
    prepare: (providerId, options, signal) => invoke('prepare', { providerId, options }, signal),
    cancelPreparation: (providerId, signal) => invoke('cancelPreparation', { providerId }, signal),
    transcribe: (request, signal) => invoke<SpeechTranscript>('transcribe', { request }, signal),
    follow: async function* (signal) {
      const d = descriptor('follow')
      const observation = new AbortController()
      const abort = () => observation.abort(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
      let iterator: AsyncIterator<unknown> | undefined
      try {
        const stream = await new RemoteOperationScope().run(() => ctx.get('typertGateway')!.stream({ peer: terminalPeer(ctx), namespace: 'speech', method: 'follow', args: {}, signal: observation.signal }), timeoutMs, signal)
        iterator = stream[Symbol.asyncIterator]()
        while (true) {
          // Bounds a dead stream and suppresses every late/generation-obsolete observation.
          const row = await new RemoteOperationScope().run(() => iterator!.next(), timeoutMs, signal)
          signal.throwIfAborted(); descriptor('follow')
          if (row.done) return
          yield parse(d.result, row.value) as SpeechCatalog
        }
      } finally { observation.abort(); signal.removeEventListener('abort', abort); void iterator?.return?.().catch(() => {}) }
    },
  }
}
