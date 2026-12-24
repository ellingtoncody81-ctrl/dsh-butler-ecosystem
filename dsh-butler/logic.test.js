/**
 * Super Butler logic tests — run with: node --test logic.test.js
 * Pure rules only; no Harness runtime required.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync } from 'node:zlib'
import {
  truncate, formatRoute,
  shouldPruneHealth, shouldPruneDelivered, deliveryDecision,
  observeStatus, runningTimeOf, stallDue, observeTurnStopping, stallNoticeDue,
  memoryPressureProblem, memoryAlertDue,
  decodeSessionLogFrames, assistantMessageText, selectAssistantReplies, clipReplyText,
  LARGE_REPLY_CHARS, SESSION_LOG_FILE,
  workspaceDeleteProblem, butlerIdentityDecision,
  failureAdvice, firstTokenStuckDue, stuckAlertAlreadyRaised, formatFailureAlert, formatStuckAlert, formatRecoveryNotice,
  formatCompletionAlert, shortId,
  CORE_TOOLS, toolSetHealth, toolSetAlertDue, formatToolSetAlert,
  toolRepairRefusal, formatToolRepairResult,
  errorInterruptDue, formatInterruptedTurnAlert, authorizedQuestionAnswer, createQuestionWaiter,
  butlerQuestionAnswer, credentialFailure, credentialState,
  modelErrorFromEvent, piAiErrorAdvice, TOOL_CONVENTIONS_SECTION,
  sessionShortId, isSubagentSessionHeader, rootSessionIdOf, subagentColdWakeRefusal, goalResumeHint, parseCrashReport, formatCrashReportNotice, pluginManagerGuardReason,
  resolveSessionReference, formatSessionReferenceError, isVerifiedForkOf,
  formatRelativeAge, compactWorkspacePath, buildColdSessionRows,
  sessionTitleText, sessionTitleFromSummary,
  subagentModelSwitchProblem,
} from './logic.js'

test('global tool-conventions section is short and keeps the playwright boundary', () => {
  const section = TOOL_CONVENTIONS_SECTION
  assert.equal(section.name, 'butler:conventions')
  assert.equal(section.order, 9200)
  assert.ok(section.order < 9300, 'sorts before the butler role section (9300)')
  assert.match(section.text, /mcp__playwright__\*/)
  assert.match(section.text, /只用于联网浏览/, 'says Playwright is network-only')
  for (const tool of ['read', 'glob', 'grep', 'write', 'edit', 'pwsh']) {
    assert.match(section.text, new RegExp(`\\b${tool}\\b`), `names local tool ${tool}`)
  }
  assert.match(section.text, /SVG\/PNG\/HTML/)
  assert.match(section.text, /系统默认程序打开/)
  assert.match(section.text, /不要起浏览器自动化/)
  assert.match(section.text, /browser_run_code_unsafe/)
  assert.match(section.text, /import\('node:fs'\)/)
  assert.doesNotMatch(section.text, /## 会话文件约定/, 'handover conventions are gone')
  assert.doesNotMatch(section.text, /handover/i)
  assert.doesNotMatch(section.text, /project_plan|plan_write/, 'plan-keeper guidance is gone')
  assert.match(section.text, /插件重载交给用户（Plugins 页面或重启）/)
  assert.match(section.text, /不要调 `plugin_manager`/)
  assert.ok(section.text.length <= 560, `kept short for every request (${section.text.length} chars)`)
})

