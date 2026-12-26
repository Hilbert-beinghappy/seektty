import { nativeSessions } from '../helpers/native-session.ts'

/** Keep Session services and Cordis in the same isolated official installation. */
export async function officialSessions(ctx, load) {
  const [{ checkSessionLog }, { SessionStore }, { SessionDataService, ArraySessionData }] = await Promise.all([
    load('@deepseek-ai/dsh-session'), load('@deepseek-ai/dsh-session-store'), load('@deepseek-ai/dsh-session-data'),
  ])
  return nativeSessions(ctx, { checkSessionLog, SessionStore, SessionDataService, ArraySessionData })
}
