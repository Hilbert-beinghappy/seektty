/** Read-only evidence check against an unpacked official npm release; never execute its browser bundle. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { WORK_PROCESS_MODES, workProcessPolicy, normalizeWorkProcessMode, workProcessNodeHidden, workProcessTurnPresentation } from '../src/client/work-process-display.ts'

const root = process.argv[2]
assert(root, 'Pass an isolated directory containing ui-chat.tgz and ui-chat/package')
const official = resolve(root)
const digest = createHash('sha512').update(readFileSync(join(official, 'ui-chat.tgz'))).digest('base64')
// The terminal still uses the 0.2.0-rc.2 projection documented in
// vendor/ui-chat-process/provenance.json. This digest pins the 0.3.0-rc.5 policy.
assert.equal(digest, 'ImoDyNZPX5ZER6CJyuTgC+MYPilpIp9JSjnjTZM0sxF73jRXvp9YRZvRMA6ZygY5oKwY/ezkvn596Up+beG65A==')
const packageRoot = join(official, 'ui-chat/package')
function verifiedFile(path) {
  const packaged = execFileSync('tar', ['-xOf', join(official, 'ui-chat.tgz'), `package/${path}`], { maxBuffer: 16 * 1024 * 1024 })
  const extracted = readFileSync(join(packageRoot, path))
  assert.deepEqual(extracted, packaged, `Extracted ${path} must match the verified tarball`)
  return packaged.toString('utf8')
}
const pkg = JSON.parse(verifiedFile('package.json'))
assert.equal(pkg.name, '@deepseek-ai/dsh-client-ui-chat')
assert.equal(pkg.version, '0.3.0-rc.5')
const client = verifiedFile('lib/client.js')
const index = verifiedFile('lib/index.js')
// Parse only the static JSON-shaped policy literal. No eval, VM, import, install or official mutation.
const literal = client.match(/const POLICIES=(\{[^;]+\});function withTiming/u)?.[1]
assert(literal, 'Published policy table must be present')
const table = JSON.parse(literal.replace(/\b([A-Za-z]+):/gu, '"$1":').replace(/`([a-z]+)`/gu, '"$1"'))
assert.deepEqual(Object.keys(table), [...WORK_PROCESS_MODES])
for (const mode of WORK_PROCESS_MODES) assert.deepEqual(workProcessPolicy(mode), table[mode])
const modeLiteral = index.match(/const TRANSCRIPT_VIEW_MODES = (\[[\s\S]*?\]);/u)?.[1]
assert(modeLiteral)
assert.deepEqual(JSON.parse(modeLiteral), [...WORK_PROCESS_MODES])
assert.match(index, /const CHAT_SETTINGS_NAMESPACE = "ui-chat";/u)
assert.match(index, /const TRANSCRIPT_VIEW_FIELD = "transcriptView";/u)
assert.match(index, /const DEFAULT_TRANSCRIPT_VIEW_MODE = "detailed";/u)
assert.match(client, /`dshDesktop`in globalThis\?`standard`:DEFAULT_TRANSCRIPT_VIEW_MODE/u)
assert.match(client, /saved===`normal`\|\|saved===`expanded`\?`detailed`/u)
assert.equal(normalizeWorkProcessMode('normal'), 'detailed')
assert.equal(normalizeWorkProcessMode('expanded'), 'detailed')
assert.match(index, /const DEFAULT_COLLAPSE_TIMING = "completion";/u)
assert.match(index, /\[FOLDED_REPLIES_FIELD\]: z\.union\(\[\.\.\.FOLDED_REPLIES\]\)\.default\("all"\)/u)
assert.match(client, /presentationPolicyFor\(mode,collapseTiming=`completion`,foldedReplies=`all`\)/u)
assert.match(client, /grouping===`collapsed`\|\|grouping===`history`&&!turnOpen&&!deferCollapse/u)
assert.match(client, /initialize\(closed===false\?`bottom`:`top`\)/u)
assert.match(client, /replyRow=keepReplies&&routedNode\?\.kind===`assistant-step`&&groupPart!==`reasoning`&&hasAssistantReplyContent/u)
assert.match(client, /!replyRow&&!isAtOrOutside\(routedNode,`turn`\)/u)
assert.match(client, /keepReplies\?processPresentation\?\.hasNonReplyProcess===true/u)
assert.match(client, /reason===`aborted`\|\|reason===`interrupted`\|\|reason===`error`/u)
// rc.5 uses groupTree for independent rows. Check the earlier projection's
// explicit kind set separately to guard the terminal adapter's input contract.
const projection = readFileSync(new URL('../vendor/ui-chat-process/turn-process-contract.js', import.meta.url), 'utf8')
const independent = projection.match(/const TURN_PROCESS_INDEPENDENT_KINDS = new Set\((\[[\s\S]*?\])\);/u)?.[1]
assert(independent)
const turn = { turn: 1, status: 'closed', endReason: 'completed', hasInterleavedInput: false,
  spec: { turn: 1, processStartSeq: 1, answerAnchorSeq: 9, answerStep: 2 } }
for (const kind of JSON.parse(independent)) assert.equal(workProcessNodeHidden(workProcessPolicy('compact'), turn,
  { kind, anchorSeq: 2, knownProcessMember: true }), false)
for (const mode of WORK_PROCESS_MODES) {
  const policy = workProcessPolicy(mode)
  const node = { kind: 'assistant-step', step: 1, anchorSeq: 2, knownProcessMember: true }
  assert.equal(workProcessNodeHidden(policy, turn, { ...node, groupPart: 'response' }), false)
  assert.equal(workProcessNodeHidden(policy, turn, { ...node, groupPart: 'reasoning' }), policy.foldCompletedTurns)
  assert.equal(workProcessTurnPresentation(policy, { ...turn, endReason: 'interrupted' }).foldable, false)
}
console.log(JSON.stringify({ package: pkg.name, version: pkg.version, sha512: digest, modes: Object.keys(table),
  evidence: ['published policy table', 'mode enum', 'legacy aliases', 'Web/Desktop defaults', 'grouping/opening edge',
    'completion timing', 'all replies', 'interrupted turns', 'terminal projection independent kinds'] }, null, 2))