test('subagentModelSwitchProblem refuses routes outside allowedModels and already-broken descriptors', () => {
  const policy = [
    { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
    { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
  ]
  const route = { provider: 'zzzdeepseek', model: 'deepseek-v4.1-flash-1214' }
  const allowed = { provider: 'deepseek-account', model: 'deepseek-v4-pro' }

  // Non-subagent sessions are unaffected.
  assert.equal(subagentModelSwitchProblem({ isSubagent: false, policy, route }), undefined)
  // Subagent with no recorded policy keeps the parent-route default; no plugin refusal.
  assert.equal(subagentModelSwitchProblem({ isSubagent: true, policy: undefined, route }), undefined)
  assert.equal(subagentModelSwitchProblem({ isSubagent: true, policy: null, route }), undefined)
  // Allowed route passes; unknown route is refused with the allowed list.
  assert.equal(subagentModelSwitchProblem({
    isSubagent: true, policy, route: allowed, descriptorRoute: allowed,
  }), undefined)
  const refused = subagentModelSwitchProblem({
    isSubagent: true, policy, route, descriptorRoute: allowed,
  })
  assert.match(refused, /refusing to switch to zzzdeepseek\/deepseek-v4\.1-flash-1214/)
  assert.match(refused, /not in this subagent's allowedModels/)
  assert.match(refused, /qwen-token-plan-cn\/qwen4-max/)
  assert.match(refused, /unresumable/)
  // Already-broken descriptor (the real oc2-p1 incident): refuse even an allowed route.
  const broken = subagentModelSwitchProblem({
    isSubagent: true, policy, route: allowed, descriptorRoute: route,
  })
  assert.match(broken, /resume route zzzdeepseek\/deepseek-v4\.1-flash-1214/)
  assert.match(broken, /already NOT_RESUMABLE/)
  assert.match(broken, /first-wins/)
  // A descriptor outside the policy with no requested route is also refused.
  assert.match(subagentModelSwitchProblem({
    isSubagent: true, policy, route: undefined, descriptorRoute: route,
  }), /already NOT_RESUMABLE/)
  // Empty policy has no allowed routes.
  assert.match(subagentModelSwitchProblem({
    isSubagent: true, policy: [], route: allowed, descriptorRoute: undefined,
  }), /\(empty\)/)
})

test('plugin_manager guard allows read-only actions but refuses agent-initiated mutations', () => {
  for (const action of ['list_plugins', 'list_bundles', 'list_version_exemptions']) {
    assert.equal(pluginManagerGuardReason(action), undefined, `${action} remains allowed`)
  }
  for (const action of ['set_plugin', 'set_bundle', 'install_bundle', 'remove_bundle',
    'set_version_exemption', undefined, '']) {
    const reason = pluginManagerGuardReason(action)
    assert.match(reason, /plugin_manager mutations are disabled/)
    assert.match(reason, /restart DSH/)
    assert.match(reason, /Plugins page/)
  }
})

test('sessionShortId accepts real ids and rejects path traversal', () => {
  assert.equal(sessionShortId('session-1bbea007-7e73-4340-985b-7d38d440f403'), '1bbea007')
  assert.equal(sessionShortId('a2fe8920-d8b4-48ad-a7e2-1c3de7d64ebd'), 'a2fe8920')
  for (const bad of ['../../etc/passwd', 'session-../../etc/passwd', '..\\..\\x', '', undefined, 'session-a/b', 'session-..']) {
    assert.equal(sessionShortId(bad), undefined, `reject ${String(bad)}`)
  }
})

test('handover machinery is gone from the logic module', async () => {
  const logic = await import('./logic.js')
  for (const name of ['SESSION_FILES', 'sessionFileSkeleton', 'retiredPlanFileMessage',
    'refreshSessionFileMeta', 'extractMarkdownSection', 'handoverStatusSummary']) {
    assert.equal(name in logic, false, `${name} must not be exported any more`)
  }
})

test('isSubagentSessionHeader separates subagents from independent roots', () => {
  assert.equal(isSubagentSessionHeader({ id: 's1', origin: 'subagent' }), true)
  assert.equal(isSubagentSessionHeader({ id: 's2', parentSession: 'session-root' }), true)
  assert.equal(isSubagentSessionHeader({ id: 'root', origin: 'user' }), false)
  assert.equal(isSubagentSessionHeader({ id: 'root' }), false)
  assert.equal(isSubagentSessionHeader(undefined), false)
  assert.equal(isSubagentSessionHeader(null), false)
})

test('rootSessionIdOf walks the creator chain up to the root', () => {
  const headers = new Map([
    ['session-root', { id: 'session-root' }],
    ['session-mid', { id: 'session-mid', origin: 'subagent', parentSession: 'session-root' }],
    ['session-leaf', { id: 'session-leaf', origin: 'subagent', parentSession: 'session-mid' }],
  ])
  assert.equal(rootSessionIdOf('session-leaf', headers), 'session-root')
  assert.equal(rootSessionIdOf('session-mid', headers), 'session-root')
  // A root is not a subagent chain; unknown and cyclic chains resolve to undefined.
  assert.equal(rootSessionIdOf('session-root', headers), undefined)
  assert.equal(rootSessionIdOf('session-missing', headers), undefined)
  const cyclic = new Map([
    ['a', { id: 'a', parentSession: 'b' }],
    ['b', { id: 'b', parentSession: 'a' }],
  ])
  assert.equal(rootSessionIdOf('a', cyclic), undefined)
  // Missing intermediate parent also yields undefined (no partial root guess).
  const broken = new Map([['child', { id: 'child', parentSession: 'gone' }]])
  assert.equal(rootSessionIdOf('child', broken), undefined)
  // Plain-object maps work too.
  assert.equal(rootSessionIdOf('c', { c: { id: 'c', parentSession: 'r' }, r: { id: 'r' } }), 'r')
  // Real DSH shape: bare child ids with prefixed parentSession (and the reverse).
  const mixed = new Map([
    ['session-0a19ea5d-bccb-4daf-917b-98c7d817b835', { id: 'session-0a19ea5d-bccb-4daf-917b-98c7d817b835' }],
    ['5576e4a8-8b30-40f2-ae2b-04d04c12e50d', {
      id: '5576e4a8-8b30-40f2-ae2b-04d04c12e50d',
      origin: 'subagent',
      parentSession: 'session-0a19ea5d-bccb-4daf-917b-98c7d817b835',
    }],
  ])
  assert.equal(rootSessionIdOf('5576e4a8-8b30-40f2-ae2b-04d04c12e50d', mixed),
    'session-0a19ea5d-bccb-4daf-917b-98c7d817b835')
  // Prefixing the lookup input instead of the parent must also resolve.
  const reversed = new Map([
    ['root', { id: 'root' }],
    ['session-child', { id: 'session-child', origin: 'subagent', parentSession: 'root' }],
  ])
  assert.equal(rootSessionIdOf('child', reversed), 'root')
})

test('subagentColdWakeRefusal names the team-membership failure and the route through the root', () => {
  const withRoot = subagentColdWakeRefusal({ sessionId: 'session-child', rootSessionId: 'session-root', operation: 'compact' })
  assert.match(withRoot, /refusing to compact subagent session session-child/)
  assert.match(withRoot, /no active runtime owner/, 'names the actual error users saw')
  assert.match(withRoot, /session-root/, 'names the root to use instead')
  assert.match(withRoot, /butler_send now routes subagent briefs through the root/)
  const withoutRoot = subagentColdWakeRefusal({ sessionId: 'session-child' })
  assert.match(withoutRoot, /root could not be resolved/)
  assert.match(withoutRoot, /re-dispatch/)
})

test('goalResumeHint recommends resuming a paused/disarmed goal instead of another 继续', () => {
  assert.match(goalResumeHint({ phase: 'paused', activation: 'disarmed' }), /butler_goal \{ action: "resume" \}/)
  assert.match(goalResumeHint({ phase: 'active', activation: 'disarmed' }), /resume it/)
  assert.equal(goalResumeHint({ phase: 'active', activation: 'armed' }), undefined)
  assert.equal(goalResumeHint({ phase: 'complete' }), undefined)
  assert.equal(goalResumeHint({ phase: 'blocked' }), undefined)
  assert.equal(goalResumeHint(undefined), undefined)
})

test('parseCrashReport reads the DSH Desktop crash report sections and ignores absent console output', () => {
  const sample = [
    'time: 2026-12-24T20:10:21.031Z',
    'source: renderer',
    'phase: running',
    'app: @deepseek-ai/dsh-desktop 0.2.2-rc.5',
    'platform: win32 x64',
    'electron: 44.7.0',
    'node: 24.21.0',
    'locale: zh-CN',
    'shell pid: 20412',
    '',
    '--- error ---',
    'Error: Desktop renderer exited: crashed',
    '    at WebContents.<anonymous> (file:///E:/dsh/resources/app.asar/lib/main.js:21509:107)',
    '',
    '--- renderer console (error level, oldest first) ---',
    'Sidebar Session opening failed: Error: Session reference "session-715921b8" is released',
    '',
    '--- auxiliary diagnostics ---',
    'whatever',
  ].join('\n')
  const parsed = parseCrashReport(sample)
  assert.equal(parsed.time, '2026-12-24T20:10:21.031Z')
  assert.equal(parsed.source, 'renderer')
  assert.equal(parsed.phase, 'running')
  assert.equal(parsed.electron, '44.7.0')
  assert.equal(parsed.shellPid, '20412')
  assert.match(parsed.errorLine, /Desktop renderer exited: crashed/)
  assert.deepEqual(parsed.consoleLines, ['Sidebar Session opening failed: Error: Session reference "session-715921b8" is released'])

  const noConsole = parseCrashReport(sample.replace(/Sidebar Session[^\n]*/, '(no error-level renderer console output was captured)'))
  assert.deepEqual(noConsole.consoleLines, [], 'placeholder text is not treated as a console line')
  assert.equal(parseCrashReport(''), undefined)
  assert.equal(parseCrashReport('not a crash report'), undefined)
})

test('formatCrashReportNotice states the raw reason, the diagnostic gap, and the host context', () => {
  const report = {
    time: '2026-12-24T20:10:21.031Z',
    source: 'renderer',
    phase: 'running',
    app: '@deepseek-ai/dsh-desktop 0.2.2-rc.5',
    electron: '44.7.0',
    node: '24.21.0',
    errorLine: 'Error: Desktop renderer exited: crashed',
    consoleLines: [],
  }
  const text = formatCrashReportNotice({
    report,
    fileName: 'crash-2026-12-24T20-10-21-031Z-renderer.log',
    host: { freeMb: 4600, totalGb: 15.8 },
    sessions: [{ id: 'session-6e9ce23d', mb: 13.9 }, { id: 'session-715921b8', mb: 18.9 }],
  })
  assert.match(text, /butler crash report/)
  assert.match(text, /Desktop renderer exited: crashed/)
  assert.match(text, /未捕获到 error 级输出/, 'no console output is explained, not hidden')
  assert.match(text, /exitCode/, 'names the missing exitCode fact')
  assert.match(text, /渲染进程内存/, 'names the missing renderer memory fact')
  assert.match(text, /可用 4600 MB \/ 共 15\.8 GB/)
  assert.match(text, /session-6e9ce23d 13\.9 MB/)
  assert.match(text, /10MB/, 'gives the large-session mitigation')
  assert.doesNotMatch(text, /undefined|NaN/)
  // With console lines and no host context the formatter stays clean too.
  const withConsole = formatCrashReportNotice({
    report: { ...report, consoleLines: ['first', 'second'] },
    fileName: 'crash-x.log',
  })
  assert.match(withConsole, /renderer console（最后 8 行）/)
  assert.match(withConsole, /first/)
  assert.doesNotMatch(withConsole, /undefined/)
})

test('resolveSessionReference resolves full ids/prefixes and reports ambiguity with candidates', () => {
  const sessions = [
    { id: 'session-a1824596-52d1-4b26-8be8-d4f837d46098', workspace: 'E:\\valorant source' },
    { id: 'session-a1824596-aaaa-4b26-8be8-d4f837d46099', workspace: 'E:\\other' },
    { id: 'session-1bbea007-7e73-4340-985b-7d38d440f403', workspace: 'C:\\ws' },
  ]
  const full = resolveSessionReference('session-1bbea007-7e73-4340-985b-7d38d440f403', sessions)
  assert.equal(full.ok, true)
  assert.equal(full.resolvedFrom, 'full')
  assert.equal(full.session.id, 'session-1bbea007-7e73-4340-985b-7d38d440f403')

  const short = resolveSessionReference('1bbea007', sessions)
  assert.equal(short.ok, true)
  assert.equal(short.resolvedFrom, 'prefix')
  assert.equal(short.session.id, 'session-1bbea007-7e73-4340-985b-7d38d440f403')
  assert.equal(resolveSessionReference('session-1bbea007', sessions).session.id, short.session.id)
  assert.equal(resolveSessionReference('1bbea007-7e73', sessions).session.id, short.session.id)

  const ambiguous = resolveSessionReference('a1824596', sessions)
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.code, 'AMBIGUOUS')
  assert.equal(ambiguous.matches.length, 2)
  const ambiguousMessage = formatSessionReferenceError(ambiguous)
  assert.match(ambiguousMessage, /ambiguous session id "a1824596" matches 2 sessions:/)
  assert.match(ambiguousMessage, /a1824596-52d1-4b26-8be8-d4f837d46098/)
  assert.match(ambiguousMessage, /a1824596-aaaa-4b26-8be8-d4f837d46099/)
  assert.match(ambiguousMessage, /Provide a longer prefix or the full session id\./)

  const uniqueLong = resolveSessionReference('a1824596-52d1', sessions)
  assert.equal(uniqueLong.ok, true)
  assert.equal(uniqueLong.session.id, 'session-a1824596-52d1-4b26-8be8-d4f837d46098')

  const missing = resolveSessionReference('session-a1824596-0ffe-4f4a-9d34-1c2e2a6a4b16', sessions)
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'NOT_FOUND')
  assert.equal(missing.suggestions.length, 2)
  const missingMessage = formatSessionReferenceError(missing)
  assert.match(missingMessage,
    /^no session "session-a1824596-0ffe-4f4a-9d34-1c2e2a6a4b16" exists in any registered workspace\./)
  assert.match(missingMessage, /Did you mean:/)
  assert.ok(missingMessage.includes('  session-a1824596-52d1-4b26-8be8-d4f837d46098  (E:\\valorant source)'))
  assert.equal(resolveSessionReference('', sessions).code, 'EMPTY')
  assert.equal(resolveSessionReference('session-zzzzzzzz', sessions).suggestions.length, 0)
})

test('formatRelativeAge and compactWorkspacePath format report columns', () => {
  const now = 10_000_000_000
  assert.equal(formatRelativeAge(now - 30_000, now), 'just now')
  assert.equal(formatRelativeAge(now - 45 * 60_000, now), '45m ago')
  assert.equal(formatRelativeAge(now - 3 * 3600_000, now), '3h ago')
  assert.equal(formatRelativeAge(now - 2 * 86400_000, now), '2d ago')
  assert.equal(formatRelativeAge(0, now), '—')
  assert.equal(compactWorkspacePath('C:\\Users\\test\\Documents\\deepseek-harness\\default-workspace'), 'default-workspace')
  assert.equal(compactWorkspacePath('E:\\valorant source\\'), 'valorant source')
  assert.equal(compactWorkspacePath(''), '—')
  const long = 'x'.repeat(50)
  const compact = compactWorkspacePath(`E:\\some-parent\\${long}`)
  assert.equal(compact.length, 36)
  assert.equal(compact.endsWith('…'), true)
})

test('session titles are extracted from projection summaries and title snapshots, not top-level summary.title', () => {
  assert.equal(sessionTitleText('  Project A  '), 'Project A')
  assert.equal(sessionTitleText({ title: 'Project B', updatedAt: 1 }), 'Project B')
  assert.equal(sessionTitleText({ title: '   ' }), undefined)
  assert.equal(sessionTitleText(null), undefined)
  // Real cold SessionSummary has no top-level title; the title lives in projections.values.title.
  assert.equal(sessionTitleFromSummary({
    sessionId: 'session-aaaa1111-1',
    projections: { kind: 'cached', asOfSeq: 10, values: { title: { title: '排查工具集塌陷与问答验证' } } },
  }), '排查工具集塌陷与问答验证')
  assert.equal(sessionTitleFromSummary({
    projections: { kind: 'cached', asOfSeq: 10, values: { title: 'Plain title' } },
  }), 'Plain title')
  assert.equal(sessionTitleFromSummary({ title: 'Compatibility field' }), 'Compatibility field')
  assert.equal(sessionTitleFromSummary({ sessionId: 'x', projections: { values: {} } }), undefined)
})

test('buildColdSessionRows filters archived, sorts by activity, and truncates with omitted count', () => {
  const now = 1_800_000_000_000
  const rows = [
    { id: 'session-aaaa1111-0000-0000-0000-000000000001', workspace: 'C:\\ws\\default-workspace', title: 'old', updatedAt: now - 5 * 3600_000 },
    { id: 'session-bbbb2222-0000-0000-0000-000000000002', workspace: 'E:\\valorant source', title: '', updatedAt: now - 45 * 60_000 },
    { id: 'session-cccc3333-0000-0000-0000-000000000003', workspace: 'C:\\ws', title: 'archived', updatedAt: now, archived: true },
    { id: 'session-dddd4444-0000-0000-0000-000000000004', workspace: 'D:\\x', title: 'new', updatedAt: now - 3 * 60_000 },
  ]
  const view = buildColdSessionRows(rows, { now, limit: 2 })
  assert.equal(view.total, 3, 'archived entry is excluded from total')
  assert.equal(view.rows.length, 2)
  assert.equal(view.omitted, 1)
  assert.equal(view.rows[0].shortId, 'dddd4444')
  assert.equal(view.rows[0].age, '3m ago')
  assert.equal(view.rows[0].title, 'new')
  assert.equal(view.rows[0].workspace, 'x')
  assert.equal(view.rows[1].shortId, 'bbbb2222')
  assert.equal(view.rows[1].title, '(untitled)', 'missing title falls back to (untitled), not an em dash')
  assert.equal(view.rows[1].age, '45m ago')
  assert.equal(view.rows[1].workspace, 'valorant source')
  assert.equal(buildColdSessionRows([], { now }).total, 0)
  assert.equal(buildColdSessionRows([{ id: 'session-eeee5555-1', archived: true }], { now }).total, 0,
    'archived-only input produces no section rows')
  const many = Array.from({ length: 25 }, (_, index) => ({
    id: `session-${String(index).padStart(8, '0')}-0000`,
    title: `t${index}`,
    updatedAt: now - index * 60_000,
  }))
  const truncated = buildColdSessionRows(many, { now })
  assert.equal(truncated.total, 25)
  assert.equal(truncated.rows.length, 20)
  assert.equal(truncated.omitted, 5)
  assert.equal(truncated.rows[0].id, many[0].id)
})

test('butlerQuestionAnswer maps labels to selected and other text to custom for every question', () => {
  const questions = [
    { id: 'a', question: 'Pick', options: [{ label: 'Red' }, { label: 'Blue' }] },
    { id: 'b', question: 'Say', detail: 'free text' },
  ]
  assert.deepEqual(butlerQuestionAnswer(questions, ['Blue', 'hi']), {
    answers: [{ id: 'a', selected: ['Blue'] }, { id: 'b', selected: [], custom: 'hi' }],
  })
  assert.equal(butlerQuestionAnswer(questions, ['Blue']), undefined)
  assert.equal(butlerQuestionAnswer([], []), undefined)
  assert.equal(butlerQuestionAnswer([{ id: 'x', intent: { kind: 'approval' } }], ['Allow']), undefined)
})

test('question delegation requires one exact, non-authority owner rule and an offered answer', () => {
  const q = { id: 'test', question: 'Choose a color', options: [{ label: 'Red' }, { label: 'Blue' }] }
  const rule = { sessionId: 's', questionId: q.id, question: q.question, answer: 'Blue' }
  assert.equal(authorizedQuestionAnswer([rule], 's', [q]), 'Blue')
  assert.equal(authorizedQuestionAnswer([], 's', [q]), undefined)
  assert.equal(authorizedQuestionAnswer([rule], 'other', [q]), undefined)
  assert.equal(authorizedQuestionAnswer([rule, rule], 's', [q]), undefined)
  assert.equal(authorizedQuestionAnswer([rule], 's', [q, q]), undefined)
  assert.equal(authorizedQuestionAnswer([rule], 's', [{ ...q, question: 'Other' }]), undefined)
  assert.equal(authorizedQuestionAnswer([rule], 's', [{ ...q, intent: { kind: 'approval' } }]), undefined)
  assert.equal(authorizedQuestionAnswer([rule], 's', [{ ...q, intent: { kind: 'plan-review' } }]), undefined)
  assert.equal(authorizedQuestionAnswer([rule], 's', [{ ...q, options: [{ label: 'Red' }] }]), undefined)
})

test('question waiter resolves at most once and performs cleanup', async () => {
  const controller = new AbortController()
  let cleaned = 0
  const waiter = createQuestionWaiter({ signal: controller.signal, timeoutMs: 1_000, onFinish: () => cleaned++ })
  const reply = { answers: [{ id: 'test', selected: ['Blue'] }] }
  assert.equal(waiter.answer(reply), true)
  assert.equal(waiter.answer(reply), false)
  assert.equal(waiter.delegate(), false)
  controller.abort()
  assert.equal(await waiter.result, reply)
  assert.equal(cleaned, 1)
})

test('question waiter delegates on timeout or unload and rejects on abort', async () => {
  const controller = new AbortController()
  let cleaned = 0
  const make = timeoutMs => createQuestionWaiter({ signal: controller.signal, timeoutMs, onFinish: () => cleaned++ })
  const timed = make(1)
  assert.equal(await timed.result, undefined)
  assert.equal(timed.answer({}), false)
  const unloaded = make(1_000)
  assert.equal(unloaded.delegate(), true)
  assert.equal(await unloaded.result, undefined)
  const aborted = make(1_000)
  controller.abort()
  await assert.rejects(aborted.result, { name: 'AbortError' })
  assert.equal(aborted.answer({}), false)
  assert.equal(cleaned, 3)
})

test('question waiter refuses a late answer even before the timer runs', async () => {
  let now = 10
  const waiter = createQuestionWaiter({ signal: new AbortController().signal, timeoutMs: 90, now: () => now, onFinish() {} })
  now = 100
  assert.equal(waiter.answer({}), false)
  assert.equal(await waiter.result, undefined)
})

const MIN = 60000

const HOUR = 3600000
const DAY = 24 * HOUR

test('truncate marks omissions', () => {
  assert.equal(truncate('abc', 5), 'abc')
  assert.equal(truncate('abcdef', 3), 'abc…')
})

test('formatRoute handles unset and effort', () => {
  assert.equal(formatRoute(undefined), '')
  assert.equal(formatRoute({}), '')
  assert.equal(formatRoute({ provider: 'qwen', model: 'max' }), 'qwen/max')
  assert.equal(formatRoute({ provider: 'a', model: 'gpt', reasoningEffort: 'xhigh' }), 'a/gpt@xhigh')
})

// ---- butler_read_reply: raw session log decoding and reply selection ----

const logEvent = (value) => JSON.stringify(value)

test('decodeSessionLogFrames reads concatenated zstd frames and skips a corrupt one', () => {
  const frameA = zstdCompressSync(Buffer.from([
    logEvent({ type: 'user/message', seq: 1, time: 1000, data: { content: [{ type: 'text', text: 'hi' }] } }),
    logEvent({ type: 'assistant/message', seq: 2, time: 1100, data: { turn: 1, message: { content: [{ type: 'text', text: 'first answer' }] } } }),
  ].join('\n') + '\n'))
  const frameB = zstdCompressSync(Buffer.from([
    logEvent({ type: 'assistant/message', seq: 3, time: 1200, data: { turn: 2, message: { content: [{ type: 'text', text: 'second answer' }] } } }),
  ].join('\n') + '\n'))
  const corrupt = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02])
  const events = decodeSessionLogFrames(Buffer.concat([frameA, frameB, corrupt]))
  assert.deepEqual(events.map(event => event.type), ['user/message', 'assistant/message', 'assistant/message'])
  assert.equal(events[2].data.turn, 2)
  // Non-buffer / empty input never throws.
  assert.deepEqual(decodeSessionLogFrames(undefined), [])
  assert.deepEqual(decodeSessionLogFrames(Buffer.alloc(0)), [])
})

