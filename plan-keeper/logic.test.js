/**
 * Plan Keeper logic tests — run with: node --test logic.test.js
 * Pure rules only; no Harness runtime required.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  STATUSES, MAX_STEPS, PROMPT_CHAR_BUDGET, CREATION_CLAIM_TTL_MS, MIN_EVIDENCE, MAX_EVIDENCE,
  countSteps, nextStep, workspaceKey, toPlan,
  applyProjectWrite, applyProjectUpdate, ownerMatches, claimCreation, evidenceProblem,
  planValue, projectValue,
  renderFullPlan, renderProjectFull, renderPlanForPrompt, renderProjectForPrompt,
} from './logic.js'

// Fixture helper: completed steps must carry evidence (the gate is real), so
// the helper supplies a default verification record unless the case overrides.
const step = (id, status = 'pending', extra = {}) => ({
  id,
  title: `do ${id}`,
  status,
  ...(status === 'completed' && extra.evidence === undefined
    ? { evidence: `default fixture verification for ${id}: checked and observed` }
    : {}),
  ...extra,
})
const writeArgs = (steps, extra = {}) => ({ goal: 'test project', steps, expectedRevision: 0, ...extra })

test('toPlan canonicalizes and trims', () => {
  const plan = toPlan({ goal: '  g  ', steps: [{ id: ' s1 ', title: ' t ', status: 'pending', notes: '  n  ' }] })
  assert.equal(plan.goal, 'g')
  assert.equal(plan.steps[0].id, 's1')
  assert.equal(plan.steps[0].notes, 'n')
})

test('toPlan rejects empty goal, duplicate ids, empty steps, over-cap', () => {
  assert.throws(() => toPlan({ goal: '   ', steps: [step('a')] }), /goal/)
  assert.throws(() => toPlan({ goal: 'g', steps: [step('a'), step('a')] }), /duplicate/)
  assert.throws(() => toPlan({ goal: 'g', steps: [] }), /at least one/)
  const many = Array.from({ length: MAX_STEPS + 1 }, (_, i) => step(`s${i}`))
  assert.throws(() => toPlan({ goal: 'g', steps: many }), /at most/)
})

test('toPlan drops empty notes and rejects over-long notes', () => {
  const plan = toPlan({ goal: 'g', steps: [step('a', 'pending', { notes: '   ' })] })
  assert.equal('notes' in plan.steps[0], false)
  assert.throws(() => toPlan({ goal: 'g', steps: [step('a', 'pending', { notes: 'x'.repeat(4001) })] }), /notes/)
})

test('applyProjectWrite creates at revision 1 with creator as lead', () => {
  const rec = applyProjectWrite(null, writeArgs([step('s1', 'completed', { owner: 'w', tried: 'route A failed' })]), 'C:\\ws', 'sess-1')
  assert.equal(rec.revision, 1)
  assert.equal(rec.leadSessionId, 'sess-1')
  assert.equal(rec.updatedBy, 'sess-1')
  assert.equal(rec.workspace, 'C:\\ws')
  assert.equal(rec.steps[0].tried, 'route A failed')
})

test('applyProjectWrite rejects non-zero creation revision and negative/non-integer', () => {
  assert.throws(() => applyProjectWrite(null, writeArgs([step('a')], { expectedRevision: 3 }), 'ws', 's'), /expectedRevision 0/)
  assert.throws(() => applyProjectWrite(null, writeArgs([step('a')], { expectedRevision: -1 }), 'ws', 's'), /non-negative/)
  assert.throws(() => applyProjectWrite(null, writeArgs([step('a')], { expectedRevision: 1.5 }), 'ws', 's'), /non-negative/)
})

test('applyProjectWrite rejects stale revision and accepts fresh', () => {
  const current = applyProjectWrite(null, writeArgs([step('a')]), 'ws', 'lead')
  const stale = { ...writeArgs([step('a'), step('b')]), expectedRevision: 0 }
  assert.throws(() => applyProjectWrite(current, stale, 'ws', 'lead'), /stale revision: expected 0, current 1/)
  const fresh = { ...writeArgs([step('a'), step('b')]), expectedRevision: 1 }
  const next = applyProjectWrite(current, fresh, 'ws', 'lead')
  assert.equal(next.revision, 2)
  assert.equal(next.steps.length, 2)
})

test('applyProjectWrite keeps lead and honors transfer', () => {
  const current = applyProjectWrite(null, writeArgs([step('a')]), 'ws', 'lead-1')
  const kept = applyProjectWrite(current, { ...writeArgs([step('a')]), expectedRevision: 1 }, 'ws', 'butler')
  assert.equal(kept.leadSessionId, 'lead-1')
  const transferred = applyProjectWrite(current, { ...writeArgs([step('a')]), expectedRevision: 1, leadSessionId: 'lead-2' }, 'ws', 'butler')
  assert.equal(transferred.leadSessionId, 'lead-2')
})

test('applyProjectUpdate rejects stale revision, unknown step, no-op', () => {
  const current = applyProjectWrite(null, writeArgs([step('a')]), 'ws', 'lead')
  assert.throws(() => applyProjectUpdate(current, { expectedRevision: 99, stepId: 'a', status: 'completed' }, 'w'), /stale revision/)
  assert.throws(() => applyProjectUpdate(current, { expectedRevision: 1, stepId: 'zzz', status: 'completed' }, 'w'), /unknown step id/)
  assert.throws(() => applyProjectUpdate(current, { expectedRevision: 1, stepId: 'a' }, 'w'), /at least one/)
})

test('applyProjectUpdate changes fields, bumps revision, clears with empty strings', () => {
  let rec = applyProjectWrite(null, writeArgs([step('a', 'pending', { owner: 'w', notes: 'n', tried: 't' })]), 'ws', 'lead')
  rec = applyProjectUpdate(rec, { expectedRevision: 1, stepId: 'a', status: 'in_progress' }, 'w')
  assert.equal(rec.revision, 2)
  assert.equal(rec.steps[0].status, 'in_progress')
  rec = applyProjectUpdate(rec, { expectedRevision: 2, stepId: 'a', notes: '', owner: '', tried: '' }, 'w')
  assert.equal('notes' in rec.steps[0], false)
  assert.equal('owner' in rec.steps[0], false)
  assert.equal('tried' in rec.steps[0], false)
  rec = applyProjectUpdate(rec, { expectedRevision: 3, stepId: 'a', tried: 'route B failed', title: 'new title' }, 'w')
  assert.equal(rec.steps[0].tried, 'route B failed')
  assert.equal(rec.steps[0].title, 'new title')
  assert.equal(rec.revision, 4)
})

test('applyProjectUpdate rejects empty title and over-long fields', () => {
  const rec = applyProjectWrite(null, writeArgs([step('a')]), 'ws', 'lead')
  assert.throws(() => applyProjectUpdate(rec, { expectedRevision: 1, stepId: 'a', title: '  ' }, 'w'), /title/)
  assert.throws(() => applyProjectUpdate(rec, { expectedRevision: 1, stepId: 'a', tried: 'x'.repeat(4001) }, 'w'), /tried/)
})

test('workspaceKey is stable, path-safe, case-insensitive on win32', () => {
  const a = workspaceKey('C:\\Users\\test\\proj')
  assert.match(a, /^[0-9a-f]{32}$/)
  assert.equal(a, workspaceKey('C:\\Users\\test\\proj'))
  if (process.platform === 'win32') {
    assert.equal(a, workspaceKey('c:\\users\\test\\PROJ'))
  }
  assert.notEqual(a, workspaceKey('C:\\Users\\test\\other'))
})

test('countSteps and nextStep', () => {
  const steps = [step('a', 'completed'), step('b', 'in_progress'), step('c')]
  assert.deepEqual(countSteps(steps), { pending: 1, inProgress: 1, completed: 1 })
  assert.equal(nextStep(steps).id, 'b')
  assert.equal(nextStep([step('a', 'completed')]), undefined)
})

test('renderPlanForPrompt: empty, tombstone, guidance', () => {
  assert.equal(renderPlanForPrompt(null), '')
  const done = { goal: 'g', steps: [step('a', 'completed')], updatedAt: 0 }
  const tomb = renderPlanForPrompt(done)
  assert.match(tomb, /Previous plan completed \(1\/1 steps\)/)
  assert.doesNotMatch(tomb, /Continue from the next step/)
  const active = renderPlanForPrompt({ goal: 'g', steps: [step('a', 'in_progress', { notes: 'decision X' })], updatedAt: 0 })
  assert.match(active, /decision X/)
  assert.match(active, /Do not redo completed steps/)
})

test('renderProjectForPrompt: tombstone and tried routes for next step', () => {
  const done = applyProjectWrite(null, writeArgs([step('a', 'completed')]), 'ws', 'lead')
  assert.match(renderProjectForPrompt(done), /Previous project plan completed/)
  const rec = applyProjectWrite(null, writeArgs([step('a', 'completed'), step('b', 'pending', { tried: 'route A failed badly' })]), 'ws', 'lead')
  const text = renderProjectForPrompt(rec)
  assert.match(text, /Tried and failed on b/)
  assert.match(text, /route A failed badly/)
  assert.match(text, /restricted to the project lead/)
})

test('renderProjectForPrompt collapses older completed steps, keeps active lines', () => {
  const steps = []
  for (let i = 0; i < 12; i++) steps.push(step(`c${i}`, 'completed'))
  steps.push(step('active1', 'in_progress'))
  const rec = applyProjectWrite(null, writeArgs(steps), 'ws', 'lead')
  const text = renderProjectForPrompt(rec, 8)
  assert.match(text, /4 earlier completed steps collapsed/)
  assert.match(text, /active1/)
  // newest 8 completed stay expanded
  assert.match(text, /c11/)
  assert.doesNotMatch(text, /\[completed\] c0:/)
  // first step active: folding marker must not overwrite it
  const steps2 = [step('first', 'in_progress'), ...steps.slice(0, 12)]
  const rec2 = applyProjectWrite(null, writeArgs(steps2), 'ws', 'lead')
  const text2 = renderProjectForPrompt(rec2, 8)
  assert.match(text2, /\[in_progress\] first:/)
  assert.match(text2, /4 earlier completed steps collapsed/)
})

test('prompt renderings stay within the char budget with explicit marker', () => {
  const steps = Array.from({ length: MAX_STEPS }, (_, i) => step(`s${i}`, 'pending', { title: 'x'.repeat(140) }))
  const rec = applyProjectWrite(null, writeArgs(steps), 'ws', 'lead')
  const text = renderProjectForPrompt(rec)
  assert.ok(text.length <= PROMPT_CHAR_BUDGET + 120, `length ${text.length}`)
  assert.match(text, /truncated for length/)
})

test('renderProjectFull shows lead, revision, notes and tried; truncation marks retrieval', () => {
  const rec = applyProjectWrite(null, writeArgs([step('a', 'completed', { notes: 'n'.repeat(3000), tried: 't'.repeat(3000) })]), 'ws', 'lead')
  // force budget pressure with many steps
  const many = Array.from({ length: 40 }, (_, i) => step(`s${i}`, 'completed', { notes: 'y'.repeat(2000) }))
  const big = applyProjectWrite(null, writeArgs(many), 'ws', 'lead')
  const text = renderProjectFull(big)
  assert.match(text, /Lead session: lead/)
  assert.match(text, /Revision: 1/)
  assert.ok(/truncated — call project_plan_read with stepId|more steps omitted/.test(text))
  const small = renderProjectFull(rec)
  assert.match(small, /tried: ttt/)
})

test('planValue and projectValue expose counts and next', () => {
  const plan = toPlan({ goal: 'g', steps: [step('a', 'completed'), step('b')] })
  const v = planValue(plan)
  assert.deepEqual(v.counts, { pending: 1, inProgress: 0, completed: 1 })
  assert.equal(v.next.id, 'b')
  const rec = applyProjectWrite(null, writeArgs([step('a', 'completed')]), 'ws', 'lead')
  const pv = projectValue(rec)
  assert.equal(pv.revision, 1)
  assert.equal(pv.leadSessionId, 'lead')
  assert.equal('next' in pv, false)
})

test('STATUSES is the shared enum', () => {
  assert.deepEqual(STATUSES, ['pending', 'in_progress', 'completed'])
})

test('ownerMatches: unowned claimable, session id, exact name, path tail', () => {
  assert.equal(ownerMatches(undefined, 'sess-1', 'worker-a'), true)
  assert.equal(ownerMatches('', 'sess-1', 'worker-a'), true)
  assert.equal(ownerMatches('sess-1', 'sess-1', ''), true)
  assert.equal(ownerMatches('worker-a', 'sess-2', 'worker-a'), true)
  assert.equal(ownerMatches('worker-a', 'sess-2', 'lead-x/worker-a'), true)
  assert.equal(ownerMatches('worker-a', 'sess-2', 'worker-b'), false)
  assert.equal(ownerMatches('worker-a', 'sess-2', 'x/worker-ab'), false)
  assert.equal(ownerMatches('lead', 'sess-2', 'lead'), true)
})

test('claimCreation: fresh claim wins, concurrent claim is blocked until TTL', () => {
  const now = 1_000_000
  const first = claimCreation({ claims: {} }, 'ws', 'sess-a', false, now)
  assert.equal(first.claims.ws.by, 'sess-a')
  // Second creator while no plan exists and the claim is fresh: blocked.
  assert.throws(() => claimCreation(first, 'ws', 'sess-b', false, now + 1000), /another session is creating/)
  // After the TTL a crashed claim no longer blocks.
  const late = claimCreation(first, 'ws', 'sess-b', false, now + CREATION_CLAIM_TTL_MS + 1)
  assert.equal(late.claims.ws.by, 'sess-b')
})

test('claimCreation: an existing plan rejects creation regardless of TTL', () => {
  const now = 1_000_000
  const claim = claimCreation({ claims: {} }, 'ws', 'sess-a', false, now)
  assert.throws(() => claimCreation(claim, 'ws', 'sess-b', true, now + 1), /already exists/)
  assert.throws(() => claimCreation(claim, 'ws', 'sess-a', true, now + CREATION_CLAIM_TTL_MS * 10), /already exists/)
})

test('claimCreation tolerates a missing claims map', () => {
  const next = claimCreation(undefined, 'ws', 'sess-a', false, 5)
  assert.equal(next.claims.ws.by, 'sess-a')
  assert.equal(next.claims.ws.at, 5)
})

test('evidenceProblem: only completion transitions are gated', () => {
  assert.equal(evidenceProblem('in_progress', undefined, 'pending'), undefined)
  assert.equal(evidenceProblem('pending', undefined, 'completed'), undefined)
  assert.equal(evidenceProblem(undefined, undefined, 'pending'), undefined)
})

test('evidenceProblem rejects missing, short, and oversized evidence', () => {
  assert.match(evidenceProblem('completed', undefined, 'in_progress'), /requires `evidence`/)
  assert.match(evidenceProblem('completed', '   ', 'pending'), /requires `evidence`/)
  assert.match(evidenceProblem('completed', 'ok', 'pending'), /too short/)
  assert.match(evidenceProblem('completed', 'x'.repeat(MAX_EVIDENCE + 1), 'pending'), /exceeds/)
  assert.equal(MIN_EVIDENCE, 12)
})

test('evidenceProblem accepts a concrete verification record', () => {
  assert.equal(evidenceProblem('completed', 'npm test -> 46 passed, 0 failed', 'pending'), undefined)
  assert.equal(evidenceProblem('completed', 'src/index.js updated; verified by manual run', 'pending'), undefined)
})

test('evidenceProblem allows re-saving a step already completed without new evidence', () => {
  assert.equal(evidenceProblem('completed', undefined, 'completed'), undefined)
})

test('applyProjectUpdate requires evidence to complete a step', () => {
  const rec = applyProjectWrite(null, writeArgs([step('a', 'in_progress', { owner: 'w' })]), 'ws', 'lead')
  assert.throws(
    () => applyProjectUpdate(rec, { expectedRevision: 1, stepId: 'a', status: 'completed' }, 'w'),
    /requires `evidence`/,
  )
  const done = applyProjectUpdate(rec, {
    expectedRevision: 1, stepId: 'a', status: 'completed', evidence: 'npm test -> 32 passed',
  }, 'w')
  assert.equal(done.steps[0].status, 'completed')
  assert.equal(done.steps[0].evidence, 'npm test -> 32 passed')
  assert.equal(done.revision, 2)
})

test('applyProjectUpdate can record evidence without changing status', () => {
  const rec = applyProjectWrite(null, writeArgs([step('a', 'in_progress', { owner: 'w' })]), 'ws', 'lead')
  const next = applyProjectUpdate(rec, {
    expectedRevision: 1, stepId: 'a', evidence: 'partial: unit tests green, integration pending',
  }, 'w')
  assert.equal(next.steps[0].status, 'in_progress')
  assert.match(next.steps[0].evidence, /partial/)
})

test('applyProjectWrite requires evidence for steps created as completed', () => {
  // Bypass the fixture helper's default evidence to exercise the gate itself.
  const bare = { id: 'a', title: 'do a', status: 'completed' }
  assert.throws(() => applyProjectWrite(null, writeArgs([bare]), 'ws', 'lead'), /requires `evidence`/)
  const withEvidence = writeArgs([step('a', 'completed', { evidence: 'migrated 12 records; spot-checked' })])
  const rec = applyProjectWrite(null, withEvidence, 'ws', 'lead')
  assert.equal(rec.steps[0].evidence, 'migrated 12 records; spot-checked')
})

test('applyProjectWrite still accepts pending and in_progress steps without evidence', () => {
  const rec = applyProjectWrite(null, writeArgs([step('a'), step('b', 'in_progress')]), 'ws', 'lead')
  assert.equal(rec.steps.length, 2)
  assert.equal('evidence' in rec.steps[0], false)
})

test('renderProjectFull surfaces evidence alongside notes and tried', () => {
  const rec = applyProjectWrite(null, writeArgs([
    step('a', 'completed', { evidence: 'npm test -> 32 passed', tried: 'route A failed' }),
  ]), 'ws', 'lead')
  const text = renderProjectFull(rec)
  assert.match(text, /evidence: npm test -> 32 passed/)
  assert.match(text, /tried: route A failed/)
})

test('critical lines survive tail truncation (next step, tried, guidance before steps)', () => {
  const steps = Array.from({ length: MAX_STEPS }, (_, i) => step(`s${i}`, 'pending', { title: 'x'.repeat(140) }))
  steps[0] = step('next-one', 'pending', { title: 'critical next', tried: 'route Z failed catastrophically' })
  const rec = applyProjectWrite(null, writeArgs(steps), 'ws', 'lead')
  const text = renderProjectForPrompt(rec)
  assert.ok(text.length <= PROMPT_CHAR_BUDGET + 120)
  assert.match(text, /Next step: next-one/)
  assert.match(text, /Tried and failed on next-one/)
  assert.match(text, /route Z failed catastrophically/)
  assert.match(text, /restricted to the project lead/)
  const nextIdx = text.indexOf('Next step:')
  const stepsIdx = text.indexOf('Steps:')
  assert.ok(nextIdx >= 0 && stepsIdx > nextIdx, 'next step must precede the step list')
})

test('session prompt also places progress and next step before the step list', () => {
  const steps = Array.from({ length: MAX_STEPS }, (_, i) => step(`s${i}`, 'pending', { title: 'y'.repeat(140) }))
  const plan = toPlan({ goal: 'g', steps })
  const text = renderPlanForPrompt(plan)
  const nextIdx = text.indexOf('Next step:')
  const stepsIdx = text.indexOf('Steps:')
  assert.ok(nextIdx >= 0 && stepsIdx > nextIdx)
  assert.match(text, /Do not redo completed steps/)
})