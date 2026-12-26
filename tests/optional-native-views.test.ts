import { expect, it, vi } from 'vitest'
import { ToolRuntime, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { TypertGateway } from '@deepseek-ai/dsh-api-gateway/types'
import { nativeMcpResourcePort, nativeTeamBoardPort, nativeSubagentDescendantPort, nativeScheduleRemote, publishedScheduleMethods } from '../src/host/optional-native-views.ts'
import { freshSignal, syntheticTeamBoard, syntheticLeadJournal } from './fixtures/optional-native-views.ts'
// Opaque identity sent only to stubbed Host services. No Agent creation or model execution.
const agent = { id: SessionId('synthetic-member') } as Agent
const definition: ToolDefinition = { name: 'list_mcp_resources', description: 'Synthetic shared tool', parameters: { type: 'object', properties: {} }, output: { schema: {}, render: () => [] }, execute: async () => ({ resources: [] }) }
it('shared tool adapter uses exact scoped runtime execute with caller signal and minted correlation id', async () => {
  const get = vi.fn(() => definition); const execute = vi.fn<ToolRuntime['execute']>(async ({ calls }) => ({ results: [{ callId: calls[0]!.id, result: { isError: false, value: { resources: [] }, content: [] } }], additionalContexts: [], concluded: false }))
  const port = nativeMcpResourcePort(() => ({ get, execute }), () => agent); const signal = freshSignal()
  expect(port.reason('list_mcp_resources')).toBeUndefined(); await port.execute('list_mcp_resources', { server: 'synthetic' }, signal)
  expect(get).toHaveBeenCalledWith('list_mcp_resources', agent)
  expect(execute.mock.calls[0]?.[0]).toMatchObject({ agent, signal, calls: [{ type: 'tool-call', name: 'list_mcp_resources', arguments: JSON.stringify({ server: 'synthetic' }) }] })
  expect(execute.mock.calls[0]?.[0].calls[0]?.id).toMatch(/^seektty-resource-/)
})
it.each(['missing', 'unmatched'])('refuses %s ToolRuntime receipts', async kind => {
  const execute = vi.fn<ToolRuntime['execute']>(async () => ({
    results: kind === 'missing' ? [] : [{ callId: ToolCallId('unrelated'), result: { isError: false, value: { resources: [] }, content: [] } }],
    additionalContexts: [], concluded: false,
  }))
  const port = nativeMcpResourcePort(() => ({ get: () => definition, execute }), () => agent)
  await expect(port.execute('list_mcp_resources', {}, freshSignal())).rejects.toThrow('receipt')
  expect(execute).toHaveBeenCalledOnce()
})
it('missing tools/caller/visibility fail before dispatch and aborted signal cannot execute', async () => {
  expect(nativeMcpResourcePort(() => undefined, () => agent).reason('read_mcp_resource')).toContain('not mounted')
  const execute = vi.fn<ToolRuntime['execute']>(); const tools = { get: () => undefined, execute }
  const invisible = nativeMcpResourcePort(() => tools, () => agent)
  await expect(invisible.execute('read_mcp_resource', { server: 'synthetic', uri: 'synthetic://a' }, freshSignal())).rejects.toThrow('not visible')
  expect(nativeMcpResourcePort(() => tools, () => undefined).reason('read_mcp_resource')).toContain('exact live Agent')
  const abort = new AbortController(); abort.abort(); await expect(invisible.execute('read_mcp_resource', {}, abort.signal)).rejects.toThrow(); expect(execute).not.toHaveBeenCalled()
})
it('Team service methods keep receiver this and exact live Agent; board never accesses mutators', async () => {
  const mutator = vi.fn()
  const service = {
    marker: 'synthetic',
    isEnabled(caller: Agent) { expect(this.marker).toBe('synthetic'); expect(caller).toBe(agent); return true },
    listTasks(caller: Agent) { expect(caller).toBe(agent); return syntheticTeamBoard.tasks },
    setEnabled: mutator, updateTask: mutator,
  }
  const tree = {
    rootOf(caller: Agent) { expect(caller).toBe(agent); return { id: 'synthetic-lead' } },
    namesOf(caller: Agent) { expect(caller).toBe(agent); return { self: '研究 😀' } },
    listDescendants: vi.fn(async () => [{ kind: 'child', id: agent.id, path: '研究 😀', activity: 'running' }]),
  }
  const journal = vi.fn(async () => syntheticLeadJournal)
  const port = nativeTeamBoardPort(() => service, () => agent, journal, () => tree)
  const signal = freshSignal()
  expect(await port.read(signal)).toEqual({ ...syntheticTeamBoard, members: [
    { id: 'synthetic-lead', name: 'lead', role: 'lead', status: 'running', diagnostics: [] },
    { id: agent.id, name: '研究 😀', role: 'teammate', status: 'running', diagnostics: [] },
  ] })
  expect(tree.listDescendants).toHaveBeenCalledWith('synthetic-lead', signal)
  expect(mutator).not.toHaveBeenCalled()
  expect(nativeTeamBoardPort(() => undefined, () => agent, journal, () => tree).reason()).toContain('absent')
  expect(nativeTeamBoardPort(() => service, () => undefined, journal, () => tree).reason()).toContain('cold Session')
  service.isEnabled = () => false
  await expect(port.read(signal)).rejects.toThrow('disabled')
  expect(tree.listDescendants).toHaveBeenCalledOnce()
})
it('subagent service keeps receiver identity and does not invoke provider registry list as child discovery', async () => {
  const list = vi.fn(); const service = { marker: 'synthetic', list, listDescendants(root: string, signal: AbortSignal) { expect(this.marker).toBe('synthetic'); expect(root).toBe('synthetic-root'); expect(signal.aborted).toBe(false); return [] } }
  const port = nativeSubagentDescendantPort(() => service, () => true)
  await expect(port.listDescendants('synthetic-root', freshSignal())).resolves.toEqual([]); expect(list).not.toHaveBeenCalled()
  expect(nativeSubagentDescendantPort(() => ({ list }), () => true).reason()).toContain('no catalog Remote')
})
it('Schedule adapter invokes only published namespaces/args and forwards cancellation for writes', async () => {
  const invoke = vi.fn<TypertGateway['invoke']>(async () => [])
  const peer = { id: 'fixture' } as PeerScope
  const port = nativeScheduleRemote({ invoke }, peer); const signal = freshSignal()
  await port.catalog(); await port.list({ active: true, limit: 100, offset: 0 }); await port.history({ id: 'schedule', limit: 20 }); await port.edit({ action: 'delete', expectedUpdatedAt: null, id: 'schedule' }, signal)
  expect(invoke.mock.calls.map(([request]) => ({ namespace: request.namespace, method: request.method, args: request.args }))).toEqual([
    { namespace: 'schedule', method: 'catalog', args: {} }, { namespace: 'schedule', method: 'list', args: { request: { active: true, limit: 100, offset: 0 } } },
    { namespace: 'schedule', method: 'history', args: { request: { id: 'schedule', limit: 20 } } }, { namespace: 'schedule', method: 'edit', args: { request: { action: 'delete', expectedUpdatedAt: null, id: 'schedule' } } },
  ]); expect(invoke.mock.calls.every(([request]) => request.peer === peer)).toBe(true); expect(invoke.mock.calls[3]?.[0].signal).toBe(signal)
})
it('Schedule mount discovery preserves unknown directory and cannot infer mount from an arbitrary service object', () => {
  expect(publishedScheduleMethods(undefined, () => ({}))).toBeUndefined()
  expect([...publishedScheduleMethods({ get: () => undefined }, () => ({ catalog() {} }))!]).toEqual([])
})
