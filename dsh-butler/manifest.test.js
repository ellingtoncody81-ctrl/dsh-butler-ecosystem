/**
 * Super Butler manifest tests — run with: node --test manifest.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.dirname(fileURLToPath(import.meta.url))
const read = rel => readFileSync(path.join(root, rel), 'utf8')

test('package.json declares the bundle patch and required exports', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name, '@local/dsh-butler')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  for (const key of ['.', './locale/*.json', './icon']) assert.ok(pkg.exports[key], `export ${key}`)
  assert.ok(pkg.peerDependencies['@deepseek-ai/dsh-tools'])
  assert.ok(pkg.peerDependencies['@deepseek-ai/dsh-storage-domain'])
})

test('every files entry exists on disk', () => {
  const pkg = JSON.parse(read('package.json'))
  for (const entry of pkg.files) {
    if (entry.includes('*')) {
      const base = path.join(root, path.dirname(entry))
      const ext = path.extname(entry)
      assert.ok(existsSync(base), `dir ${entry}`)
      assert.ok(readdirSync(base).some(file => file.endsWith(ext)), `glob ${entry}`)
    } else {
      assert.ok(existsSync(path.join(root, entry)), `file ${entry}`)
    }
  }
})

test('the profile-facing entry no longer exposes butler_register', () => {
  const index = read('index.js')
  assert.doesNotMatch(index, /name: 'butler_register'/,
    'registration moved to the user-only /butler command')
  for (const tool of ['butler_report', 'butler_send', 'butler_models', 'butler_set_model', 'butler_set_team',
    'butler_new_session', 'butler_archive_session', 'butler_restore_session', 'butler_list_archived',
    'butler_delete_workspace', 'butler_answer_question', 'butler_compact']) {
    assert.match(index, new RegExp(`name: '${tool}'`), `tool ${tool} present`)
  }
})

test('guard covers every butler tool and the registration path', () => {
  const index = read('index.js')
  const guardStart = index.indexOf('ctx.tools.guard')
  assert.ok(guardStart > 0, 'guard present')
  const guard = index.slice(guardStart, guardStart + 900)
  for (const tool of ['butler_send', 'butler_report', 'butler_models', 'butler_set_model', 'butler_set_team',
    'butler_new_session', 'butler_archive_session', 'butler_restore_session', 'butler_list_archived',
    'butler_delete_workspace', 'butler_answer_question', 'butler_compact']) {
    assert.match(guard, new RegExp(tool), `guard names ${tool}`)
  }
  assert.match(index, /name: 'butler',[\s\S]*?domain\.global\.set\(/, '/butler command registers directly')
})

test('logic.js stays dependency-free and the entry imports it', () => {
  const logic = read('logic.js')
  const imports = [...logic.matchAll(/from\s+'([^']+)'/g)].map(m => m[1])
  for (const spec of imports) assert.ok(spec.startsWith('node:'), `logic.js import ${spec}`)
  assert.match(read('index.js'), /from '\.\/logic\.js'/)
})

test('locales and icon are complete', () => {
  for (const locale of ['en', 'zh']) {
    const data = JSON.parse(read(`locale/${locale}.json`))
    assert.ok(data.meta.title.trim().length > 0)
    assert.ok(data.meta.description.trim().length > 20)
  }
  const svg = read('icon.svg')
  assert.match(svg, /viewBox="0 0 36 36"/)
  assert.doesNotMatch(svg, /<script|<text|<image|foreignObject/i)
})

test('delivery catch block requeues instead of parking in delivering', () => {
  const index = read('index.js')
  const catchIdx = index.indexOf('butler: delivery failed')
  assert.ok(catchIdx > 0, 'delivery catch present')
  // The catch block spans up to the next top-level closing of the pass loop;
  // search a window wide enough to include the requeue transform.
  const after = index.slice(catchIdx, catchIdx + 1500)
  assert.match(after, /status === 'delivering' \? \{ \.\.\.current, status: 'pending' \} : current/,
    'a failed steer must return the message to pending')
})

// Race fix: a fast target can finish its turn (emitting turn-stopping) before
// post-steer bookkeeping runs, so the watch must be armed BEFORE steer().
test('the completion watch is armed before steer, not after', () => {
  const index = read('index.js')
  const passStart = index.indexOf('const deliverPassOnce')
  assert.ok(passStart > 0, 'delivery pass present')
  const pass = index.slice(passStart, passStart + 4000)
  const watchIdx = pass.indexOf('await armWatch(message)')
  const steerIdx = pass.indexOf('target.steer(')
  assert.ok(watchIdx > 0, 'watch is armed in the pass')
  assert.ok(steerIdx > 0, 'steer runs in the pass')
  assert.ok(watchIdx < steerIdx, 'armWatch must precede target.steer to catch fast completions')
})

test('a failed delivery disarms ONLY its own watch, leaving others intact', () => {
  const index = read('index.js')
  const catchIdx = index.indexOf('butler: delivery failed')
  const after = index.slice(catchIdx, catchIdx + 900)
  assert.match(after, /await disarmWatch\(message\.id\)/,
    'only this message\'s watch is removed on failure — never a blanket delete')
  assert.doesNotMatch(after, /watched\.delete\(/, 'no legacy whole-target delete remains')
})

test('watches are persisted and keyed per message so briefs queue up', () => {
  const index = read('index.js')
  assert.match(index, /watches: domainTable\(watchRecordSchema\)/, 'watches table declared (survives restart)')
  assert.match(index, /await watches\.put\(message\.id,/, 'arm writes by messageId, so same-target briefs queue')
  assert.match(index, /watchKeysOf\(targetId\)/, 'turn end consumes EVERY queued watch for the target')
})

// Measured behaviour: the butler received the completion alert, did the work,
// and then answered an unrelated question without ever telling the user the
// dispatched task had finished. The notice must DEMAND a first-line report.
test('the dispatch notice orders a first-line report to the user', () => {
  const logic = read('logic.js')
  // The notice is now ONE merged alert per turn (see formatCompletionAlert).
  assert.match(logic, /DISPATCHED TASK\$\{count === 1 \? '' : 'S'\} FINISHED/, 'alert text is imperative')
  assert.match(logic, /report to the user now, as your first output/, 'the report must be the first output')
  assert.match(logic, /✅ <任务>: <结果>/, 'a concrete report format is given')
  assert.match(logic, /不要回答无关问题/, 'the measured failure is named')
  const index = read('index.js')
  // Merging must be scoped to one turn end, not one alert per queued watch.
  assert.match(index, /formatCompletionAlert\(\{/, 'turn end renders the merged alert')
  assert.doesNotMatch(index, /queueToButler\(targetId,\s*`DISPATCHED/, 'no per-watch alert remains')
  const role = index.slice(index.indexOf('PROACTIVE REPORTING'), index.indexOf('PROACTIVE REPORTING') + 1600)
  assert.match(role, /FIRST output to the user must be a short result report/,
    'the role text repeats the requirement, not just "should report"')
})

test('the guard migrates butler identity instead of comparing ids for equality', () => {
  const index = read('index.js')
  const guardStart = index.indexOf('ctx.tools.guard((exec)')
  assert.ok(guardStart > 0, 'guard present')
  const guard = index.slice(guardStart, guardStart + 3000)
  assert.match(guard, /butlerIdentityDecision\(/, 'guard delegates to the pure decision function')
  assert.doesNotMatch(guard, /exec\.agent\.session\.id !== registry\.butlerSessionId/,
    'the strict-equality check that broke forks is gone')
  assert.match(guard, /decision\.action === 'migrate'/, 'migration branch present')
  assert.match(guard, /migratedFrom/, 'migration records the previous butler id')
  assert.match(guard, /rootOf\(caller\) === caller/, 'only root sessions may inherit the role')
})

// Measured defect: creating a session with firstMessage popped a dialog the
// user had to answer by hand. A brand-new session must stay idle by default;
// delivery requires the explicit deliverFirstMessage flag.
test('butler_new_session does not auto-deliver firstMessage', () => {
  const index = read('index.js')
  const start = index.indexOf("name: 'butler_new_session'")
  const body = index.slice(start, start + 11000)
  assert.match(body, /deliverFirstMessage: \{/, 'an explicit opt-in flag exists')
  assert.match(body, /args\.deliverFirstMessage === true/,
    'delivery is gated on the explicit flag, not merely on firstMessage being present')
  assert.match(body, /It is NOT delivered automatically/, 'the parameter description warns about the prompt')
  assert.match(body, /undelivered: true/, 'the caller is told the text was not sent')
})

// User complaint: after a restart every session is cold, so a brief only
// queues until the user opens it by hand. Resuming loads a session WITHOUT
// starting a turn or a model call, so delivery can wake the target itself.
// The resumed session must then STAY live: an auto-release made it reappear and
// vanish from the sidebar, which the user reported as broken behaviour.
test('a cold target is resumed so a brief can be delivered without manual opening', () => {
  const index = read('index.js')
  const passStart = index.indexOf('const deliverPassOnce')
  assert.ok(passStart > 0, 'delivery pass present')
  const pass = index.slice(passStart, passStart + 3000)
  assert.match(pass, /ctx\.agents\.resume\(\{ resumeSessionId: message\.targetSessionId \}\)/,
    'the pass resumes a cold target')
  assert.doesNotMatch(pass, /releaseWarmLater\(/,
    'the resumed session is NOT released after a timer: it stays live in the sidebar')
  assert.doesNotMatch(index, /const WARM_HOLD_MS/,
    'no fixed hold window exists: the session is not auto-released')
  assert.match(pass, /warmed\.set\(message\.targetSessionId, handle\)/,
    'the handle is retained so the session stays loaded')
  assert.match(index, /void handle\.dispose\(\)\.catch/,
    'the retained handles are still released when the plugin unloads')
})

test('the role forbids verifying results through the turn outline preview', () => {
  const index = read('index.js')
  assert.match(index, /never treat a turn outline \/ response preview as a complete answer/,
    'role text must warn against turnOutline verification')
  assert.match(index, /\.butler\/evidence\//, 'role text points at the evidence directory')
})

// Reported defect: a created session that is never attached to a workspace is
// invisible in the sidebar (no project group owns it) and the user cannot open
// it. Creation alone is not enough; it must be attached via the official API.
test('butler_new_session attaches the session to its workspace', () => {
  const index = read('index.js')
  // Anchor on THIS tool, not the first execute() in the file.
  const toolStart = index.indexOf("name: 'butler_new_session'")
  assert.ok(toolStart > 0, 'new_session tool present')
  const body = index.slice(toolStart, toolStart + 6000)
  assert.match(body, /workspaceRegistry/, 'uses the official workspace registry')
  assert.match(body, /attachSession\(created\.sessionId\)/, 'attaches the created session so it appears in the sidebar')
  assert.ok(body.indexOf('await controller.create(') < body.indexOf('attachSession('),
    'the session is created before it is attached')
  assert.doesNotMatch(body, /writeFileSync|writeFile\(|fs\.write/i,
    'never writes the registry file by hand — the comment mentions workspace.json, code must not write it')
})

test('archive refuses an active session rather than stopping it', () => {
  const index = read('index.js')
  const start = index.indexOf("name: 'butler_archive_session'")
  assert.ok(start > 0, 'archive tool present')
  const body = index.slice(start, start + 4000)
  assert.match(body, /registry\.archiveSession\(sessionId\)/, 'uses the official archive API')
  assert.match(body, /refusing to archive/, 'active sessions are refused with a reason')
  assert.doesNotMatch(body, /stopActivity: true/,
    'must NOT pass stopActivity: an active session is refused, never silently interrupted')
})

test('restore and list use the official registry', () => {
  const index = read('index.js')
  assert.match(index, /registry\.unarchiveSession\(sessionId\)/, 'restore uses unarchiveSession')
  assert.match(index, /registry\.archivedSessionIds/, 'list reads the durable archive set')
  assert.doesNotMatch(index, /archivedSessionIds\.push|archivedSessionIds\s*=\s*\[/, 'never mutates the archive set directly')
})
// Measured stall: a dispatched session asked a question through the official
// ask_user_question card and the whole automation waited for a human click.
// The butler answers it through the userQuestions service, never by inventing
// a reply, and lists first so it is never guessing at ids.
test('butler_answer_question uses the official userQuestions service', () => {
  const index = read('index.js')
  const start = index.indexOf("name: 'butler_answer_question'")
  assert.ok(start > 0, 'answer tool present')
  const body = index.slice(start, start + 11000)
  assert.match(body, /ctx\.get\('userQuestions'\)/, 'uses the official service')
  assert.match(body, /state\.questions !== undefined \? state\.questions : state/, 'unwraps the nested questions state')
  assert.match(body, /item\.state !== 'continued'/, 'only continued projection entries are answerable')
  assert.match(body, /data\?\.name === 'ask_user_question'/, 'scans the log for cards still waiting on a human')
  assert.match(body, /awaiting-human/, 'unmatched calls are treated as pending')
  assert.match(body, /first to LIST the pending/, 'the description tells the caller to list before answering')
  assert.match(body, /must name EVERY question of that call exactly once/)
  assert.match(body, /separate them with/, "multi-question answers are delimited")
})

// Remote compaction must go through the official seam the human /compact command
// uses (ctx.compaction.compactNow), never a hand-rolled log rewrite, and must be
// measured so the user is told what actually changed.
test('butler_compact uses the official compaction service and reports token deltas', () => {
  const index = read('index.js')
  const start = index.indexOf("name: 'butler_compact'")
  assert.ok(start > 0, 'compact tool present')
  const body = index.slice(start, start + 9000)
  assert.match(body, /ctx\.get\('compaction'\)/, 'resolves the official ctx.compaction service')
  assert.match(body, /compaction\.compactNow\(agent, exec\.signal\)/, 'calls the official manual compaction entry')
  assert.doesNotMatch(body, /session\.events\.(push|splice)|surfaceOp: 'replace'/, 'never rewrites the log by hand')
  assert.match(body, /compactRefusal\(/, 'refusals come from the pure decision function')
  assert.match(body, /tokenMeter/, 'prices the context with the official token meter')
  assert.match(body, /compactTokenDelta\(/, 'before/after comparison is computed')
  assert.match(body, /beforeTokens/)
  assert.match(body, /afterTokens/)
  assert.match(body, /savedTokens/)
  assert.match(body, /shadowedItems/)
  assert.match(body, /result === null \|\| result === undefined/, 'a null result is a no-op, not a failure')
  assert.match(body, /requires an idle agent|active compaction/, 'a busy agent is refused with a clear reason')
})

// The compaction refusal policy is plain logic; the guard sections below only
// prove the wiring.
test('compactRefusal guards running agents, self-compaction and missing routes', async () => {
  const { compactRefusal, compactTokenDelta } = await import('./logic.js')
  assert.equal(compactRefusal({ sessionId: 's1', ownSessionId: 'b', status: 'idle', hasRoute: true }), undefined)
  assert.match(
    compactRefusal({ sessionId: 's1', ownSessionId: 'b', status: 'running', hasRoute: true }),
    /RUNNING/,
  )
  assert.match(
    compactRefusal({ sessionId: 'b', ownSessionId: 'b', status: 'idle', hasRoute: true }),
    /issuing this call/,
  )
  assert.match(
    compactRefusal({ sessionId: 's1', ownSessionId: 'b', status: 'idle', hasRoute: false }),
    /no routed model/,
  )
  assert.match(
    compactRefusal({ sessionId: 's1', ownSessionId: 'b', status: 'idle', hasRoute: true, hasCompactionService: false }),
    /compaction service is unavailable/,
  )
  assert.match(compactRefusal({ sessionId: '', status: 'idle', hasRoute: true }), /non-empty string/)

  const good = compactTokenDelta({ beforeTokens: 120000, afterTokens: 40000, shadowedTokens: 90000 })
  assert.equal(good.savedTokens, 80000)
  assert.equal(good.reduced, true)
  assert.equal(good.shadowedTokens, 90000)
  assert.ok(good.ratio > 0.6 && good.ratio < 0.7, `ratio ${good.ratio}`)

  const grew = compactTokenDelta({ beforeTokens: 100, afterTokens: 150, shadowedTokens: 10 })
  assert.equal(grew.reduced, false, 'a non-reduction is reported honestly')
  assert.equal(grew.savedTokens, -50)

  assert.equal(compactTokenDelta({ beforeTokens: NaN, afterTokens: undefined, shadowedTokens: null }).savedTokens, 0)
})

// The monitor is wired to host events by NAME. A typo here fails silently at
// runtime (the listener simply never fires), so assert the exact names the
// host declares in dsh-agent/src/runtime-types.ts plus the frame fields used.
test('the model-health monitor listens to real host events with the fields it reads', () => {
  const src = read('index.js')

  for (const event of ['agent/request-error', 'agent/assistant-stream', 'agent/turn-stopping', 'agent/pre-step']) {
    assert.ok(src.includes(`ctx.on('${event}'`), `monitor must subscribe to ${event}`)
  }
  // request-error carries the structured failure facts.
  for (const field of ['code', 'status', 'message', 'requestId']) {
    assert.ok(src.includes(`payload.failure.${field}`), `failure alert must read failure.${field}`)
  }
  // Stream frames: start opens the window, chunk proves liveness, end closes it.
  assert.match(src, /frame\.type === 'start'/)
  assert.match(src, /frame\.type === 'chunk'/)
  assert.match(src, /frame\.type === 'end'/)
  // pre-step supplies the route used for attribution.
  assert.ok(src.includes('payload.modelSelection'), 'route attribution reads pre-step modelSelection')

  // A stuck alert is only ever queued; the monitor must never abort or steer.
  const monitor = src.slice(src.indexOf("const inflight = new Map()"), src.indexOf('const RETENTION_MS'))
  assert.doesNotMatch(monitor, /\.abort\(|\.steer\(|\.interrupt\(/, 'the monitor must never interrupt a session')
  assert.doesNotMatch(monitor, /return next\(\)\s*;?\s*\}\s*\)\)\s*\/\/ noop/, 'sanity')
  // Both waterfall listeners must delegate, never swallow the event.
  assert.equal((monitor.match(/return next\(\)/g) || []).length, 2,
    'request-error and pre-step must both delegate to next()')
})

test('first-token threshold defaults past the host retry window (~60s)', () => {
  const src = read('index.js')
  const match = src.match(/firstTokenTimeoutMs: z\.number\(\)\.min\(\d+\)\.default\((\d+)\)/)
  assert.ok(match, 'firstTokenTimeoutMs must be configurable')
  assert.equal(Number(match[1]), 90000, '90s exceeds the ~60s host retry window')
})
