/** Unmodified published 0.4.0-rc.1 plugin and approval service, in-memory sessions and an inert LLM;
 * no files, credentials, network or execution of the requested tool body.
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { officialSessions } from './official-sessions.js'

export async function officialAutoReviewFixture(stockNodeModules, interactions) {
  const require = createRequire(join(stockNodeModules, '..', 'seektty-auto-review-fixture.cjs'))
  const load = name => import(pathToFileURL(require.resolve(name)).href)
  const [{ Context }, { apply }, { ApprovalService, setApprovalPolicy }, { createScope, scopeTarget }, { SessionProjectionRegistry }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-experimental-auto-review'),
    load('@deepseek-ai/dsh-user-approval'), load('@deepseek-ai/dsh-scope'), load('@deepseek-ai/dsh-session-projection'),
  ])
  const ctx = new Context()
  try {
    const sessions = await officialSessions(ctx, load)
    new SessionProjectionRegistry(ctx)
    await ctx.plugin(ApprovalService, { policy: 'ask' })
    const approval = ctx.approval
    ctx.provide('workingDirectory', { ensure: async agent => agent.session.header.cwd })
    let stream = async function* () {
      yield { type: 'text-delta', index: 0, text: '{"risk":"high","decision":"deny","reason":"fixture reason 原文"}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const reviews = []
    ctx.provide('llm', {
      prepareCall: async config => ({
        config,
        stream: options => { reviews.push(options); return stream(options) },
      }),
    })
    const presets = new WeakMap()
    let registered = false
    ctx.provide('permissionPresets', {
      current: session => presets.get(session),
      set: (session, value) => { presets.set(session, value) },
      registerAuto: () => { registered = true; return () => { registered = false } },
    })
    const agent = async id => {
      const session = await sessions.create(id, { cwd: join(stockNodeModules, '..', 'synthetic-workspace') })
      presets.set(session, 'auto')
      session.append('turn/start', { turn: 1 })
      session.append('step/start', { turn: 1, step: 1 })
      session.append('request/header', { header: { config: { provider: 'inert-fixture', model: 'inert-fixture' }, tools: [
        { name: 'fixture_action', description: 'Never executed', parameters: { type: 'object', properties: {} } },
      ] } })
      session.append('assistant/message', { turn: 1, step: 1, message: { content: [
        { type: 'tool-call', id: 'call', name: 'fixture_action', arguments: '{}' },
      ] } }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 1, step: 1, callId: 'call', name: 'fixture_action', arguments: '{}' })
      const value = { id, session, get events() { return session.snapshotEvents() } }
      value.ctx = createScope(ctx, value).ctx
      return value
    }
    const primary = await agent('auto-primary'), foreign = await agent('auto-foreign')
    ctx.on('approval/request', (request, next) => interactions.approval(request, next))
    apply(ctx)
    await new Promise(resolve => setTimeout(resolve, 0))
    return { primary, foreign, approval, reviews, get registered() { return registered },
      setStream: value => { stream = value }, policy: (agent, value) => setApprovalPolicy(agent.session, value),
      preset: (agent, value) => ctx.permissionPresets.set(agent.session, value),
      review: (agent = primary, signal = new AbortController().signal) => ctx.waterfall(scopeTarget(agent, agent), 'tools/pre-execute',
        { agent, name: 'fixture_action', callId: 'call', rootCallId: 'call', arguments: {}, signal }, async () => ({ kind: 'allow' })),
      dispose: () => ctx.fiber.dispose(),
    }
  } catch (error) { await ctx.fiber.dispose(); throw error }
}
