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
  failureAdvice, firstTokenStuckDue, formatFailureAlert, formatStuckAlert, formatRecoveryNotice,
  formatCompletionAlert, shortId,
  CORE_TOOLS, toolSetHealth, toolSetAlertDue, formatToolSetAlert,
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
// ---------------------------------------------------------------------------
// Model failure monitoring (monitor design: .butler/evidence/model-error-monitor-design.md)
// ---------------------------------------------------------------------------

test('failureAdvice maps every requested failure class to an actionable line', () => {
  // Timeout / transport / server / stream break -> retry or switch provider.
  for (const code of ['TIMEOUT', 'TRANSPORT', 'SERVER', 'STREAM_CLOSED']) {
    assert.match(failureAdvice(code), /重试/, `${code} must suggest retrying`)
  }
  assert.match(failureAdvice('RATE_LIMIT'), /限流/)
  assert.match(failureAdvice('HTTP_429', 429), /限流/, 'a bare 429 status is a rate limit too')
  // Credential problems must say retrying is useless — the user has to act.
  for (const code of ['AUTH', 'INVALID_CREDENTIAL', 'ACCOUNT_SIGN_IN_REQUIRED']) {
    assert.match(failureAdvice(code), /凭据问题/, `${code} is a credential problem`)
    assert.match(failureAdvice(code), /重试无用/, `${code} must warn that retrying cannot help`)
  }
  assert.match(failureAdvice('HTTP_401', 401), /凭据问题/)
  assert.match(failureAdvice('CONTENT_REFUSED'), /内容被拒/)
  assert.match(failureAdvice('CONTENT_REFUSED', 422), /内容被拒/, 'a 422 moderation status classifies the same')
  assert.match(failureAdvice('CONTEXT_WINDOW_EXCEEDED'), /上下文超限/)
  for (const code of ['UNKNOWN_MODEL', 'NO_ADAPTER']) {
    assert.match(failureAdvice(code), /路由无效/, `${code} is a bad route`)
  }
  for (const code of ['QUOTA', 'ACCOUNT_QUOTA']) {
    assert.match(failureAdvice(code), /余额|充值/, `${code} is billing`)
  }
  // Unknown codes still get usable advice rather than an empty string.
  assert.ok(failureAdvice('SOMETHING_NEW').length > 0)
  assert.ok(failureAdvice(undefined).length > 0)
})

test('the 2-minute outage scenario: TIMEOUT repeats classify identically and never flip class', () => {
  // The real Xash incident: a request that never produced a first token.
  assert.equal(failureAdvice('TIMEOUT'), failureAdvice('TIMEOUT', undefined))
  // A 5xx from the relay must NOT be reported as a credential problem.
  assert.doesNotMatch(failureAdvice('SERVER', 503), /凭据/)
  assert.match(failureAdvice('SERVER', 503), /重试/)
})

test('firstTokenStuckDue fires only for a request with zero tokens past the threshold', () => {
  const t0 = 1_000_000
  const THRESHOLD = 90_000
  const open = { startedAt: t0, alerted: false, chunked: false }

  assert.equal(firstTokenStuckDue(open, t0 + 89_000, THRESHOLD), false, 'not yet past 90s')
  assert.equal(firstTokenStuckDue(open, t0 + 90_000, THRESHOLD), false, 'exactly at the threshold is not yet due')
  assert.equal(firstTokenStuckDue(open, t0 + 91_000, THRESHOLD), true, 'past the threshold is stuck')

  // SLOW is not DEAD: one chunk — even a reasoning token — proves liveness.
  assert.equal(firstTokenStuckDue({ ...open, chunked: true }, t0 + 600_000, THRESHOLD), false,
    'a long thinking phase that emitted tokens must never alert')

  // One alert per request.
  assert.equal(firstTokenStuckDue({ ...open, alerted: true }, t0 + 600_000, THRESHOLD), false,
    'the same request is not re-alerted')

  // No request in flight, or a cleared window, is never stuck.
  assert.equal(firstTokenStuckDue(undefined, t0 + 600_000, THRESHOLD), false, 'no open request')
  assert.equal(firstTokenStuckDue({ alerted: false, chunked: false }, t0 + 600_000, THRESHOLD), false,
    'an entry without a start time is not stuck')
})