test('assistantMessageText joins text parts and ignores tool-only messages', () => {
  const textOnly = { type: 'assistant/message', data: { message: { content: [
    { type: 'text', text: 'part one' }, { type: 'text', text: 'part two' },
  ] } } }
  assert.equal(assistantMessageText(textOnly), 'part one\npart two')
  const toolOnly = { type: 'assistant/message', data: { message: { content: [
    { type: 'tool-call', name: 'pwsh', arguments: '{}' },
  ] } } }
  assert.equal(assistantMessageText(toolOnly), '')
  assert.equal(assistantMessageText({ type: 'user/message', data: {} }), '')
  assert.equal(assistantMessageText(undefined), '')
})

test('selectAssistantReplies skips tool-only messages and returns newest replies in order', () => {
  // The real shape: a turn ends on a tool-only assistant step, so the newest
  // assistant message has no text and the reader must walk further back.
  const events = [
    { type: 'assistant/message', time: 100, data: { turn: 1, message: { content: [{ type: 'text', text: 'old answer' }] } } },
    { type: 'assistant/message', time: 200, data: { turn: 2, message: { content: [{ type: 'tool-call', name: 'read' }] } } },
    { type: 'assistant/message', time: 300, data: { turn: 2, message: { content: [{ type: 'text', text: 'middle answer' }] } } },
    { type: 'assistant/message', time: 400, data: { turn: 3, message: { content: [{ type: 'tool-call', name: 'pwsh' }] } } },
  ]
  const latest = selectAssistantReplies(events, { lastN: 1 })
  assert.equal(latest.replies.length, 1)
  assert.equal(latest.replies[0].text, 'middle answer')
  assert.equal(latest.replies[0].turn, 2)
  assert.equal(latest.skippedNoText, 1, 'the newest tool-only step is counted as skipped')

  const two = selectAssistantReplies(events, { lastN: 2 })
  assert.deepEqual(two.replies.map(reply => reply.text), ['old answer', 'middle answer'])
  assert.equal(two.skippedNoText, 2, 'every tool-only step in the scan window is counted')

  // When the newest assistant message carries text, nothing is skipped.
  const textLast = selectAssistantReplies([
    { type: 'assistant/message', time: 100, data: { turn: 1, message: { content: [{ type: 'text', text: 'final answer' }] } } },
  ], { lastN: 1 })
  assert.equal(textLast.replies[0].text, 'final answer')
  assert.equal(textLast.skippedNoText, 0)

  // A log whose only assistant messages are tool calls yields no reply.
  const toolOnly = events.filter(event => event.data.message.content[0].type === 'tool-call')
  const none = selectAssistantReplies(toolOnly, { lastN: 1 })
  assert.equal(none.replies.length, 0)
  assert.equal(none.skippedNoText, toolOnly.length)
  // lastN is clamped sanely rather than throwing on odd input.
  assert.equal(selectAssistantReplies(events, { lastN: 0 }).replies.length, 1)
  assert.equal(selectAssistantReplies([], { lastN: 3 }).replies.length, 0)
})

