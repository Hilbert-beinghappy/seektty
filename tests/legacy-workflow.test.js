import { expect, it } from 'vitest'
import { registerWorkflowRunProjection } from '../vendor/ui-workflow-run/client/projection.js'

it('replays historical Workflow cards without the retired tools or execution engine', () => {
  let definition
  registerWorkflowRunProjection({ conversationEvents: { register(value) { definition = value } } })
  const start = {
    location: { kind: 'step', step: { status: 'closed' }, turn: { status: 'closed' } },
    event: { type: 'tool-workflow/run-start', seq: 1, data: { runId: 7, name: 'Archive' } },
  }
  expect(definition.match(start.event)).toEqual({ id: '7', role: 'start' })
  let state = definition.start({}, start)
  for (const [type, data] of [
    ['agent-start', { seq: 2, label: 'Check', childId: 'child' }],
    ['agent-end', { seq: 2, outcome: 'completed' }],
    ['run-end', { stopReason: 'completed' }],
  ]) {
    const event = { type: 'tool-workflow/' + type, data: { runId: 7, ...data } }
    expect(definition.match(event)).toEqual({ id: '7', role: 'update' })
    state = definition.update({ state }, { event })
  }
  expect(definition.buildViewNode({ state, start, key: 'history', id: '7' })).toMatchObject({
    kind: 'workflow-run', data: { name: 'Archive', status: 'completed',
      phases: [{ members: [{ label: 'Check', status: 'completed' }] }] },
  })
  expect(definition.match({ type: 'tool/call' })).toBeNull()
})
