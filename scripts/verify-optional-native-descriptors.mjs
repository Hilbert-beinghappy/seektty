/** Read-only 0.4.0-rc.1 npm artifact verification. Requires separately extracted official packages, not installed plugins. */
import assert from 'node:assert/strict'
import { readFile, access } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { nativeMcpResourcePort, publishedScheduleMethods } from '../src/host/optional-native-views.ts'
import { McpResourceController } from '../src/client/mcp-resource-view.ts'
import { syntheticSchedules, scopedSource, freshSignal } from '../tests/fixtures/optional-native-views.ts'
const root = process.argv[2]
assert.ok(root, 'Pass the isolated directory containing extracted npm 0.4.0-rc.1 artifacts')
const importArtifact = relative => import(pathToFileURL(path.resolve(root, relative)).href)
const expectedIntegrity = {
  schedule: 'ebz5ORVofyxepYqEnjAGEUP522fZF2+rl0DVRWcgoXXIM5Yk4ATZDlm0AffaCSaq4XQ5BsaBDtagiEFovOZYlg==',
  'agent-team': 'y5jiL25Da1xCbyolmtytKS2Lorw9z2/cARqVNfbu2iiKxouc2HQzbpzz2ZW6ZxEkmTPXb7zD4l9L5YDOWaxCyQ==',
  'mcp-resources': 'Hev8XUeXy7pm2KvcDa0TXT9ecjhZobWKZpOydBJAb4aeucbDIl3Q3RZR7frMb/wPfB2+ekPnqUabB5ucmaCzEA==',
  subagent: 'u++GuqH0h6Q0ChmBpQf0iaRhYh/R5+0SxkDW8+8OAxRdklzILj6qLSPky+xW1xK8Vg8TBj/qo8sXynMayr+f6w==',
}
for (const [name, digest] of Object.entries(expectedIntegrity)) {
  assert.equal(createHash('sha512').update(await readFile(path.resolve(root, `${name}.tgz`))).digest('base64'), digest, `${name} official tarball integrity`)
  const metadata = JSON.parse(await readFile(path.resolve(root, `${name}/package/package.json`), 'utf8'))
  assert.equal(metadata.name, `@deepseek-ai/dsh-${name}`)
  assert.equal(metadata.version, '0.4.0-rc.1')
}
const { TYPERT } = await importArtifact('schedule/package/lib/typert.host.js')
assert.deepEqual(TYPERT.invocations.map(row => `${row.namespace}/${row.method}`).sort(), ['schedule/catalog', 'schedule/create', 'schedule/deleteInactive', 'schedule/deliveryLimits', 'schedule/edit', 'schedule/history', 'schedule/list', 'schedule/run', 'schedule/view'])
for (const invocation of TYPERT.invocations) {
  assert.equal(invocation.invocation.kind, 'direct')
  assert.equal(invocation.service, 'schedule')
  assert.equal(invocation.result.mode, 'strict')
  assert.match(invocation.sourceLocation.file, /^packages\/schedule\/schedule\/src\/index.ts$/)
}
const { ScheduleService } = await importArtifact('schedule/package/lib/index.js')
assert.deepEqual([...publishedScheduleMethods({ get: endpoint => TYPERT.invocations.find(row => `${row.namespace}/${row.method}` === endpoint) }, () => ScheduleService.prototype)].sort(),
  ['schedule/catalog', 'schedule/edit', 'schedule/history', 'schedule/list'])