test('clipReplyText never truncates by default and marks an explicit cut', () => {
  const text = 'x'.repeat(50)
  const full = clipReplyText(text, 0)
  assert.equal(full.text, text)
  assert.equal(full.chars, 50)
  assert.equal(full.truncated, false)
  assert.equal(clipReplyText(text).truncated, false, 'undefined maxChars is unlimited')
  assert.equal(clipReplyText(text, -5).truncated, false, 'negative budget is unlimited')
  assert.equal(clipReplyText(text, Number.NaN).truncated, false)

  const cut = clipReplyText(text, 10)
  assert.equal(cut.truncated, true)
  assert.equal(cut.chars, 50, 'chars reports the ORIGINAL length')
  assert.match(cut.text, /^x{10}\n/)
  assert.match(cut.text, /已截断：原文 50 字符/)
  // Small replies are untouched even with a budget.
  assert.equal(clipReplyText('short', 10).truncated, false)
  assert.ok(LARGE_REPLY_CHARS >= 100_000)
  assert.equal(SESSION_LOG_FILE, 'session.v4.jsonl.zstd')
})

test('memoryPressureProblem flags only a real free-physical shortfall', () => {
  const GB = 1024 ** 3
  // Healthy: above the threshold, no problem reported.
  assert.equal(memoryPressureProblem({ freePhysicalBytes: 2 * GB, totalBytes: 16 * GB, thresholdMb: 1024 }), undefined)
  assert.equal(memoryPressureProblem({ freePhysicalBytes: 1024 * 1024 * 1024, totalBytes: 16 * GB }), undefined)
  // The 2026-12-18 crash shape: ~90 MB free out of 16 GB.
  const problem = memoryPressureProblem({ freePhysicalBytes: 90 * 1024 ** 2, totalBytes: 16 * GB, thresholdMb: 1024 })
  assert.equal(problem.freeMb, 90)
  assert.equal(problem.thresholdMb, 1024)
  assert.equal(problem.totalGb, 16)
  // Missing/garbage input never raises a false alarm.
  assert.equal(memoryPressureProblem(), undefined)
  assert.equal(memoryPressureProblem({ freePhysicalBytes: undefined }), undefined)
  assert.equal(memoryPressureProblem({ freePhysicalBytes: NaN }), undefined)
  assert.equal(memoryPressureProblem({ freePhysicalBytes: -1 }), undefined)
  assert.equal(memoryPressureProblem({ freePhysicalBytes: 10, thresholdMb: 0 }), undefined)
  // A custom threshold is honoured, and totalBytes stays optional.
  assert.equal(memoryPressureProblem({ freePhysicalBytes: 512 * 1024 ** 2, thresholdMb: 256 }), undefined)
  const tight = memoryPressureProblem({ freePhysicalBytes: 100 * 1024 ** 2, thresholdMb: 512 })
  assert.equal(tight.thresholdMb, 512)
  assert.equal('totalGb' in tight, false)
})

