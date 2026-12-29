/** Published 0.4.0-rc.1 file services and gateway with inert live Agents and local owner admission.
 * Stock node_modules is read-only. The test creates isolated storage and workspace directories.
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { officialSessions } from './official-sessions.js'

export async function officialFileReceiptFixture(stockNodeModules, root) {
  const require = createRequire(join(stockNodeModules, '..', 'seektty-file-fixture.cjs'))
  const load = name => import(pathToFileURL(require.resolve(name)).href)
  const [{ Context }, { TypertRegistry }, { TypertGatewayService }, { FileUploads }, { LocalAttachmentStore },
    { default: SessionProjectionService }, { SessionController }, { LocalFileReferenceService }, { LocalFileSystem }, { WorkingDirectoryService },
    { createScope }, { Peer }, { TYPERT: uploadContract }, { TYPERT: sessionContract }, { TYPERT: referenceContract }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-typert-registry'), load('@deepseek-ai/dsh-api-gateway'),
    load('@deepseek-ai/dsh-client-file-upload'), load('@deepseek-ai/dsh-attachment-local'),
    load('@deepseek-ai/dsh-session-projection'), load('@deepseek-ai/dsh-api-session-controller'),
    load('@deepseek-ai/dsh-file-reference-local'), load('@deepseek-ai/dsh-fs-local'), load('@deepseek-ai/dsh-working-directory'),
    load('@deepseek-ai/dsh-scope'), load('@deepseek-ai/dsh-client-connection'),
    load('@deepseek-ai/dsh-client-file-upload/typert'), load('@deepseek-ai/dsh-api-session-controller/typert'), load('@deepseek-ai/dsh-file-reference/typert'),
  ])
  const ctx = new Context()
  try {
  const routes = new Map()
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  ctx.provide('connection', { createPeer: options => new Peer(ctx, options), rpc: { intercept: () => () => {} }, fetch: { register: route => {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  const registry = new TypertRegistry(ctx)
  registry.register(uploadContract); registry.register(sessionContract); registry.register(referenceContract)
  const gateway = new TypertGatewayService(ctx, { websocketHeartbeatIntervalMs: 30_000, streamInboxBytes: 1_048_576 })
  const sessions = await officialSessions(ctx, load)
  new SessionProjectionService(ctx)
  await ctx.plugin(LocalFileSystem, LocalFileSystem.Config({ cwd: root }))
  await ctx.plugin(WorkingDirectoryService, { defaultDirectory: root })
  const attachments = new LocalAttachmentStore(ctx, { dshHome: join(root, 'isolated-home') })
  const agents = new Map()
  ctx.provide('agents', { get: id => agents.get(id), list: () => [...agents.values()] })
  // Real service enforces createScope identity; this inert Agent never runs a model.
  async function agent(id) {
    const session = await sessions.create(id, { cwd: root })
    const value = { id, session, inbox: { nextStep: [], nextTurn: [] } }
    const scope = createScope(ctx, value)
    value.ctx = scope.ctx
    value.followup = message => value.inbox.nextTurn.push(message)
    value.steer = message => value.inbox.nextStep.push(message)
    agents.set(id, value)
    return value
  }
  const primary = await agent('receipt-fixture')
  const foreign = await agent('foreign-fixture')
  // Resolve only the two fixture Agents. The gateway still applies the published lookup contract.
  registry.lookups.register('agent', { parameter: 'agent', wire: 'agentId', resource: 'session',
    hostTypeSymbol: '@deepseek-ai/dsh-agent#Agent', wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
    resolve: id => agents.get(id) })
  registry.contexts.registerHost('agent', { wire: 'agentId', resource: 'session', wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
    resolve: id => agents.get(id)?.ctx })
  ctx.provide('commands', { registerFileReceiptResolver: () => () => {} })
  const uploads = new FileUploads(ctx)
  new LocalFileReferenceService(ctx)
  // Both agents are live. No model selection, cold lookup or shared Session is involved.
  ctx.provide('agentDefaultModel', {})
  ctx.provide('llm', {})
  ctx.provide('remoteAccess', { allows: resource => agents.has(resource.id) })
  ctx.provide('sessionQuery', { getListMetadata: () => ({ blank: true }) })
  ctx.provide('workspaceRegistry', { archivedSessionIds: [] })
  await ctx.plugin(SessionController, {})
  const controller = ctx.sessionController
  return { ctx, peer, gateway, uploads, attachments, primary, foreign, routes, controller,
    dispose: () => ctx.fiber.dispose() }
  } catch (error) { await ctx.fiber.dispose(); throw error }
}
