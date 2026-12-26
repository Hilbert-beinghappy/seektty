/** Same-process optional capability ports. Never promotes a cold Agent or mounts a plugin. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-session-query'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { TuiManagementBridge } from '../protocol.ts'
import { nativeIdentity, nativeMcpResourcePort, nativeTeamBoardPort, nativeSubagentDescendantPort, nativeScheduleRemote, publishedScheduleMethods, teamLeadId } from './optional-native-views.ts'

const mailboxTypes = new Set(['team/message/queued', 'team/message/delivered'])

export function createOptionalManagementPorts(ctx: Context, peer: PeerScope): Pick<TuiManagementBridge, 'optionalViews'> {
  const service = (key: string): unknown => ctx.get(key as never)
  const caller = (id: string) => ctx.get('agents')?.get(SessionId(id))
  const team = (id: string) => nativeTeamBoardPort(() => service('agentTeams'), () => caller(id), async (teamId, signal) => {
    // Revalidate membership at the read boundary. An arbitrary ancestry/address is not authority.
    const agent = caller(id)
    const teams = service('agentTeams')
    if (agent === undefined || teams === undefined || teams === null) throw new Error('Team scope is unavailable')
    const treeIdentity = nativeIdentity(service('subagents'))
    const agentIdentity = nativeIdentity(agent)
    const teamsIdentity = nativeIdentity(teams)
    const requireLead = (): void => {
      const currentAgent = caller(id)
      const currentTeams = service('agentTeams')
      const tree = service('subagents')
      if (!currentAgent || nativeIdentity(currentAgent) !== agentIdentity || nativeIdentity(currentTeams) !== teamsIdentity
        || nativeIdentity(tree) !== treeIdentity) throw new Error('Team scope changed')
      if (teamLeadId(currentTeams, tree, currentAgent) !== teamId) throw new Error('Team Lead identity changed')
    }
    signal.throwIfAborted(); requireLead()
    const controller = ctx.get('sessionQuery')
    if (controller === undefined) throw new Error('Native Session journal reader is unavailable')
    using inspection = await controller.observeSession(SessionId(teamId), { signal, projectionMode: 'none' })
    signal.throwIfAborted(); requireLead()
    if (inspection.header.id !== teamId) throw new Error('Team journal identity mismatch')
    // A live Session can grow while its observation lease is held.
    const events = await inspection.data.readEvents(SessionLogOffset(0), SessionLogOffset(inspection.cursor + 1))
    signal.throwIfAborted(); requireLead()
    // Retain only mailbox evidence, never the rest of a Lead's conversation.
    return { teamId, events: structuredClone(events.filter(row => mailboxTypes.has(row.type))), complete: false }
  }, () => service('subagents'))
  return { optionalViews: {
    mcp: id => nativeMcpResourcePort(() => ctx.get('tools'), () => caller(id)),
    team,
    descendants: open => nativeSubagentDescendantPort(() => service('subagents'), open),
    scheduleMethods: () => publishedScheduleMethods(ctx.get('typert')?.local, service),
    schedule: nativeScheduleRemote(ctx.typertGateway, peer),
  } }
}