test('formatFailureAlert carries every field the user needs to act', () => {
  const text = formatFailureAlert({
    sessionId: 'session-a1824596',
    code: 'TIMEOUT',
    status: 504,
    message: 'Request timed out after 120s',
    requestId: 'req-abc123',
    route: 'a/gpt-6.2-sol@high',
    consecutiveErrors: 3,
    now: 1_766_000_000_000,
  })
  assert.match(text, /模型故障/)
  assert.match(text, /session-a1824596/, 'names the session')
  assert.match(text, /a\/gpt-6\.2-sol@high/, 'names the provider/model/effort')
  assert.match(text, /TIMEOUT/, 'names the error code')
  assert.match(text, /HTTP 504/, 'includes the HTTP status when present')
  assert.match(text, /Request timed out/, 'quotes the provider message')
  assert.match(text, /req-abc123/, 'includes the requestId for relay troubleshooting')
  assert.match(text, /连续失败：3 次/)
  assert.match(text, /建议：/, 'ends with actionable advice')
  assert.match(text, /重试/)
})

test('formatFailureAlert omits absent fields instead of printing undefined', () => {
  const text = formatFailureAlert({ sessionId: 's1', code: 'QUOTA', message: 'no balance', consecutiveErrors: 1 })
  assert.doesNotMatch(text, /undefined/)
  assert.doesNotMatch(text, /requestId/)
  assert.doesNotMatch(text, /路由：/)
  assert.match(text, /余额|充值/, 'still advises on the balance problem')
})

test('formatStuckAlert names the route and never claims it will interrupt', () => {
  const startedAt = 1_766_000_000_000
  const text = formatStuckAlert({
    sessionId: 'session-a1824596',
    route: 'a/gpt-6.2-sol@high',
    turn: 12,
    step: 3,
    startedAt,
    now: startedAt + 95_000,
  })
  assert.match(text, /疑似卡死/)
  assert.match(text, /95 秒/, 'states how long the request has been silent')
  assert.match(text, /a\/gpt-6\.2-sol@high/)
  assert.match(text, /turn 12 step 3/)
  assert.match(text, /不会中断/, 'the alert is a report, never an interruption')
  assert.match(text, /建议：/)
})

test('formatRecoveryNotice reports recovery once with the prior failure', () => {
  const text = formatRecoveryNotice({ sessionId: 's1', kind: 'TIMEOUT: x', since: Date.now() - 5 * MIN })
  assert.match(text, /已恢复/)
  assert.match(text, /s1/)
  assert.match(text, /TIMEOUT/)
  assert.match(text, /分钟/)
  // A notice with no known incident still renders cleanly.
  assert.doesNotMatch(formatRecoveryNotice({ sessionId: 's2' }), /undefined/)
})

test('a retried request inside one turn does not re-alert (one alert per turn)', () => {
  // The host reopens a fresh `start` window per retry. The monitor carries the
  // alert flag across those retries within the same turn, so a bad turn with 5
  // failed attempts still produces exactly one alert.
  const t0 = 5_000_000
  const THRESHOLD = 90_000
  const carry = (previous, frame) => {
    const alertedThisTurn = previous !== undefined && previous.turn === frame.turn && previous.alerted
    return { startedAt: t0, alerted: Boolean(alertedThisTurn), chunked: false, turn: frame.turn, step: frame.step }
  }

  let state = carry(undefined, { turn: 7, step: 1 })
  assert.equal(firstTokenStuckDue(state, t0 + 91_000, THRESHOLD), true, 'the first attempt alerts')
  state.alerted = true

  // Retry 2..5 of the SAME turn reopen the window; none may alert again.
  for (const step of [1, 1, 1, 1]) {
    state = carry(state, { turn: 7, step })
    assert.equal(firstTokenStuckDue(state, t0 + 91_000, THRESHOLD), false, 'a retry in the same turn is silent')
  }

  // The NEXT turn is a new incident and may alert again.
  state = carry(state, { turn: 8, step: 1 })
  assert.equal(firstTokenStuckDue(state, t0 + 91_000, THRESHOLD), true, 'a new turn re-arms')
})

// ---------------------------------------------------------------------------
// Completion-alert merging (evidence: .butler/evidence/alert-merge.md)
// The 12:39:30 incident: four briefs to a RUNNING session were steered into one
// turn; turn end emitted four near-identical alerts in the same millisecond.
// ---------------------------------------------------------------------------

const INCIDENT_IDS = [
  'a516773c-0000-4000-8000-000000000001',
  '0dc6b849-0000-4000-8000-000000000002',
  '1707557f-0000-4000-8000-000000000003',
  '275bc06e-0000-4000-8000-000000000004',
]
const INCIDENT = {
  targetSessionId: 'session-a1824596-52d1-4b26-8be8-d4f837d46098',
  turn: 4,
  workspace: 'E:\\valorant source',
  now: 1797223170328,
}

test('shortId is the stable 8-char handle used in alerts', () => {
  assert.equal(shortId('a516773c-1111-2222-3333-444455556666'), 'a516773c')
  assert.equal(shortId(''), '')
  assert.equal(shortId(undefined), '')
})

