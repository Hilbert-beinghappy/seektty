/** Mount adapters for optional published dsh 0.3.0-rc.5 capabilities; never installs a plugin. */
import { randomUUID } from 'node:crypto'
import { symbols } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { PeerScope, TypertLocalRegistry } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway/types'
import type { McpResourcePort, McpResourceTool } from '../client/mcp-resource-view.ts'
import type { TeamBoardPort, TeamLeadJournal } from '../client/team-view.ts'
import type { ScheduleRemote } from '../client/schedule-view.ts'
import type { SubagentDescendantPort } from '../client/subagent-catalog-view.ts'
const SCHEDULE_ENDPOINTS = ['schedule/catalog', 'schedule/list', 'schedule/history', 'schedule/edit'] as const
function method(receiver: unknown, name: string): ((...args: unknown[]) => unknown) | undefined {
  if ((typeof receiver !== 'object' || receiver === null) && typeof receiver !== 'function') return undefined
  const fn: unknown = Reflect.get(receiver, name)
  return typeof fn === 'function' ? (...args) => Reflect.apply(fn, receiver, args) : undefined
}
export function publishedScheduleMethods(local: Pick<TypertLocalRegistry, 'get'> | undefined, service: (key: string) => unknown): ReadonlySet<string> | undefined {
  if (local === undefined) return undefined
  const available = new Set<string>()
  for (const endpoint of SCHEDULE_ENDPOINTS) {
    const descriptor = local.get(endpoint)
    if (descriptor === undefined || descriptor.service !== 'schedule' || `${descriptor.namespace}/${descriptor.method}` !== endpoint || descriptor.invocation.kind !== 'direct') continue
    if (method(service(descriptor.service), descriptor.implementation ?? descriptor.method) !== undefined) available.add(endpoint)
  }
  return available
}
/** Gateway validates official descriptor args/results and cancellation; no hand-written Schedule Host API. */
export function nativeScheduleRemote(gateway: Pick<TypertGateway, 'invoke'>, peer: PeerScope): ScheduleRemote {
  const call = async (method: string, request?: unknown, signal?: AbortSignal) => ({ ok: true as const, value: await gateway.invoke({ peer, namespace: 'schedule', method, args: request === undefined ? {} : { request }, ...(signal === undefined ? {} : { signal }) }) })
  return { catalog: () => call('catalog'), list: request => call('list', request), history: request => call('history', request), edit: (request, signal) => call('edit', request, signal) }
}
/** Caller getter must resolve the exact currently authorized live Agent, never construct or resume one. */
export function nativeMcpResourcePort(tools: () => Pick<ToolRuntime, 'get' | 'execute'> | undefined, caller: () => Agent | undefined): McpResourcePort {
  const reason = (name: McpResourceTool): string | undefined => {
    const agent = caller(); if (agent === undefined) return 'MCP resources require an exact live Agent scope'
    const runtime = tools(); if (runtime === undefined) return 'Tool runtime is not mounted'
    try { return runtime.get(name, agent) === undefined ? `Shared resource tool ${name} is not visible in this Agent scope` : undefined }
    catch (error) { return error instanceof Error ? error.message : 'Tool registry unavailable' }
  }
  return {
    reason,
    execute: async (name, args, signal) => {
      signal.throwIfAborted()
      const agent = caller(); const runtime = tools()
      if (agent === undefined || runtime === undefined || runtime.get(name, agent) === undefined) throw new Error(reason(name) ?? 'MCP resource capability changed')
      // execute owns pre-policy/approval/guards/post-policy, including PTC-only direct-call denial.
      const id = ToolCallId(`seektty-resource-${randomUUID()}`)
      const batch = await runtime.execute({ calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }], agent, signal })
      signal.throwIfAborted()
      const row = batch.results[0]
      if (batch.results.length !== 1 || row?.callId !== id) throw new Error('Unexpected resource tool batch receipt')
      return row.result
    },
  }
}
const teamRows = z.array(z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('child'), id: z.string().min(1), activity: z.enum(['running', 'inactive']), path: z.string().optional(), label: z.string().optional() }),
  z.object({ kind: z.literal('diagnostic'), id: z.string().min(1), reason: z.string() }),
]))
/** Cordis contextual proxies are recreated on access; the published original token owns identity. */
export function nativeIdentity(value: unknown): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') return value
  return Reflect.get(value, symbols.original) ?? value
}
/** Ancestry alone is insufficient. Current Team mode and the exact live tree must both agree. */
export function teamLeadId(teams: unknown, tree: unknown, agent: Agent): string {
  if (method(teams, 'isEnabled')?.(agent) !== true) throw new Error('Team mode is disabled or unavailable')
  const root = method(tree, 'rootOf')?.(agent)
  return z.string().min(1).parse(root && typeof root === 'object' ? Reflect.get(root, 'id') : undefined)
}
export function nativeTeamBoardPort(service: () => unknown, caller: () => Agent | undefined, readLeadJournal: (teamId: string, signal: AbortSignal) => Promise<TeamLeadJournal>, subagents: () => unknown): TeamBoardPort {
  const reason = (): string | undefined => {
    const value = service()
    if (!['isEnabled', 'listTasks'].every(name => method(value, name) !== undefined)) return 'Agent Teams service is absent or incomplete'
    if (!['rootOf', 'namesOf', 'listDescendants'].every(name => method(subagents(), name) !== undefined)) return 'Subagent tree service is absent or incomplete'
    if (caller() === undefined) return 'Team membership requires the exact live Agent; cold Session is not resumed by this view'
    return undefined
  }
  return {
    reason, readLeadJournal,
    read: async signal => {
      signal.throwIfAborted(); const missing = reason(); if (missing !== undefined) throw new Error(missing)
      const value = service(), tree = subagents(), agent = caller()
      if (!agent) throw new Error('Team scope is unavailable')
      const id = teamLeadId(value, tree, agent)
      const name = z.object({ self: z.string().min(1) }).parse(method(tree, 'namesOf')!(agent)).self
      const rows = teamRows.parse(await method(tree, 'listDescendants')!(SessionId(id), signal))
      signal.throwIfAborted()
      const currentAgent = caller(), currentTeams = service(), currentTree = subagents()
      if (!currentAgent || nativeIdentity(currentAgent) !== nativeIdentity(agent)
        || nativeIdentity(currentTeams) !== nativeIdentity(value) || nativeIdentity(currentTree) !== nativeIdentity(tree)
        || teamLeadId(currentTeams, currentTree, currentAgent) !== id) throw new Error('Team scope changed')
      const members = [{ id, name: 'lead', role: 'lead', status: 'running', diagnostics: [] }, ...rows.map(row => row.kind === 'child'
        ? { id: row.id, name: row.path ?? row.label ?? row.id, role: 'teammate', status: row.activity, diagnostics: [] }
        : { id: row.id, name: row.id, role: 'teammate', status: 'unavailable', diagnostics: [row.reason] })]
      return { membership: { id, rootSessionId: id, role: id === agent.id ? 'lead' : 'teammate', name }, members, tasks: method(value, 'listTasks')!(agent) }
    },
  }
}
export function nativeSubagentDescendantPort(service: () => unknown, open: SubagentDescendantPort['open']): SubagentDescendantPort {
  const reason = (): string | undefined => method(service(), 'listDescendants') === undefined ? 'Host subagents.listDescendants service is not mounted; no catalog Remote is synthesized' : undefined
  return {
    reason, open,
    listDescendants: async (rootSessionId, signal) => {
      signal.throwIfAborted(); const fn = method(service(), 'listDescendants')
      if (fn === undefined) throw new Error(reason())
      return await fn(SessionId(rootSessionId), signal)
    },
  }
}
