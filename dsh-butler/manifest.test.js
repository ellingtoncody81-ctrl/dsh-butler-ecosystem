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
    'butler_delete_workspace']) {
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
    'butler_delete_workspace']) {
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
  const index = read('index.js')
  assert.match(index, /DISPATCHED TASK FINISHED — report this to the user now/, 'alert text is imperative')
  assert.match(index, /as your first output/, 'the report must be the first output')
  assert.match(index, /✅ <task>: <outcome>/, 'a concrete report format is given')
  assert.match(index, /Do not answer an unrelated question instead/, 'the measured failure is named')
  const role = index.slice(index.indexOf('PROACTIVE REPORTING'), index.indexOf('PROACTIVE REPORTING') + 1600)
  assert.match(role, /FIRST output to the user must be a short result report/,
    'the role text repeats the requirement, not just "should report"')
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