test('four briefs completing in ONE turn produce exactly ONE alert', () => {
  const text = formatCompletionAlert({ ...INCIDENT, messageIds: INCIDENT_IDS })
  // One alert, not four: the incident header appears once.
  assert.equal((text.match(/DISPATCHED TASK/g) || []).length, 1, 'a single header')
  assert.match(text, /\(4\)/, 'states how many completed')
  // Every brief is still accounted for by its short id.
  for (const id of INCIDENT_IDS) {
    const short = id.slice(0, 8)
    assert.ok(text.includes(`#${short}`), `lists #${short}`)
  }
  assert.match(text, /session-a1824596/, 'names the session')
  assert.match(text, /turn 4/, 'names the turn')
  assert.match(text, /逐条列出这 4 项/, 'asks for one result line per brief')
})

test('the merged alert does NOT embed the original brief text', () => {
  const text = formatCompletionAlert({ ...INCIDENT, messageIds: INCIDENT_IDS })
  // The old format quoted the brief; the new one never does.
  assert.doesNotMatch(text, /after your brief/, 'no brief excerpt')
  assert.doesNotMatch(text, /项目 lead 任务/, 'no brief body')
  assert.doesNotMatch(text, /…/, 'no truncated brief tail')
  // Detail is deferred to the outbox instead of being copied.
  assert.match(text, /outbox/, 'points at the outbox for detail')
})

test('a merged alert stays small no matter how many briefs it covers', () => {
  const few = formatCompletionAlert({ ...INCIDENT, messageIds: INCIDENT_IDS.slice(0, 1) })
  const many = formatCompletionAlert({
    ...INCIDENT,
    messageIds: Array.from({ length: 12 }, (_, i) => `${String(i).padStart(8, 'a')}-x`),
  })
  // Budget: the alert must stay well under the ~600 chars each OLD alert cost,
  // even with 12 briefs. Ids are the only per-brief cost.
  assert.ok(few.length < 600, `single alert ${few.length} chars`)
  assert.ok(many.length < 900, `12-brief alert ${many.length} chars`)
  // Per-brief growth is just the id, ~10 chars.
  assert.ok(many.length - few.length < 12 * 12, 'growth is one short id per brief')
})

