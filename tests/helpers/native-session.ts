import type { Context } from '@deepseek-ai/cordis'
import { checkSessionLog, type SessionHeader, type SessionHeaderMeta, type SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService, type SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'
import { SessionStore } from '@deepseek-ai/dsh-session-store'

/** Use the published in-memory log and lifecycle without opening any persisted Sessions. */
export function nativeSessions(ctx: Context, packages = { checkSessionLog, SessionStore, SessionDataService, ArraySessionData }) {
  class FixtureSessionData extends packages.SessionDataService {
    protected async createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<ArraySessionData> {
      const log = packages.checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot')
      return new packages.ArraySessionData(log, this)
    }

    async open(): Promise<never> { throw new Error('Fixture sessions have no persistence') }
  }

  const data = new FixtureSessionData(ctx)
  const store = new packages.SessionStore(ctx)
  return {
    async create(id: SessionId, meta?: SessionHeaderMeta) {
      const session = store.prepare(await data.create(id, meta), { mode: 'create' })
      ctx.effect(() => store.enter(session))
      store.announce(session)
      return session
    },
  }
}