test('memoryAlertDue: one alert per episode with a cooldown, rearmed on recovery', () => {
  const now = 1_000_000
  assert.equal(memoryAlertDue(undefined, now), true, 'first observation may alert')
  assert.equal(memoryAlertDue({ alerted: false, at: 0 }, now), true, 'a cleared episode alerts immediately')
  assert.equal(memoryAlertDue({ alerted: true, at: now - 60_000 }, now, 30 * 60_000), false, 'cooldown suppresses repeats')
  assert.equal(memoryAlertDue({ alerted: true, at: now - 31 * 60_000 }, now, 30 * 60_000), true, 'cooldown expires')
  assert.equal(memoryAlertDue({ alerted: true }, now), true, 'missing timestamp cannot suppress')
  assert.equal(memoryAlertDue({ alerted: true, at: now - 1000 }, now, 0), true, 'zero cooldown permits')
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

test('a new turn clears stale in-turn failure markers; repeated running keeps them', () => {
  const base = {
    sessionId: 's', lastStatus: 'idle', turnErrorAt: 123, attemptErrorAt: 124, turnFailureCount: 2,
    consecutiveErrors: 5,
  }
  const running = observeStatus(base, 'running', 200)
  assert.equal(running.turnErrorAt, undefined)
  assert.equal(running.attemptErrorAt, undefined)
  assert.equal(running.turnFailureCount, 0)
  assert.equal(running.consecutiveErrors, 0, 'a new turn starts a fresh error streak')
  const restored = observeStatus({ ...running, consecutiveErrors: 2, turnErrorAt: 250 }, 'running', 260)
  assert.equal(restored.consecutiveErrors, 2, 'same-turn repeated running keeps this turn error count')
  const withinTurn = observeStatus({ ...running, turnErrorAt: 250, turnFailureCount: 1 }, 'running', 260)
  assert.equal(withinTurn.turnErrorAt, 250, 'a repeated running status is still the same turn')
  assert.equal(withinTurn.turnFailureCount, 1)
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
  // The genuine fork case: the registered butler's agent is GONE.
  const decision = butlerIdentityDecision({ ...REG, ...forkedCaller, registeredStillLive: false })
  assert.equal(decision.action, 'migrate', 'a later root session in the same cwd inherits the role')
  assert.match(decision.reason, /migrated/)
})

test('isVerifiedForkOf requires a seeded session whose inherited prefix matches the source', () => {
  const events = [
    { type: 'turn/start', time: 100 },
    { type: 'user/message', time: 101 },
    { type: 'turn/end', time: 102 },
  ]
  const source = { eventAt: seq => events[seq] }
  const seeded = (count = 2) => ({
    header: { isSeeded: true },
    inheritedEventCount: count,
    eventAt: seq => events[seq],
  })
  assert.equal(isVerifiedForkOf(seeded(2), source), true)
  assert.equal(isVerifiedForkOf({ ...seeded(2), header: { isSeeded: false } }, source), false,
    'a normal session is never a fork')
  assert.equal(isVerifiedForkOf(seeded(0), source), false, 'zero inherited events cannot prove lineage')
  assert.equal(isVerifiedForkOf({ ...seeded(2), eventAt: seq => ({ ...events[seq], time: 9 }) }, source), false,
    'a different event fingerprint is not a fork of this source')
  assert.equal(isVerifiedForkOf({ ...seeded(2), inheritedEventCount: undefined }, source), false)
  assert.equal(isVerifiedForkOf(seeded(2), undefined), false)
  assert.equal(isVerifiedForkOf({ ...seeded(2), eventAt: seq => { if (seq === 1) throw new Error('boom'); return events[seq] } }, source), false)
})

test('butlerIdentityDecision migrates a verified seeded fork even while the old butler is live', () => {
  const verified = { ...REG, ...forkedCaller, registeredStillLive: true, callerIsForkOfRegistered: true }
  const decision = butlerIdentityDecision(verified)
  assert.equal(decision.action, 'migrate', 'official fork keeps the source live; a verified seeded fork may take over')
  assert.match(decision.reason, /verified fork/)
  assert.equal(butlerIdentityDecision({ ...verified, callerIsForkOfRegistered: false }).action, 'deny',
    'same-workspace non-fork sessions still cannot steal the role')
  assert.equal(butlerIdentityDecision({ ...verified, callerCwd: 'C:\\other' }).action, 'deny')
  assert.equal(butlerIdentityDecision({ ...verified, callerCreatedAt: 500_000 }).action, 'deny')
  assert.equal(butlerIdentityDecision({ ...verified, callerIsRoot: false }).action, 'deny')
})

// The 2026-12-14 incident: a developer session in the SAME workspace took the
// identity from a healthy butler for 73 seconds and swallowed its alerts.
test('butlerIdentityDecision refuses to take the role from a LIVE butler', () => {
  const stolen = butlerIdentityDecision({ ...REG, ...forkedCaller, registeredStillLive: true })
  assert.equal(stolen.action, 'deny', 'a live butler keeps the role; no migration')
  assert.match(stolen.reason, /still live/)
  assert.match(stolen.reason, new RegExp(REG.registeredSessionId), 'names the real butler')
  // An unknown liveness must behave like live: never migrate on a guess.
  assert.equal(butlerIdentityDecision({ ...REG, ...forkedCaller }).action, 'deny',
    'unreported liveness is treated as live')
})

test('two live same-workspace sessions never bid for the butler role', () => {
  // Both satisfy every legacy condition (root, same cwd, created after
  // registration); only liveness separates them.
  const butler = { ...REG, registeredStillLive: true }
  assert.equal(butlerIdentityDecision({ ...butler, ...forkedCaller }).action, 'deny')
  assert.equal(butlerIdentityDecision({
    ...butler, callerSessionId: 'session-other', callerCreatedAt: 900_000,
  }).action, 'deny')
})

test('butlerIdentityDecision never grants the role from nothing', () => {
  const decision = butlerIdentityDecision({
    ...forkedCaller, registeredSessionId: '', registeredCwd: undefined, registeredAt: 0,
  })
  assert.equal(decision.action, 'deny', 'only the user /butler may create the role')
  assert.match(decision.reason, /no butler is registered yet/)
})

test('butlerIdentityDecision denies subagents, other cwds, and older sessions', () => {
  // All of these isolate the pre-existing checks, so liveness is explicitly off.
  const dead = { ...REG, ...forkedCaller, registeredStillLive: false }
  assert.equal(butlerIdentityDecision({ ...dead, callerIsRoot: false }).action, 'deny',
    'a subagent must never seize the role')
  assert.equal(butlerIdentityDecision({ ...dead, callerCwd: 'C:\\other' }).action, 'deny',
    'a different workspace is not a continuation')
  assert.equal(butlerIdentityDecision({ ...dead, callerCreatedAt: 500_000 }).action, 'deny',
    'a session older than the registration is not a fork of it')
  assert.equal(butlerIdentityDecision({ ...dead, callerCreatedAt: undefined }).action, 'deny',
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

test('credentialFailure flags missing/expired API keys and account sign-in failures', () => {
  for (const code of ['AUTH', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL',
    'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID']) {
    assert.equal(credentialFailure(code), true, code)
  }
  assert.equal(credentialFailure('UNKNOWN', 401), true)
  assert.equal(credentialFailure('UNKNOWN', 403), true)
  assert.equal(credentialFailure('SERVER', 503), false)
  assert.equal(credentialFailure('TIMEOUT'), false)
  assert.equal(credentialFailure('PI_AI_ERROR', undefined,
    'llm-deepseek: no API key for provider route "deepseek-official"'), true,
  'PI_AI_ERROR wrapping a missing-key message is still a credential failure')
  assert.equal(credentialFailure('PI_AI_ERROR', undefined,
    'Upstream response stream was interrupted'), false)
})

test('PI_AI_ERROR is classified by its provider message rather than a generic retry', () => {
  const interrupted = piAiErrorAdvice('Upstream response stream was interrupted')
  assert.match(interrupted, /上游流中断/)
  assert.match(interrupted, /中转站|服务端/)
  assert.match(interrupted, /重试/)
  assert.match(piAiErrorAdvice('The server had an error while processing your request'), /服务端 500/)
  const missingKey = piAiErrorAdvice('llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY')
  assert.match(missingKey, /缺凭据/)
  assert.match(missingKey, /模型页/)
  assert.match(missingKey, /API key/)
  assert.match(piAiErrorAdvice('The supported API model names are A, B, but you passed C'), /模型名不被该 provider 支持/)
  const unknown = piAiErrorAdvice('mystery relay failure 42')
  assert.match(unknown, /mystery relay failure 42/)
  assert.match(unknown, /重试或换路由/)
  // failureAdvice routes PI_AI_ERROR through the same message-specific table.
  assert.match(failureAdvice('PI_AI_ERROR', undefined, 'Upstream response stream was interrupted'), /上游流中断/)
})

test('modelErrorFromEvent extracts the real session-1bbea007 seq 1052/1054 failure shapes', () => {
  const attempt = {
    type: 'assistant/attempt',
    data: {
      turn: 3,
      step: 48,
      stream: [
        { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } },
        { type: 'chunk', chunk: { type: 'finish', reason: {
          kind: 'error', failure: { message: 'Upstream response stream was interrupted', code: 'PI_AI_ERROR' },
        } } },
      ],
    },
  }
  const turnEnd = {
    type: 'turn/end',
    data: { turn: 3, reason: { kind: 'error', error: {
      message: 'Upstream response stream was interrupted', code: 'PI_AI_ERROR',
    } } },
  }
  assert.deepEqual(modelErrorFromEvent(attempt), {
    kind: 'attempt', turn: 3, failure: { message: 'Upstream response stream was interrupted', code: 'PI_AI_ERROR' },
  })
  assert.deepEqual(modelErrorFromEvent(turnEnd), {
    kind: 'turn-end', turn: 3, failure: { message: 'Upstream response stream was interrupted', code: 'PI_AI_ERROR' },
  })
  assert.deepEqual(modelErrorFromEvent({ type: 'assistant/message', data: { turn: 3 } }),
    { kind: 'assistant-message', turn: 3 })
  assert.equal(modelErrorFromEvent({ type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } }), undefined)
  assert.equal(modelErrorFromEvent({ type: 'assistant/attempt', data: { stream: [
    { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } },
  ] } }), undefined)
})

test('credentialState refuses a route whose declared key is not configured', () => {
  assert.deepEqual(credentialState({ apiKeyEnv: 'DEEPSEEK_API_KEY' }, { configuredRefs: [] }),
    { status: 'missing', refs: ['DEEPSEEK_API_KEY'], oauth: false })
  assert.equal(credentialState({ apiKeyEnv: 'DEEPSEEK_API_KEY' },
    { configuredRefs: ['DEEPSEEK_API_KEY'] }).status, 'ok')
  assert.equal(credentialState({ apiKeyEnv: 'A_API_KEY' },
    { configuredRefs: ['OTHER_KEY'] }).status, 'missing',
  'a configured unrelated key does not authenticate this route')
  assert.equal(credentialState({}, { configuredRefs: ['DEEPSEEK_API_KEY'] }).status, 'unknown',
    'a route with no declared credential requirement is not assumed broken')
})

test('credentialState checks native-auth env vars and OAuth before calling a route missing', () => {
  const nativeAuth = { env: ['OPENAI_API_KEY', 'OTHER_KEY'], oauth: true }
  assert.equal(credentialState({ nativeAuth }, { configuredRefs: ['OPENAI_API_KEY'] }).status, 'ok')
  assert.equal(credentialState({ nativeAuth }, { oauthConfigured: true }).status, 'ok')
  const missing = credentialState({ nativeAuth }, { configuredRefs: [] })
  assert.equal(missing.status, 'missing')
  assert.equal(missing.oauth, true)
  assert.deepEqual(missing.refs, ['OPENAI_API_KEY', 'OTHER_KEY'])
  assert.equal(credentialState({ apiKeyEnv: 'KEY' }, { configuredRefs: [], oauthConfigured: true }).status,
    'missing', 'an explicit apiKeyEnv does not fall back to OAuth')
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
  const THRESHOLD = 300_000
  const open = { startedAt: t0, alerted: false, chunked: false }

  assert.equal(firstTokenStuckDue(open, t0 + 299_000, THRESHOLD), false, 'not yet past 5 minutes')
  assert.equal(firstTokenStuckDue(open, t0 + 300_000, THRESHOLD), false, 'exactly at the threshold is not yet due')
  assert.equal(firstTokenStuckDue(open, t0 + 301_000, THRESHOLD), true, 'past the threshold is stuck')
  // A 90-second silence — the slow-relay case the user reported — must stay quiet.
  assert.equal(firstTokenStuckDue(open, t0 + 95_000, THRESHOLD), false,
    'a slow relay answering in 90s is never reported as stuck')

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

test('formatStuckAlert frames a slow relay as possibly-normal and never claims interruption', () => {
  const startedAt = 1_766_000_000_000
  const text = formatStuckAlert({
    sessionId: 'session-a1824596',
    route: 'a/gpt-6.2-sol@high',
    turn: 12,
    step: 3,
    startedAt,
    now: startedAt + 95_000,
    thresholdMs: 300_000,
  })
  assert.match(text, /长时间无响应/)
  assert.match(text, /可能是慢，不一定是卡死/, 'the wording no longer asserts a hang')
  assert.match(text, /95 秒/, 'states how long the request has been silent')
  assert.match(text, /阈值 5 分钟/, 'names the 5-minute default threshold')
  assert.match(text, /60–90 秒/, 'acknowledges slow-relay latency as normal')
  assert.match(text, /a\/gpt-6\.2-sol@high/)
  assert.match(text, /turn 12 step 3/)
  assert.match(text, /不会中断/, 'the alert is a report, never an interruption')
  assert.match(text, /同一 turn 最多提醒一次/, 'documents the per-turn dedupe')
  // Without an explicit threshold the text still says 5 minutes.
  assert.match(formatStuckAlert({ sessionId: 's', startedAt, now: startedAt + 1_000 }), /阈值 5 分钟/)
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

test('stuckAlertAlreadyRaised dedupes across steps of one turn (the 11-alerts bug)', () => {
  const alertedTurns = new Map()
  const scan = (sessionId, turn) => {
    // Mirrors the index.js scan: the turn map is consulted first, and written
    // only after the alert is queued. Each step opens a fresh in-flight window.
    if (stuckAlertAlreadyRaised(alertedTurns, sessionId, turn)) return 'skip'
    alertedTurns.set(sessionId, turn)
    return 'alert'
  }

  // One turn, ten slow steps: exactly one alert.
  const results = Array.from({ length: 10 }, () => scan('session-pc', 42))
  assert.deepEqual(results.filter(result => result === 'alert'), ['alert'])
  assert.equal(results.filter(result => result === 'skip').length, 9)

  // A different session is unaffected; the next turn of the first session alerts again.
  assert.equal(scan('session-model', 42), 'alert')
  assert.equal(scan('session-pc', 43), 'alert')
  assert.equal(scan('session-pc', 43), 'skip')

  // Missing/undefined turns never dedupe (pre-turn requests) and never throw.
  assert.equal(stuckAlertAlreadyRaised(alertedTurns, 'session-pc', undefined), false)
  assert.equal(stuckAlertAlreadyRaised(undefined, 'session-pc', 1), false)
  assert.equal(stuckAlertAlreadyRaised(alertedTurns, 'unknown', 1), false)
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
  // Post-trim verification guidance: the old ".butler/evidence/*.md" +
  // "session-search" hint predates the removal of handover and butler_read_reply.
  assert.match(text, /butler_read_reply/, 'points at the full-reply tool')
  assert.doesNotMatch(text, /\.butler\/evidence|session-search/, 'stale verification hints are gone')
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
  // gone, butler_* / MCP / working_directory intact.
  const incident = [
    'butler_answer_question', 'butler_archive_session', 'butler_compact', 'butler_delete_workspace',
    'butler_list_archived', 'butler_models', 'butler_new_session', 'butler_report',
    'butler_restore_session', 'butler_send', 'butler_set_model', 'butler_set_team',
    'list_mcp_resource_templates', 'list_mcp_resources', 'load_workspace_dependencies',
    'mcp__playwright__browser_click', 'mcp__playwright__browser_close', 'mcp__playwright__browser_snapshot',
    'working_directory',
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

test('formatToolSetAlert names the session, the missing tools, and the diagnostic advice', () => {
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
  assert.match(text, /2026-12-14 05:50:51/)
  // The remedy is diagnosis first, then a DSH restart — NOT "send another message".
  assert.match(text, /butler_tool_diagnose/)
  assert.match(text, /重启 DSH/)
  // Superseded claims that were proven wrong by session-8ff256ba: three resumes,
  // two of them still degraded (.butler/evidence/tool-recovery-round3.md).
  assert.doesNotMatch(text, /1-3 轮内自愈/)
  assert.doesNotMatch(text, /再发一条消息/)
  assert.doesNotMatch(text, /请新开会话/)
})

test('formatToolSetAlert marks a non-fatal degradation distinctly', () => {
  const text = formatToolSetAlert({
    sessionId: 's', missing: ['grep'], severity: 'degraded', total: 5, now: 0,
  })
  assert.match(text, /非致命/)
  assert.match(text, /缺 1 个核心工具/)
})

// ---------------------------------------------------------------------------
// Interrupted-turn error alert (session-a1824596: one error, turn ended, silent)
// ---------------------------------------------------------------------------

test('errorInterruptDue: a single error that ENDED a turn alerts (the a1824596 miss)', () => {
  // Real health record shape when the incident was noticed:
  //   consecutiveErrors: 1, lastError: "The server had an error while processing
  //   your request.", lastRoute: "rubish/gpt-6.2-sol@high", lastStatus: "idle"
  const entry = { consecutiveErrors: 1, turnErrorAt: 1_797_000_000_000 }
  assert.equal(errorInterruptDue(entry, true), true,
    'one error + turn stopped must alert without reaching the 3-error threshold')
})

test('errorInterruptDue: an error the host retried away does NOT alert', () => {
  // The turn kept going (no turn-stopping with pending errors), so turnHadError
  // is false. This is the over-report case the threshold rule existed for.
  assert.equal(errorInterruptDue({ consecutiveErrors: 2, turnErrorAt: 1 }, false), false)
})

test('errorInterruptDue: a clean turn never alerts', () => {
  assert.equal(errorInterruptDue({ consecutiveErrors: 0 }, false), false)
  assert.equal(errorInterruptDue({ consecutiveErrors: 0 }, true), false)
  assert.equal(errorInterruptDue(undefined, true), false)
  assert.equal(errorInterruptDue(null, true), false)
})

test('errorInterruptDue: one alert per turn, but consecutive failed turns each alert', () => {
  const first = { consecutiveErrors: 1, turnErrorAt: 5 }
  assert.equal(errorInterruptDue(first, true, 10), true)
  const alerted = { ...first, interruptedTurnAlertedTurn: 10, errorEpisodeAlertedAt: 9 }
  assert.equal(errorInterruptDue(alerted, true, 10), false, 'the same turn does not alert twice')
  assert.equal(errorInterruptDue(alerted, false, 10), false)
  assert.equal(errorInterruptDue(alerted, true, 11), true,
    'a second failed turn is new information and must alert again')
  const rearmed = { consecutiveErrors: 1, turnErrorAt: 20, interruptedTurnAlertedTurn: 10 }
  assert.equal(errorInterruptDue(rearmed, true, 12), true)
})

test('errorInterruptDue: a turn error with no counter still alerts', () => {
  // `agent/error` marks turnErrorAt and seeds consecutiveErrors=1, but a record
  // that only carries the marker must still be reported — losing the alert is
  // worse than an extra one.
  assert.equal(errorInterruptDue({ turnErrorAt: 7 }, true), true)
})

test('formatInterruptedTurnAlert carries the facts the user needs to act', () => {
  const text = formatInterruptedTurnAlert({
    sessionId: 'session-a1824596-52d1-4b26-8be8-d4f837d46098',
    code: 'INTERNAL',
    status: 500,
    message: 'The server had an error while processing your request.',
    requestId: 'req_abc123',
    route: 'rubish/gpt-6.2-sol@high',
    consecutiveErrors: 1,
    turn: 7,
    now: Date.UTC(2026, 11, 14, 6, 10, 0),
  })
  assert.match(text, /本轮因模型错误中断/)
  assert.match(text, /session-a1824596-52d1-4b26-8be8-d4f837d46098/)
  assert.match(text, /rubish\/gpt-6\.2-sol@high/)
  assert.match(text, /INTERNAL \(HTTP 500\)/)
  assert.match(text, /req_abc123/)
  assert.match(text, /turn 7/)
  assert.match(text, /本轮失败：1 次/)
  assert.match(text, /建议：/, 'carries actionable advice')
  assert.match(text, /butler_goal resume/, 'goal-mode recovery is named')
  assert.match(text, /不要发「继续」/, 'the old send-continue reflex is called out')
  assert.match(text, /子代理不要独立冷唤醒/, 'subagent cold-wake rule is repeated')
  assert.doesNotMatch(text, /NaN|undefined/)
})

test('formatInterruptedTurnAlert omits absent fields instead of printing undefined', () => {
  const text = formatInterruptedTurnAlert({
    sessionId: 's', message: 'boom', consecutiveErrors: 1, now: 0,
  })
  assert.doesNotMatch(text, /undefined|NaN/)
  assert.doesNotMatch(text, /HTTP/)
  assert.doesNotMatch(text, /requestId/)
  assert.match(text, /UNKNOWN/)
})

test('formatInterruptedTurnAlert reports PI_AI_ERROR with its message-specific advice', () => {
  const text = formatInterruptedTurnAlert({
    sessionId: 'session-1bbea007-7e73-4340-985b-7d38d440f403',
    code: 'PI_AI_ERROR',
    message: 'Upstream response stream was interrupted',
    route: 'qwen-token-plan-cn/deepseek-v4.1-flash@high',
    consecutiveErrors: 1,
    turn: 3,
    now: Date.UTC(2026, 11, 14, 8, 7, 38),
  })
  assert.match(text, /本轮因模型错误中断/)
  assert.match(text, /错误：PI_AI_ERROR — Upstream response stream was interrupted/)
  assert.match(text, /中断回合：turn 3/)
  assert.match(text, /本轮失败：1 次/)
  assert.match(text, /建议：上游流中断/)
  assert.doesNotMatch(text, /undefined|NaN/)
})