const find = method => TYPERT.invocations.find(row => row.method === method)
find('catalog').result.create().parse(syntheticSchedules)
const entry = syntheticSchedules[0]
const edit = find('edit')
assert.equal(edit.implementation, 'remoteEdit')
const update = { id: entry.id, action: 'update', expectedUpdatedAt: entry.updatedAt, patch: { title: 'Synthetic edited', timing: { kind: 'daily', daily: { time: '09:00:00', time_zone: 'Asia/Shanghai' } } } }
edit.parameters[0].codec.create().parse(update)
edit.parameters[0].codec.create().parse({ action: 'delete', id: entry.id, expectedUpdatedAt: null })
assert.throws(() => edit.parameters[0].codec.create().parse({ sessionId: 'synthetic', id: entry.id }))
edit.result.create().parse({ id: entry.id, code: 'schedule_conflict' })
edit.result.create().parse(entry)
edit.result.create().parse({ id: entry.id, code: 'schedule_not_found' })
edit.result.create().parse({ id: entry.id, deleted: true })
assert.throws(() => edit.result.create().parse({ id: entry.id }))
find('list').parameters[0].codec.create().parse({ active: true, offset: 0, limit: 100 })
find('list').result.create().parse({ items: [entry], total: 1, limit: 100, offset: 0, shown: 1 })
find('history').parameters[0].codec.create().parse({ id: entry.id, limit: 20 })
find('history').result.create().parse({ id: entry.id, records: [], earlierRecordsUnavailable: true, earlierRecordsPruned: false, retention: { days: 30, records: 200 } })
assert.equal(edit.cancellation.parameter, 'signal')
const subagentDeclaration = await readFile(path.resolve(root, 'subagent/package/lib/typert.remote-client.d.ts'), 'utf8')
for (const method of ['prompt', 'interruptByUser', 'selectModelByUser']) assert.ok(subagentDeclaration.includes(`'subagents/${method}'`))
assert.doesNotMatch(subagentDeclaration, /'subagents\/(list|interruptByParent)'/)
const { TeamService } = await importArtifact('agent-team/package/lib/index.js')
const { SubagentRuntime } = await importArtifact('subagent/package/lib/index.js')
for (const key of ['isEnabled', 'listTasks']) assert.equal(typeof TeamService.prototype[key], 'function')
for (const key of ['rootOf', 'namesOf', 'listDescendants']) assert.equal(typeof SubagentRuntime.prototype[key], 'function')
const { TYPERT: team } = await importArtifact('agent-team/package/lib/typert.host.js')
assert.deepEqual(team.invocations.map(row => `${row.namespace}/${row.method}`), ['agentTeams/setEnabled'])
await assert.rejects(access(path.resolve(root, 'mcp-resources/package/lib/typert.host.js')), { code: 'ENOENT' })
// Real official MCP resource registration + ToolRuntime pipeline, against a deterministic in-process provider.
// The Agent below is only an opaque scope key, not a live Host Agent; this proves registry/permission routing, not carrier authorization.
const require = createRequire(path.resolve(root, 'package.json'))
const load = name => import(pathToFileURL(require.resolve(name)).href)
const { Context } = await load('@deepseek-ai/cordis')
const { ToolRuntime } = await load('@deepseek-ai/dsh-tools')
const native = await load('@deepseek-ai/dsh-tool-registry-native')
const { PtcToolRegistry } = await load('@deepseek-ai/dsh-tool-registry-ptc')
const toolRequire = createRequire(require.resolve('@deepseek-ai/dsh-tools'))
const { SystemPrompt } = await import(pathToFileURL(toolRequire.resolve('@deepseek-ai/dsh-system-prompt')).href)
const { McpResourceRuntime } = await importArtifact('mcp-resources/package/lib/index.js')
const ctx = new Context(); new SystemPrompt(ctx, SystemPrompt.Config({ includeHarnessIdentity: false, includeRuntimeContext: false })); const tools = new ToolRuntime(ctx); native.apply(ctx)
const resources = new McpResourceRuntime(ctx)
let requests = 0
resources.register('synthetic', { request: async (request, exec) => { requests++; assert.equal(exec.agent.id, 'synthetic-root'); assert.equal(exec.signal.aborted, false); assert.equal(request.method, 'resources/list'); return { resources: [{ uri: 'synthetic://only-resource', name: 'Resource-only server' }] } } })
const agent = { id: 'synthetic-root' }
const port = nativeMcpResourcePort(() => tools, () => agent)
const controller = new McpResourceController(scopedSource().source, port)
assert.equal((await controller.page('synthetic', 'resources', freshSignal())).items[0].name, 'Resource-only server')
assert.equal(requests, 1)
resources.register('resource.only', { request: async request => request.method === 'resources/read' ? { contents: [{ uri: 'synthetic://only-resource', text: 'Dotted provider text' }] } : { resources: [{ uri: 'synthetic://only-resource', name: 'Dotted resource-only server' }] } })
assert.equal((await controller.page('resource.only', 'resources', freshSignal())).items[0].name, 'Dotted resource-only server')
assert.match(await controller.read('resource.only', 'synthetic://only-resource', freshSignal()), /Dotted provider text/)
const deny = ctx.on('tools/pre-execute', async () => ({ kind: 'deny', reason: 'Synthetic permission denial' }))
await assert.rejects(controller.page('synthetic', 'resources', freshSignal()), /Synthetic permission denial/)
assert.equal(requests, 1); deny()
await assert.rejects(controller.page('foreign-scope-server', 'resources', freshSignal()))
assert.equal(requests, 1)
const { createScope } = await import(pathToFileURL(toolRequire.resolve('@deepseek-ai/dsh-scope')).href)
const scope = createScope(ctx, agent)
let scopedRequests = 0
scope.ctx.mcpResources.register('agent-only', { request: async () => { scopedRequests++; return { resources: [] } } })
await controller.page('agent-only', 'resources', freshSignal())
const foreignPort = nativeMcpResourcePort(() => tools, () => ({ id: 'synthetic-foreign' }))
const foreign = new McpResourceController(scopedSource().source, foreignPort)
await assert.rejects(foreign.page('agent-only', 'resources', freshSignal()))
assert.equal(scopedRequests, 1)
// Unloading a scoped root leaves it unavailable. Check native registrations
// first, then verify the same provider is inaccessible as a direct PTC call.
scope.ctx.tools.setRoot(new PtcToolRegistry(scope.ctx, { name: 'run_code' }))
assert.ok(tools.get('run_code', agent))
await assert.rejects(controller.page('synthetic', 'resources', freshSignal()), /not visible|UNKNOWN_TOOL/)
assert.equal(requests, 1)
await scope.dispose()
await ctx.fiber.dispose()
console.log('Official 0.4.0-rc.1 tarball integrity, Schedule descriptors/codecs, Team and subagent Remote inventory, absent MCP/list Remotes, and shared-resource permission loopback passed')
