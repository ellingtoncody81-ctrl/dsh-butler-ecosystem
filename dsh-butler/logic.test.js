/**
 * Super Butler logic tests — run with: node --test logic.test.js
 * Pure rules only; no Harness runtime required.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  truncate, countStatuses, formatRoute,
  shouldPruneHealth, shouldPruneDelivered, deliveryDecision,
  observeStatus, runningTimeOf, stallDue, observeTurnStopping, stallNoticeDue,
  workspaceDeleteProblem, butlerIdentityDecision,
} from './logic.js'

const MIN = 60000

const HOUR = 3600000
const DAY = 24 * HOUR

test('truncate marks omissions', () => {
  assert.equal(truncate('abc', 5), 'abc')
  assert.equal(truncate('abcdef', 3), 'abc…')
})

test('countStatuses', () => {
  const steps = [
    { status: 'pending' }, { status: 'in_progress' }, { status: 'completed' }, { status: 'completed' },
  ]
  assert.deepEqual(countStatuses(steps), { pending: 1, inProgress: 1, completed: 2 })
  assert.deepEqual(countStatuses([]), { pending: 0, inProgress: 0, completed: 0 })
})

test('formatRoute handles unset and effort', () => {
  assert.equal(formatRoute(undefined), '')
  assert.equal(formatRoute({}), '')
  assert.equal(formatRoute({ provider: 'qwen', model: 'max' }), 'qwen/max')
  assert.equal(formatRoute({ provider: 'a', model: 'gpt', reasoningEffort: 'xhigh' }), 'a/gpt@xhigh')
})

test('shouldPruneHealth: live rows never pruned, dead rows only past retention', () => {
  const now = 100 * DAY
  const old = { lastSeen: now - 8 * DAY }
  const fresh = { lastSeen: now - 1 * HOUR }
  assert.equal(shouldPruneHealth(old, now, 7 * DAY, false), true)
  assert.equal(shouldPruneHealth(old, now, 7 * DAY, true), false, 'live sessions keep rows regardless of age')
  assert.equal(shouldPruneHealth(fresh, now, 7 * DAY, false), false)
  assert.equal(shouldPruneHealth(undefined, now, 7 * DAY, false), false)
})

test('shouldPruneDelivered', () => {
  const now = 100 * DAY
  assert.equal(shouldPruneDelivered({ status: 'delivered', deliveredAt: now - 8 * DAY }, now, 7 * DAY), true)
  assert.equal(shouldPruneDelivered({ status: 'delivered', deliveredAt: now - HOUR }, now, 7 * DAY), false)
  assert.equal(shouldPruneDelivered({ status: 'pending' }, now, 7 * DAY), false)
})

test('deliveryDecision covers cap, liveness, and status gates', () => {
  assert.equal(deliveryDecision({ status: 'delivered' }, true, 3), 'skip')
  assert.equal(deliveryDecision({ status: 'delivering' }, true, 3), 'skip')
  assert.equal(deliveryDecision({ status: 'pending', attempts: 3 }, true, 3), 'fail')
  assert.equal(deliveryDecision({ status: 'pending', attempts: 1 }, false, 3), 'skip')
  assert.equal(deliveryDecision({ status: 'pending' }, true, 3), 'deliver')
  assert.equal(deliveryDecision(null, true, 3), 'skip')
})

test('requeue transform returns delivering to pending and preserves other states', () => {
  // Mirrors the delivery catch-block transform in index.js.
  const requeue = current => (current.status === 'delivering' ? { ...current, status: 'pending' } : current)
  const delivering = { id: 'm1', status: 'delivering', attempts: 2 }
  const next = requeue(delivering)
  assert.equal(next.status, 'pending')
  assert.equal(next.attempts, 2, 'attempt count is preserved for the cap')
  const delivered = { id: 'm2', status: 'delivered' }
  assert.equal(requeue(delivered).status, 'delivered', 'a settled message is never reopened')
})

// Regression: the false stall alert of 2026-12-14. A session finished turn 20 at
// 01:44:31, sat idle ~12 minutes, started turn 21 at 01:56:36. The old logic
// measured from lastTurnEndAt and reported "running 15 minutes" at 01:59:34 when
// the turn had run under 3 minutes. Idle time must never count as running time.
test('idle→running resets the current-turn baseline (false-stall regression)', () => {
  const turn20End = new Date('2026-12-14T01:44:31+08:00').getTime()
  const turn21Start = new Date('2026-12-14T01:56:36+08:00').getTime()
  const alertTime = new Date('2026-12-14T01:59:34+08:00').getTime()

  const idle = {
    sessionId: 's', consecutiveErrors: 0, lastError: '', lastErrorAt: 0,
    lastTurnEndAt: turn20End, turnStartedAt: undefined, lastStatus: 'idle',
    lastSeen: turn20End, stallAlerted: false,
  }
  // Still idle: no running time, nothing due.
  assert.equal(runningTimeOf(idle, alertTime), undefined)
  assert.equal(stallDue(idle, alertTime, 15), false)

  // Turn 21 starts: baseline moves to the turn start, NOT the previous turn end.
  const running = observeStatus(idle, 'running', turn21Start)
  assert.equal(running.turnStartedAt, turn21Start)
  const runningMs = runningTimeOf(running, alertTime)
  assert.equal(Math.round(runningMs / MIN), 3, 'only the current turn counts (~3 min)')
  assert.equal(stallDue(running, alertTime, 15), false, 'must NOT alert despite ~15 min since last turn end')
})

test('stallDue fires only after the current turn itself exceeds the threshold', () => {
  const start = 1_000_000
  const running = observeStatus({
    sessionId: 's', consecutiveErrors: 0, lastError: '', lastErrorAt: 0,
    lastTurnEndAt: start - 60 * MIN, turnStartedAt: undefined, lastStatus: 'idle',
    lastSeen: start, stallAlerted: false,
  }, 'running', start)
  assert.equal(stallDue(running, start + 14 * MIN, 15), false)
  assert.equal(stallDue(running, start + 16 * MIN, 15), true)
})

test('a repeated running status does not reset the baseline; idle→running does', () => {
  const t0 = 1_000_000
  const base = {
    sessionId: 's', consecutiveErrors: 0, lastError: '', lastErrorAt: 0,
    lastTurnEndAt: t0, turnStartedAt: undefined, lastStatus: 'idle',
    lastSeen: t0, stallAlerted: false,
  }
  const started = observeStatus(base, 'running', t0)
  const stillRunning = observeStatus(started, 'running', t0 + 5 * MIN)
  assert.equal(stillRunning.turnStartedAt, t0, 'a running→running observation keeps the turn start')
  const restarted = observeStatus(observeStatus(stillRunning, 'idle', t0 + 6 * MIN), 'running', t0 + 20 * MIN)
  assert.equal(restarted.turnStartedAt, t0 + 20 * MIN, 'a new idle→running edge starts a new turn')
})

test('stall reminder fires once per turn and rearms on the next turn', () => {
  const t0 = 1_000_000
  const base = {
    sessionId: 's', consecutiveErrors: 0, lastError: '', lastErrorAt: 0,
    lastTurnEndAt: t0, turnStartedAt: undefined, lastStatus: 'idle',
    lastSeen: t0, stallAlerted: false,
  }
  const running = observeStatus(base, 'running', t0)
  const later = t0 + 20 * MIN
  assert.equal(stallDue(running, later, 15), true)
  const alerted = { ...running, stallAlerted: true }
  assert.equal(stallDue(alerted, later, 15), false, 'one notice per turn')
  const nextTurn = observeStatus({ ...alerted, lastStatus: 'idle' }, 'running', later + MIN)
  assert.equal(nextTurn.stallAlerted, false, 'a new turn rearms the notice')
  assert.equal(stallDue(nextTurn, later + 2 * MIN, 15), false)
})

// Review item 2: an anomalous event order (turn-stopping then running with no
// separate idle status) must still start a fresh turn, not reuse the old one.
test('turn-stopping promotes to idle so the next running starts a new turn', () => {
  const t0 = 1_000_000
  const base = {
    sessionId: 's', consecutiveErrors: 3, lastError: 'X: y', lastErrorAt: t0,
    lastTurnEndAt: t0, turnStartedAt: undefined, lastStatus: 'idle',
    lastSeen: t0, stallAlerted: false,
  }
  const running = observeStatus(base, 'running', t0)
  const stopped = observeTurnStopping(running, t0 + 5 * MIN)
  assert.equal(stopped.lastStatus, 'idle', 'turn end states idle explicitly')
  assert.equal(stopped.turnStartedAt, undefined)
  assert.equal(stopped.stallAlerted, false)
  assert.equal(stopped.consecutiveErrors, 0, 'a clean turn end resets error streaks')
  // No intermediate 'idle' status event arrives: running comes straight after.
  const nextTurn = observeStatus(stopped, 'running', t0 + 20 * MIN)
  assert.equal(nextTurn.turnStartedAt, t0 + 20 * MIN, 'baseline is the NEW turn, not the old one')
  assert.equal(runningTimeOf(nextTurn, t0 + 21 * MIN), MIN, 'only the new turn counts')
})

// Review item 3: with no butler registered the notice must NOT be consumed.
test('stallNoticeDue refuses to consume an episode while no butler exists', () => {
  const t0 = 1_000_000
  const running = observeStatus({
    sessionId: 's', consecutiveErrors: 0, lastError: '', lastErrorAt: 0,
    lastTurnEndAt: t0, turnStartedAt: undefined, lastStatus: 'idle',
    lastSeen: t0, stallAlerted: false,
  }, 'running', t0)
  const later = t0 + 20 * MIN
  assert.equal(stallNoticeDue(running, '', later, 15), false, 'no butler: nothing may be marked alerted')
  assert.equal(running.stallAlerted, false, 'the episode stays unconsumed')
  assert.equal(stallNoticeDue(running, 'butler-session', later, 15), true, 'once a butler exists it fires')
  assert.equal(stallNoticeDue({ ...running, stallAlerted: true }, 'butler-session', later, 15), false)
  assert.equal(stallNoticeDue(running, 'butler-session', t0 + 5 * MIN, 15), false, 'still inside the threshold')
})

// Review item 4: a delivery pass that outlives its interval must not overlap.
test('delivery pass guard prevents overlapping passes', async () => {
  let running = false
  let concurrent = 0
  let maxConcurrent = 0
  const pass = async () => {
    if (running) return
    running = true
    concurrent++
    maxConcurrent = Math.max(maxConcurrent, concurrent)
    try {
      await new Promise(resolve => setTimeout(resolve, 20))
    } finally {
      concurrent--
      running = false
    }
  }
  await Promise.all([pass(), pass(), pass()])
  assert.equal(maxConcurrent, 1, 'only one pass runs at a time')
})

// Workspace deletion guard: only the registration goes away; the directory and
// every session log survive, so the guard is about intent, not data loss.
test('workspaceDeleteProblem refuses the workspace the caller runs in', () => {
  const problem = workspaceDeleteProblem({
    workspacePath: 'C:\\ws', ownCwd: 'C:\\ws', sessionIds: [], archivedSessionIds: [],
  })
  assert.match(problem, /current session is running in this workspace/)
})

test('workspaceDeleteProblem refuses while unarchived sessions remain', () => {
  const problem = workspaceDeleteProblem({
    workspacePath: 'C:\\ws', ownCwd: 'C:\\other',
    sessionIds: ['s1', 's2'], archivedSessionIds: ['s2'],
  })
  assert.match(problem, /1 session\(s\) are not archived/)
  assert.match(problem, /s1/, 'the blocking session is named')
})

test('workspaceDeleteProblem allows force and treats fully archived workspaces as clear', () => {
  assert.equal(workspaceDeleteProblem({
    workspacePath: 'C:\\ws', ownCwd: 'C:\\other', sessionIds: ['s1'], archivedSessionIds: [], force: true,
  }), undefined)
  assert.equal(workspaceDeleteProblem({
    workspacePath: 'C:\\ws', ownCwd: 'C:\\other', sessionIds: ['s1', 's2'], archivedSessionIds: ['s1', 's2'],
  }), undefined, 'a workspace whose sessions are all archived is clear')
  assert.equal(workspaceDeleteProblem({
    workspacePath: 'C:\\ws', ownCwd: 'C:\\other', sessionIds: [], archivedSessionIds: [],
  }), undefined)
})

test('workspaceDeleteProblem still refuses the own workspace even with force', () => {
  const problem = workspaceDeleteProblem({
    workspacePath: 'C:\\ws', ownCwd: 'C:\\ws', sessionIds: ['s1'], archivedSessionIds: [], force: true,
  })
  assert.match(problem, /current session is running in this workspace/,
    'force overrides the session check, never the in-use check')
})

// Measured defect: editing/rewinding a butler conversation forks the Session,
// producing a NEW id with no parentSession lineage. A strict equality check
// then denied every butler_* tool forever, and the user had to re-run /butler.
const REG = {
  registeredSessionId: 'session-old',
  registeredCwd: 'C:\\ws',
  registeredAt: 1_000_000,
}
const forkedCaller = {
  callerSessionId: 'session-fork',
  callerCwd: 'C:\\ws',
  callerCreatedAt: 1_500_000,
  callerIsRoot: true,
}

test('butlerIdentityDecision allows the registered butler itself', () => {
  const decision = butlerIdentityDecision({
    ...REG, callerSessionId: 'session-old', callerCwd: 'C:\\ws', callerCreatedAt: 1, callerIsRoot: true,
  })
  assert.equal(decision.action, 'allow')
})

test('butlerIdentityDecision migrates identity across a fork', () => {
  const decision = butlerIdentityDecision({ ...REG, ...forkedCaller })
  assert.equal(decision.action, 'migrate', 'a later root session in the same cwd inherits the role')
  assert.match(decision.reason, /migrated/)
})

test('butlerIdentityDecision never grants the role from nothing', () => {
  const decision = butlerIdentityDecision({
    ...forkedCaller, registeredSessionId: '', registeredCwd: undefined, registeredAt: 0,
  })
  assert.equal(decision.action, 'deny', 'only the user /butler may create the role')
  assert.match(decision.reason, /no butler is registered yet/)
})

test('butlerIdentityDecision denies subagents, other cwds, and older sessions', () => {
  assert.equal(butlerIdentityDecision({ ...REG, ...forkedCaller, callerIsRoot: false }).action, 'deny',
    'a subagent must never seize the role')
  assert.equal(butlerIdentityDecision({ ...REG, ...forkedCaller, callerCwd: 'C:\\other' }).action, 'deny',
    'a different workspace is not a continuation')
  assert.equal(butlerIdentityDecision({ ...REG, ...forkedCaller, callerCreatedAt: 500_000 }).action, 'deny',
    'a session older than the registration is not a fork of it')
  assert.equal(butlerIdentityDecision({ ...REG, ...forkedCaller, callerCreatedAt: undefined }).action, 'deny',
    'unknown creation time never migrates')
})