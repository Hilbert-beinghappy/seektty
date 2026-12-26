import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'

/** Load the official Host constructor independently of the vendored client transport alias. */
export function nativePeer(ctx: Context): PeerScope {
  const { Peer } = createRequire(import.meta.url)('@deepseek-ai/dsh-client-connection')
  return new Peer(ctx, { principal: { kind: 'owner' } })
}