test('a single brief still reads correctly and singular', () => {
  const text = formatCompletionAlert({ ...INCIDENT, messageIds: INCIDENT_IDS.slice(0, 1) })
  assert.match(text, /DISPATCHED TASK FINISHED/, 'singular, not TASKS')
  assert.match(text, /\(1\)/, 'states the count so the butler knows it is one task')
  assert.match(text, /#a516773c/)
  assert.match(text, /"✅ <任务>: <结果>"/, 'single-task reply format')
})

test('different turns alert independently (no cross-turn merging)', () => {
  // Two turns each completing one brief must produce two distinct alerts.
  const turnA = formatCompletionAlert({ ...INCIDENT, turn: 4, messageIds: [INCIDENT_IDS[0]] })
  const turnB = formatCompletionAlert({ ...INCIDENT, turn: 5, messageIds: [INCIDENT_IDS[1]] })
  assert.notEqual(turnA, turnB, 'turn A and turn B differ')
  assert.match(turnA, /turn 4/)
  assert.match(turnB, /turn 5/)
  assert.match(turnA, /#a516773c/)
  assert.match(turnB, /#0dc6b849/)
  // Merging is scoped to one turn, so neither alert mentions the other's id.
  assert.ok(!turnA.includes('#0dc6b849'), 'turn 4 does not claim turn 5 work')
  assert.ok(!turnB.includes('#a516773c'), 'turn 5 does not claim turn 4 work')
})

test('an empty message list never renders a bogus alert', () => {
  const text = formatCompletionAlert({ ...INCIDENT, messageIds: [] })
  // The caller must not queue this, but it must not throw or print NaN either.
  assert.doesNotMatch(text, /NaN|undefined/)
  assert.match(text, /\(0\)/)
})

// ---------------------------------------------------------------------------
// Tool-set health (see .butler/evidence/tool-recovery.md)
// ---------------------------------------------------------------------------

test('CORE_TOOLS covers the file/shell surface and nothing butler-specific', () => {
  assert.deepEqual([...CORE_TOOLS].sort(), ['edit', 'glob', 'grep', 'pwsh', 'read', 'write'])
  // butler_* surviving is the signature of the known degradation, NOT health.
  assert.ok(!CORE_TOOLS.includes('butler_report'))
  assert.ok(!CORE_TOOLS.includes('working_directory'))
})

test('toolSetHealth: a complete set is ok regardless of total size', () => {
  // Different workspaces mount different MCP servers, so the absolute count
  // varies; only core coverage decides health.
  const small = toolSetHealth(['pwsh', 'read', 'write', 'edit', 'glob', 'grep'])
  assert.equal(small.ok, true)
  assert.deepEqual(small.missing, [])
  assert.equal(small.severity, 'none')

  const large = toolSetHealth(['pwsh', 'read', 'write', 'edit', 'glob', 'grep',
    ...Array.from({ length: 60 }, (_, i) => `mcp__x__t${i}`)])
  assert.equal(large.ok, true)
  assert.equal(large.total, 66)
})

test('toolSetHealth reproduces the real 8ff256ba incident tool set', () => {
  // Verbatim shape from session-8ff256ba seq=2068 (04:50:51): every dsh-tool-*
  // gone, butler_* / plan-keeper / MCP / working_directory intact.
  const incident = [
    'butler_answer_question', 'butler_archive_session', 'butler_compact', 'butler_delete_workspace',
    'butler_list_archived', 'butler_models', 'butler_new_session', 'butler_report',
    'butler_restore_session', 'butler_send', 'butler_set_model', 'butler_set_team',
    'list_mcp_resource_templates', 'list_mcp_resources', 'load_workspace_dependencies',
    'mcp__playwright__browser_click', 'mcp__playwright__browser_close', 'mcp__playwright__browser_snapshot',
    'plan_read', 'plan_write', 'project_plan_read', 'project_plan_update', 'working_directory',
  ]
  const health = toolSetHealth(incident)
  assert.equal(health.ok, false)
  assert.equal(health.severity, 'critical')
  assert.deepEqual(health.missing, ['pwsh', 'read', 'write', 'edit', 'glob', 'grep'])
})

test('toolSetHealth: losing only grep is degraded, losing the CLI surface is critical', () => {
  const base = ['pwsh', 'read', 'write', 'edit', 'glob', 'grep']
  const noGrep = toolSetHealth(base.filter(n => n !== 'grep'))
  assert.equal(noGrep.ok, false)
  assert.equal(noGrep.severity, 'degraded')
  assert.deepEqual(noGrep.missing, ['grep'])

  for (const name of ['pwsh', 'read', 'write']) {
    const health = toolSetHealth(base.filter(n => n !== name))
    assert.equal(health.severity, 'critical', `${name} must be critical`)
    assert.deepEqual(health.missing, [name])
  }
})

test('toolSetHealth tolerates empty/undefined input without throwing', () => {
  for (const input of [undefined, null, []]) {
    const health = toolSetHealth(input)
    assert.equal(health.ok, false)
    assert.equal(health.total, 0)
    assert.equal(health.missing.length, CORE_TOOLS.length)
  }
})

test('toolSetAlertDue: one alert per episode, re-armed by recovery', () => {
  const bad = toolSetHealth(['butler_report', 'working_directory'])
  const good = toolSetHealth(['pwsh', 'read', 'write', 'edit', 'glob', 'grep'])

  // Healthy sets never alert, whatever the previous state was.
  assert.equal(toolSetAlertDue(good, 'degraded'), false)
  assert.equal(toolSetAlertDue(good, 'ok'), false)

  // First degradation alerts; repeats within the same episode stay silent.
  assert.equal(toolSetAlertDue(bad, 'ok'), true)
  assert.equal(toolSetAlertDue(bad, undefined), true)
  assert.equal(toolSetAlertDue(bad, 'degraded'), false)

  // After recovery the next degradation is a NEW episode and alerts again.
  assert.equal(toolSetAlertDue(good, 'degraded'), false)
  assert.equal(toolSetAlertDue(bad, 'ok'), true)
})

test('formatToolSetAlert names the session, the missing tools, and the recovery advice', () => {
  const health = toolSetHealth(['butler_report', 'working_directory'])
  const text = formatToolSetAlert({
    sessionId: 'session-8ff256ba-7fe6-4df1-8491-484d83338c78',
    missing: health.missing,
    severity: health.severity,
    total: health.total,
    now: Date.UTC(2026, 11, 14, 5, 50, 51),
  })
  assert.match(text, /session-8ff256ba-7fe6-4df1-8491-484d83338c78/)
  assert.match(text, /缺 6 个核心工具/)
  assert.match(text, /pwsh/)
  assert.match(text, /read/)
  assert.match(text, /当前工具数：2/)
  assert.match(text, /不要新开会话/)
  assert.match(text, /2026-12-14 05:50:51/)
  // The first report's advice ("start a new session") must not come back: the
  // incident self-healed at seq=4963 after three turns in the SAME session.
  assert.doesNotMatch(text, /请新开会话/)
})

test('formatToolSetAlert marks a non-fatal degradation distinctly', () => {
  const text = formatToolSetAlert({
    sessionId: 's', missing: ['grep'], severity: 'degraded', total: 5, now: 0,
  })
  assert.match(text, /非致命/)
  assert.match(text, /缺 1 个核心工具/)
})
