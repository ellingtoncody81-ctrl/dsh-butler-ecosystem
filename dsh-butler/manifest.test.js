/**
 * Super Butler manifest tests — run with: node --test manifest.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { zstdCompressSync } from 'node:zlib'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { authorizedQuestionAnswer, createQuestionWaiter, butlerQuestionAnswer, credentialState,
  formatInterruptedTurnAlert, modelErrorFromEvent, sessionShortId,
  resolveSessionReference, formatSessionReferenceError,
  buildColdSessionRows, sessionTitleFromSummary, sessionTitleText,
  subagentModelSwitchProblem, butlerIdentityDecision, isVerifiedForkOf,
  decodeSessionLogFrames, selectAssistantReplies, clipReplyText, LARGE_REPLY_CHARS,
  SESSION_LOG_FILE, isSubagentSessionHeader, rootSessionIdOf, subagentColdWakeRefusal, goalResumeHint,
  parseCrashReport, formatCrashReportNotice } from './logic.js'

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
    'butler_delete_workspace', 'butler_answer_question', 'butler_compact',
    'butler_repair_tools', 'butler_tool_diagnose', 'butler_goal']) {
    assert.match(index, new RegExp(`name: '${tool}'`), `tool ${tool} present`)
  }
  assert.doesNotMatch(index, /name: 'butler_session_files'/, 'butler_session_files was removed')
})

test('guard covers every butler tool and the registration path', () => {
  const index = read('index.js')
  const guardStart = index.indexOf('ctx.tools.guard')
  assert.ok(guardStart > 0, 'guard present')
  const guard = index.slice(guardStart, guardStart + 1600)
  assert.match(guard, /!BUTLER_TOOL_NAMES\.includes\(exec\.name\)/, 'guard uses the single tool-name list')
  const namesStart = index.indexOf('const BUTLER_TOOL_NAMES')
  const namesEnd = index.indexOf('const outboxRecordSchema', namesStart)
  assert.ok(namesStart > 0 && namesEnd > namesStart, 'tool-name list present')
  const namesBlock = index.slice(namesStart, namesEnd)
  for (const tool of ['butler_send', 'butler_report', 'butler_models', 'butler_set_model', 'butler_set_team',
    'butler_new_session', 'butler_archive_session', 'butler_restore_session', 'butler_list_archived',
    'butler_delete_workspace', 'butler_answer_question', 'butler_compact',
    'butler_repair_tools', 'butler_tool_diagnose', 'butler_goal']) {
    assert.match(namesBlock, new RegExp(`'${tool}'`), `list names ${tool}`)
  }
  assert.doesNotMatch(namesBlock, /butler_session_files/)
  assert.match(index, /name: 'butler',[\s\S]*?domain\.global\.set\(/, '/butler command registers directly')
})

test('non-butler agents get butler tools hidden with agent-scoped tools.restrict', () => {
  const index = read('index.js')
  // Static wiring: role lifecycle syncs on creation/disposal, /butler reveals
  // tools for the newly registered session, and identity migration/rollback
  // re-sync after persisting the new registry.
  const visibilityStart = index.indexOf('  // ---- Tool visibility')
  const guardStart = index.indexOf('  // Monotonic authority guard')
  assert.ok(visibilityStart > 0 && guardStart > visibilityStart, 'visibility block present')
  const visibilityBlock = index.slice(visibilityStart, guardStart)
  assert.match(visibilityBlock, /agent\.ctx\.effect\(\(\) => agent\.ctx\.tools\.restrict\(\{ deny \}\)\)/)
  assert.match(visibilityBlock, /ctx\.tools\.definitions\(agent\)/, 'intersects with registered names')
  assert.match(visibilityBlock, /showButlerTools\(agent\)\s*\r?\n\s*registerRole\(agent\)/,
    'a butler also gets the role prompt')
  assert.match(visibilityBlock, /hideButlerTools\(agent\)\s*\r?\n\s*unregisterRole\(agent\)/,
    'a displaced butler loses the role prompt, not only the tools')
  assert.match(index, /const unregisterRole = \(agent\) => \{/, 'role removal helper exists')
  assert.match(index, /const BUTLER_TOOL_NAMES = Object\.freeze\(\[[\s\S]*?\]\)/)
  const roleStart = index.indexOf('// Butler role section lifecycle + tool-visibility sync.')
  const roleEnd = index.indexOf('// Human-facing /butler command.', roleStart)
  assert.ok(roleStart > 0 && roleEnd > roleStart, 'role lifecycle block present')
  const roleBlock = index.slice(roleStart, roleEnd)
  assert.match(roleBlock, /agent\/created[\s\S]*?syncButlerToolVisibility\(\)/)
  assert.match(roleBlock, /agent\/disposed[\s\S]*?syncButlerToolVisibility\(\)/)
  assert.match(roleBlock, /syncButlerToolVisibility\(\)\s*\n\s*return \(\) =>/)
  const commandStart = index.indexOf("definitionId: '@local/dsh-butler'")
  const commandBlock = index.slice(commandStart, commandStart + 6000)
  assert.match(commandBlock, /registerRole\(agent\)\s*\n\s*syncButlerToolVisibility\(\)/)
  assert.match(index, /\.then\(\(\) => syncButlerToolVisibility\(\)\)[\s\S]{0,160}identity rollback/)
  assert.match(index, /\.then\(\(\) => syncButlerToolVisibility\(\)\)[\s\S]{0,160}identity migration/)

  const namesBlock = index.slice(
    index.indexOf('const BUTLER_TOOL_NAMES'),
    index.indexOf('const outboxRecordSchema'),
  )

  // Behavioral VM run of the real visibility block with fake agent scopes.
  const folder = 'C:/ws'
  const toolDefs = ['butler_report', 'butler_send', 'butler_models', 'butler_set_model', 'butler_set_team',
    'butler_new_session', 'butler_archive_session', 'butler_restore_session', 'butler_list_archived',
    'butler_delete_workspace', 'butler_answer_question', 'butler_compact', 'butler_repair_tools',
    'butler_tool_diagnose', 'butler_goal', 'read', 'pwsh']
  const makeAgent = (id, { isSeeded = false, withAll = true, prefix = 100 } = {}) => {
    const agent = {
      session: {
        id,
        header: { createdAt: 100, isSeeded },
        inheritedEventCount: isSeeded ? 2 : 0,
        eventAt: seq => ({ type: 'x', time: prefix + seq }),
      },
      restrictCalls: [],
      lifted: 0,
    }
    agent.ctx = {
      effect: fn => fn(),
      tools: {
        restrict: ({ deny }) => {
          agent.restrictCalls.push(deny)
          return () => { agent.lifted += 1 }
        },
      },
    }
    agent.definitions = withAll ? toolDefs : toolDefs.filter(name => name !== 'butler_goal')
    return agent
  }
  const butlerAgent = makeAgent('session-butler', { prefix: 1 })
  const otherAgent = makeAgent('session-other', { prefix: 50 })
  const forkAgent = makeAgent('session-fork', { isSeeded: true, prefix: 1 })
  const partialAgent = makeAgent('session-partial', { withAll: false, prefix: 90 })
  const agents = new Map([butlerAgent, otherAgent, forkAgent, partialAgent].map(agent => [agent.session.id, agent]))
  const registry = { butlerSessionId: 'session-butler', registeredAt: 50 }
  const warns = []
  const ctx = {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    workingDirectory: { get: () => folder },
    subagents: { rootOf: agent => agent },
    tools: { definitions: agent => agent.definitions.map(name => ({ name })) },
    logger: { warn: (...args) => warns.push(args.join(' ')) },
  }
  const domain = { global: { get: () => registry } }
  const cwdOf = session => ctx.workingDirectory.get(session)
  const roleCalls = []
  const { syncButlerToolVisibility } = runInNewContext(
    `${namesBlock}\n${visibilityBlock}\n;({ syncButlerToolVisibility })`,
    {
      ctx, domain, cwdOf, butlerIdentityDecision, isVerifiedForkOf,
      // The role section itself is registered through the real lifecycle block;
      // here we record which agents the sync asks to give/remove it to.
      registerRole: agent => roleCalls.push(`add:${agent.session.id}`),
      unregisterRole: agent => roleCalls.push(`drop:${agent.session.id}`),
    },
  )

  syncButlerToolVisibility()
  assert.equal(butlerAgent.restrictCalls.length, 0, 'the registered butler keeps its tools')
  assert.equal(forkAgent.restrictCalls.length, 0, 'a verified fork may still claim the role')
  assert.equal(otherAgent.restrictCalls.length, 1, 'an ordinary session is restricted once')
  assert.equal(otherAgent.restrictCalls[0].length, 15)
  assert.ok(otherAgent.restrictCalls[0].includes('butler_send'))
  assert.match(otherAgent.restrictCalls[0].join(','), /butler_goal/)
  assert.equal(partialAgent.restrictCalls.length, 1, 'only tools actually registered are denied')
  assert.equal(partialAgent.restrictCalls[0].length, 14)
  assert.doesNotMatch(partialAgent.restrictCalls[0].join(','), /butler_goal/)
  assert.equal(warns.length, 0, 'no unknown-name failures')
  // The role prompt follows the same allow-list as the tools.
  assert.ok(roleCalls.includes('add:session-butler'), 'the registered butler gets the role prompt')
  assert.ok(roleCalls.includes('add:session-fork'), 'a verified fork may still claim the role')
  assert.ok(roleCalls.includes('drop:session-other'), 'a non-butler must NOT keep the butler role prompt')
  assert.ok(roleCalls.includes('drop:session-partial'), 'a partial non-butler also loses the role prompt')

  syncButlerToolVisibility()
  assert.equal(otherAgent.restrictCalls.length, 1, 're-sync does not stack duplicate restrictions')

  // /butler registration moves: the new butler is revealed, the old one hidden —
  // and the old butler's role prompt is removed in the same pass.
  roleCalls.length = 0
  registry.butlerSessionId = 'session-other'
  syncButlerToolVisibility()
  assert.equal(otherAgent.lifted, 1, 'restriction lifted for the newly registered session')
  assert.equal(butlerAgent.restrictCalls.length, 1, 'the displaced session is restricted')
  assert.equal(forkAgent.restrictCalls.length, 1, 'a fork of another session no longer qualifies')
  assert.ok(roleCalls.includes('add:session-other'), 'the new butler gets the role prompt')
  assert.ok(roleCalls.includes('drop:session-butler'), 'the displaced butler loses the role prompt')
  assert.ok(roleCalls.includes('drop:session-fork'), 'a fork of the displaced butler loses it too')
  assert.equal(warns.length, 0)
})

test('memory sentinel watches free physical memory and warns the butler once per episode', () => {
  const index = read('index.js')
  const logic = read('logic.js')
  // Config surface: on by default, threshold and interval are bounded.
  assert.match(index, /memoryWatch: z\.boolean\(\)\.default\(true\)/)
  assert.match(index, /memoryWatchFreeMb: z\.number\(\)\.min\(64\)\.default\(1024\)/)
  assert.match(index, /memoryWatchIntervalMs: z\.number\(\)\.min\(5000\)\.default\(60000\)/)
  assert.match(index, /import \{ homedir, freemem, totalmem \} from 'node:os'/)
  // Pure helpers live in logic.js and are imported by the entry.
  assert.match(logic, /export function memoryPressureProblem\(/)
  assert.match(logic, /export function memoryAlertDue\(/)
  assert.match(index, /memoryPressureProblem, memoryAlertDue/)
  // Wiring: a timer checks pressure, logs, and queues one deduped alert.
  const start = index.indexOf('// ---- System memory sentinel ----')
  const end = index.indexOf('// Warmed-session lifecycle', start)
  assert.ok(start > 0 && end > start, 'memory sentinel block present')
  const block = index.slice(start, end)
  assert.match(block, /ctx\.timer\.interval\(/)
  assert.match(block, /freePhysicalBytes: freemem\(\)/)
  assert.match(block, /totalBytes: totalmem\(\)/)
  assert.match(block, /thresholdMb: config\.memoryWatchFreeMb/)
  assert.match(block, /if \(!memoryAlertDue\(memoryAlertState, now\)\) return/)
  assert.match(block, /await queueToButler\('butler:memory-watch', memoryAlertText\(problem\)\)/)
  assert.match(block, /memoryAlertState = \{ alerted: true, at: now \}/)
  assert.match(block, /if \(config\.memoryWatch\)/)
  assert.match(block, /mem-watch\.ps1/, 'the alert points at the diagnostic script')
  assert.match(block, /先不要重启 DSH/)
  assert.match(block, /python\.exe/)
})

// 2026-12-25 renderer crash: DSH Desktop writes crash-<time>-<source>.log, but
// the plugin can only read it after the next start. Surface each new report to
// the butler once, with host memory and the largest session logs.
test('desktop crash reports are surfaced to the butler once with host context', async () => {
  const index = read('index.js')
  assert.match(index, /crashWatch: z\.boolean\(\)\.default\(true\)/)
  assert.match(index, /crashWatchIntervalMs: z\.number\(\)\.min\(5000\)\.default\(60000\)/)
  assert.match(index, /crashWatchLookbackMs: z\.number\(\)\.min\(1000\)\.default\(600000\)/)
  assert.match(index, /parseCrashReport, formatCrashReportNotice \} from '\.\/logic\.js'/)
  const start = index.indexOf('  const desktopCrashLogDir = () => {')
  const end = index.indexOf('  if (config.crashWatch) {', start)
  assert.ok(start > 0 && end > start, 'crash watcher helper block present')
  const block = index.slice(start, end)
  const wiring = index.slice(end, index.indexOf('// Warmed-session lifecycle', end))
  assert.match(wiring, /ctx\.timer\.interval\(/, 'crash scan timer wired')
  assert.match(wiring, /config\.crashWatchIntervalMs/)
  assert.match(wiring, /void scanDesktopCrashReports\(\)/, 'a startup scan reports the crash that preceded this start')

  const appData = 'C:/appdata'
  const logsDir = path.join(appData, '@deepseek-ai', 'dsh-desktop', 'logs')
  const dshHome = 'C:/dsh'
  const now = Date.now()
  const files = new Map()
  const crashReport = [
    'time: 2026-12-24T20:10:21.031Z',
    'source: renderer',
    'phase: running',
    'app: @deepseek-ai/dsh-desktop 0.2.2-rc.5',
    'electron: 44.7.0',
    'node: 24.21.0',
    'shell pid: 20412',
    '',
    '--- error ---',
    'Error: Desktop renderer exited: crashed',
    '',
    '--- renderer console (error level, oldest first) ---',
    '(no error-level renderer console output was captured)',
  ].join('\n')
  files.set(path.join(logsDir, 'crash-2026-12-24T20-10-21-031Z-renderer.log'), { content: crashReport, mtimeMs: now - 60_000 })
  // Outside the lookback window: never reported on this start.
  files.set(path.join(logsDir, 'crash-2026-12-18T05-56-39-549Z-renderer.log'), { content: crashReport, mtimeMs: now - 2 * 60 * 60 * 1000 })
  files.set(path.join(logsDir, 'notes.txt'), { content: 'not a report', mtimeMs: now })
  files.set(path.join(logsDir, 'crash-2026-12-25T00-00-00-000Z-renderer.log'), { content: 'garbage without a header', mtimeMs: now - 1000 })
  files.set(path.join(dshHome, 'sessions', 'ws1', 'session-aaa', SESSION_LOG_FILE), { content: '', mtimeMs: now, size: 11 * 1024 * 1024 })
  files.set(path.join(dshHome, 'sessions', 'ws1', 'session-bbb', SESSION_LOG_FILE), { content: '', mtimeMs: now, size: 2 * 1024 * 1024 })
  const dirs = new Map([
    [logsDir, [...files.keys()].filter(p => path.dirname(p) === logsDir).map(p => path.basename(p))],
    [path.join(dshHome, 'sessions'), ['ws1']],
    [path.join(dshHome, 'sessions', 'ws1'), ['session-aaa', 'session-bbb']],
    // Session log directories exist but are never listed (only stat'ed).
    [path.join(dshHome, 'sessions', 'ws1', 'session-aaa'), []],
    [path.join(dshHome, 'sessions', 'ws1', 'session-bbb'), []],
  ])
  const existsDir = target => dirs.has(target)
  const missing = () => { const error = new Error('ENOENT'); error.code = 'ENOENT'; return error }
  const queued = []
  const { scanDesktopCrashReports } = runInNewContext(`${block}\n;({ scanDesktopCrashReports })`, {
    process: { platform: 'win32', env: { APPDATA: appData, DSH_HOME: dshHome } },
    path,
    homedir: () => 'C:/home',
    readdir: async (target, options) => {
      const value = dirs.get(target)
      if (value === undefined) throw missing()
      // fs.readdir returns names by default, Dirents with { withFileTypes: true }.
      return options?.withFileTypes === true
        ? value.map(name => ({ name, isDirectory: () => existsDir(path.join(target, name)) }))
        : value
    },
    stat: async target => {
      const entry = files.get(target)
      if (entry === undefined) throw missing()
      return { isFile: () => true, isDirectory: () => false, size: entry.size ?? Buffer.byteLength(entry.content), mtimeMs: entry.mtimeMs ?? now }
    },
    readFile: async target => {
      const entry = files.get(target)
      if (entry === undefined) throw missing()
      return entry.content
    },
    config: { crashWatchLookbackMs: 600000 },
    ctx: { logger: { warn() {} } },
    queueToButler: async (source, text) => { queued.push({ source, text }) },
    freemem: () => 4600 * 1024 * 1024,
    totalmem: () => 16 * 1024 * 1024 * 1024,
    parseCrashReport, formatCrashReportNotice, SESSION_LOG_FILE,
  })

  await scanDesktopCrashReports()
  assert.equal(queued.length, 1, 'only the fresh, valid report is queued')
  assert.equal(queued[0].source, 'butler:crash-watch')
  assert.match(queued[0].text, /Desktop renderer exited: crashed/)
  assert.match(queued[0].text, /未捕获到 error 级输出/)
  assert.match(queued[0].text, /exitCode/, 'the diagnostic gap is stated to the butler')
  assert.match(queued[0].text, /session-aaa 11 MB/, 'largest session log listed')
  assert.match(queued[0].text, /session-bbb 2 MB/)
  assert.match(queued[0].text, /可用 4600 MB \/ 共 16 GB/)
  assert.doesNotMatch(queued[0].text, /05-56-39/, 'old crashes are not re-reported')

  await scanDesktopCrashReports()
  assert.equal(queued.length, 1, 'one alert per crash file, never repeated on each scan')
})

// Exercise the REAL butler_read_reply tool block against an in-memory session
// log tree (multi-frame zstd), including both directory spellings.
function readReplyHarness({ sessionId, title = '被派发的会话', logAt = 'session-prefixed', events }) {
  const index = read('index.js')
  const start = index.indexOf('    const sessionLogRoot = () => {')
  const end = index.indexOf('    const offModels = ctx.tools.register(', start)
  assert.ok(start > 0 && end > start, 'butler_read_reply block present')
  const block = index.slice(start, end)
  const bare = sessionId.replace(/^session-/, '')
  const dirName = logAt === 'bare' ? bare : sessionId
  const logPath = path.join('C:\\fakehome', '.dsh', 'sessions', '--fake-ws--', dirName, SESSION_LOG_FILE)
  const buffer = Buffer.concat([
    zstdCompressSync(Buffer.from(events.map(event => JSON.stringify(event)).join('\n') + '\n')),
    zstdCompressSync(Buffer.from(JSON.stringify({ type: 'turn/end', seq: 99, time: 9_999 }).concat('\n'))),
  ])
  const files = new Map([[logPath, buffer]])
  const enoent = (p) => { const error = new Error(`ENOENT: ${p}`); error.code = 'ENOENT'; return error }
  const sandbox = {
    path, Buffer,
    homedir: () => 'C:/fakehome',
    process: { env: {} },
    readFile: async (p) => { if (!files.has(p)) throw enoent(p); return files.get(p) },
    readdir: async () => [{ name: '--fake-ws--', isDirectory: () => true }],
    stat: async (p) => {
      if (!files.has(p)) throw enoent(p)
      return { isFile: () => true, size: files.get(p).length }
    },
    defineTool: candidate => candidate,
    ctx: { tools: { register: candidate => candidate }, logger: { warn() {} } },
    SESSION_LOG_FILE, decodeSessionLogFrames, selectAssistantReplies, clipReplyText, LARGE_REPLY_CHARS,
    sessionTitleOf: () => title,
    resolveTargetSession: async (input) => {
      const value = String(input).replace(/^session-/, '')
      const fullBare = sessionId.replace(/^session-/, '')
      if (!fullBare.startsWith(value)) {
        const error = new Error(`no session "${input}" exists in any registered workspace. Did you mean: ${sessionId}`)
        throw error
      }
      return { requestedSessionId: input, sessionId, session: { id: sessionId }, resolvedFrom: input, liveAgent: undefined }
    },
  }
  const { tool } = runInNewContext(`${block}\n;({ tool: offReadReply })`, sandbox)
  return { tool, sessionId, logPath, files }
}

const REPLY_EVENTS = [
  { type: 'user/message', seq: 1, time: 1_000, data: { content: [{ type: 'text', text: 'please verify' }] } },
  { type: 'assistant/message', seq: 2, time: 1_500, data: { turn: 3, message: { content: [
    { type: 'text', text: '上一轮的简短回答。' },
  ] } } },
  { type: 'assistant/message', seq: 3, time: 2_000, data: { turn: 4, message: { content: [
    { type: 'text', text: '第一段结论：AWP 枪栓时序正确。' },
    { type: 'text', text: '第二段方案：保持 24fps 基线，不改 clamp。' },
  ] } } },
  { type: 'assistant/message', seq: 4, time: 3_000, data: { turn: 5, message: { content: [
    { type: 'tool-call', name: 'pwsh', arguments: '{}' },
  ] } } },
]

test('butler_read_reply returns the full final text, skipping tool-only steps', async () => {
  const h = readReplyHarness({ sessionId: 'session-abcdef12-1111-2222-3333-444455556666', events: REPLY_EVENTS })
  // Prefix resolution (8-char short id) is the normal butler input.
  const value = await h.tool.execute({ targetSessionId: 'abcdef12' }, {})
  assert.equal(value.targetSessionId, 'session-abcdef12-1111-2222-3333-444455556666')
  assert.equal(value.title, '被派发的会话')
  assert.equal(value.count, 1)
  assert.equal(value.turn, 4)
  assert.equal(value.truncated, false)
  assert.equal(value.skippedNoText, 1, 'the newest tool-only assistant step is reported')
  assert.match(value.text, /第一段结论/)
  assert.match(value.text, /第二段方案/, 'every text part of the reply is kept')
  assert.equal(value.chars, '第一段结论：AWP 枪栓时序正确。\n第二段方案：保持 24fps 基线，不改 clamp。'.length)
  assert.equal(value.iso, new Date(2_000).toISOString())
  assert.equal(typeof value.local, 'string')
  assert.equal(value.logFile, h.logPath)
  // Whole-text render: no 120/300/2500-char preview truncation.
  assert.equal(h.tool.output.render({}, value)[0].text.includes(value.text), true)

  // Explicit budget truncates with a marker and reports the original length.
  const clipped = await h.tool.execute({ targetSessionId: 'abcdef12', maxChars: 8 }, {})
  assert.equal(clipped.truncated, true)
  assert.match(clipped.text, /已截断：原文 \d+ 字符/)
  assert.equal(clipped.chars, value.chars)

  // lastN returns multiple replies in chronological order.
  const two = await h.tool.execute({ targetSessionId: 'abcdef12', lastN: 2 }, {})
  assert.equal(two.count, 2)
  assert.equal(two.replies.length, 2)
  assert.match(two.replies[0].text, /上一轮的简短回答/)
  assert.match(two.replies[1].text, /第一段结论/)
  // The older reply is returned even though the newest assistant step was tool-only.
  assert.equal(two.replies[0].time, 1_500)
  assert.equal(two.replies[1].time, 2_000)
})

test('butler_read_reply finds logs under both directory spellings and fails clearly otherwise', async () => {
  const bare = readReplyHarness({ sessionId: 'session-abcdef12-1111-2222-3333-444455556666', events: REPLY_EVENTS, logAt: 'bare' })
  const value = await bare.tool.execute({ targetSessionId: 'abcdef12' }, {})
  assert.equal(value.logFile, bare.logPath)
  assert.ok(value.logFile.includes(`${path.sep}abcdef12-1111-2222-3333-444455556666${path.sep}`), value.logFile)

  const missingLog = readReplyHarness({ sessionId: 'session-abcdef12-1111-2222-3333-444455556666', events: REPLY_EVENTS })
  missingLog.files.clear()
  await assert.rejects(
    missingLog.tool.execute({ targetSessionId: 'abcdef12' }, {}),
    /no raw session log found/,
  )
  // Unknown session keeps the existing resolver's candidate message.
  await assert.rejects(
    missingLog.tool.execute({ targetSessionId: 'deadbeef' }, {}),
    /no session "deadbeef" exists in any registered workspace\. Did you mean: session-abcdef12/,
  )
})

test('butler_read_reply is butler-only: listed in the tool set and the guard', () => {
  const index = read('index.js')
  const namesBlock = index.slice(index.indexOf('const BUTLER_TOOL_NAMES'), index.indexOf('const outboxRecordSchema'))
  assert.match(namesBlock, /'butler_read_reply'/)
  assert.match(index, /name: 'butler_read_reply'/)
  assert.match(index, /restricted to the registered butler/i)
  // Visibility uses the one list; the guard denies anything not in it.
  assert.match(index, /!BUTLER_TOOL_NAMES\.includes\(exec\.name\)/)
  assert.match(index, /offReadReply\(\)/)
  const readme = read('README.md')
  assert.match(readme, /butler_read_reply/)
  const zh = JSON.parse(read('locale/zh.json')).meta.description
  const en = JSON.parse(read('locale/en.json')).meta.description
  assert.match(zh, /butler_read_reply/)
  assert.match(en, /butler_read_reply/)
})

test('plugin_manager mutations are blocked for agents after the reload-hang incident', () => {
  const index = read('index.js')
  const guardStart = index.indexOf('ctx.tools.guard(')
  const guard = index.slice(guardStart, guardStart + 1000)
  assert.match(guard, /exec\.name === 'plugin_manager' && exec\.agent/)
  assert.match(guard, /pluginManagerGuardReason\(exec\.arguments\?\.action\)/)
  assert.match(index, /pluginManagerGuardReason[\s\S]{0,1200}from '\.\/logic\.js'/)
  const logic = read('logic.js')
  assert.match(logic, /export function pluginManagerGuardReason\(action\)/)
  assert.match(logic, /插件重载交给用户（Plugins 页面或重启）/)
  assert.match(logic, /不要调 `plugin_manager`/)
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
  const pass = index.slice(passStart, passStart + 16000)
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
  const guard = index.slice(guardStart, guardStart + 5200)
  assert.match(guard, /butlerIdentityDecision\(/, 'guard delegates to the pure decision function')
  assert.match(guard, /callerIsForkOfRegistered/, 'verified seeded-fork proof accompanies live butler identity')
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
  const pass = index.slice(passStart, index.indexOf('const label = message.kind', passStart))
  assert.match(pass, /ctx\.agents\.resume\(\{\s*resumeSessionId: message\.targetSessionId,/,
    'the pass resumes a cold target')
  assert.match(pass, /setup: async \(agentCtx, agent\) => \{\s*if \(presets\) await presets\.mount\(/,
    'the preset is mounted during resume setup, before publication')
  assert.doesNotMatch(pass, /releaseWarmLater\(/,
    'the resumed session is NOT released after a timer: it stays live in the sidebar')
  assert.doesNotMatch(index, /const WARM_HOLD_MS/,
    'no fixed hold window exists: the session is not auto-released')
  assert.match(pass, /warmed\.set\(message\.targetSessionId, handle\)/,
    'the handle is retained so the session stays loaded')
  assert.match(index, /void handle\.dispose\(\)\.catch/,
    'the retained handles are still released when the plugin unloads')
})

// Regression (2026-12-22): a cold SUBAGENT woken as an independent session
// (ctx.agents.resume) gets no resident activation, so team tools fail with
// "agent has no active runtime owner" and the lead sees "subagent ... is
// unavailable". Cold subagent briefs must go through the root's subagent tree
// (ctx.subagents.prompt), and every other cold-wake entry point must refuse.
function subagentDeliveryHarness({ headers, liveRoot = true, promptApi = true, goals = undefined }) {
  const index = read('index.js')
  const start = index.indexOf('  const sessionHeaderMap = async (signal) => {')
  const end = index.indexOf('  // Official read-only cold-session data for butler_report.')
  assert.ok(start > 0 && end > start, 'subagent delivery helper block present')
  const block = index.slice(start, end)
  const warmed = new Map()
  const resumeCalls = []
  const promptCalls = []
  const agents = new Map()
  const rootId = headers.find(header => header.id === 'session-root')?.id
  if (liveRoot && rootId !== undefined) agents.set(rootId, { id: rootId, session: { id: rootId } })
  const ctx = {
    get: service => {
      if (service === 'sessionQuery') return { listSessions: async () => headers.map(header => ({ header })) }
      if (service === 'goals') return goals
      return undefined
    },
    agents: {
      get: id => agents.get(id),
      resume: async ({ resumeSessionId }) => {
        resumeCalls.push(resumeSessionId)
        const agent = { id: resumeSessionId, session: { id: resumeSessionId } }
        agents.set(resumeSessionId, agent)
        return { agent, dispose: async () => {} }
      },
    },
    subagents: promptApi
      ? { prompt: async request => { promptCalls.push(request); return { messageId: 'sub-msg-1' } } }
      : undefined,
    logger: { warn() {} },
  }
  const { deliverColdSubagentBrief } = runInNewContext(`${block}\n;({ deliverColdSubagentBrief })`, {
    ctx, warmed, randomUUID: () => 'req-1',
    isSubagentSessionHeader, rootSessionIdOf, subagentColdWakeRefusal, goalResumeHint,
  })
  return { deliverColdSubagentBrief, warmed, resumeCalls, promptCalls, agents }
}

test('a cold subagent brief is routed through its root, never resumed on its own', async () => {
  const headers = [
    { id: 'session-root', cwd: 'D:/xashcs2' },
    { id: 'session-child', cwd: 'D:/xashcs2', origin: 'subagent', parentSession: 'session-root' },
  ]
  const h = subagentDeliveryHarness({ headers })
  const message = { id: 'message-1', targetSessionId: 'session-child', kind: 'brief', text: '继续' }
  const result = await h.deliverColdSubagentBrief(message, { prefix: '[Butler brief #message] ', signal: new AbortController().signal })
  assert.equal(result.rootSessionId, 'session-root')
  assert.equal(result.rootWasCold, false)
  assert.equal(result.messageId, 'sub-msg-1')
  assert.equal(h.promptCalls.length, 1, 'delivered through the subagent tree prompt path')
  assert.equal(h.promptCalls[0].childSessionId, 'session-child')
  assert.equal(h.promptCalls[0].delivery, 'queue')
  assert.match(h.promptCalls[0].content[0].text, /^\[Butler brief #message\] 继续$/)
  assert.deepEqual(h.resumeCalls, [], 'neither the child nor a live root was resumed')
  assert.equal(h.warmed.has('session-child'), false, 'the child is owned by the subagent runtime, not warmed')
})

test('a cold subagent whose root is also cold wakes the root, then routes through it', async () => {
  const headers = [
    { id: 'session-root', cwd: 'D:/xashcs2' },
    { id: 'session-mid', cwd: 'D:/xashcs2', origin: 'subagent', parentSession: 'session-root' },
    { id: 'session-child', cwd: 'D:/xashcs2', origin: 'subagent', parentSession: 'session-mid' },
  ]
  const h = subagentDeliveryHarness({ headers, liveRoot: false })
  const result = await h.deliverColdSubagentBrief(
    { id: 'message-2', targetSessionId: 'session-child', kind: 'brief', text: '继续' },
    { prefix: '[Butler brief #m2] ', signal: new AbortController().signal },
  )
  assert.equal(result.rootSessionId, 'session-root')
  assert.equal(result.rootWasCold, true)
  assert.deepEqual(h.resumeCalls, ['session-root'], 'only the ROOT is resumed; the child is never resumed independently')
  assert.equal(h.warmed.has('session-root'), true, 'the woken root stays live')
  assert.equal(h.warmed.has('session-child'), false)
  assert.equal(h.promptCalls.length, 1)
})

test('a cold subagent is refused with an actionable hint when the team route is unavailable', async () => {
  const headers = [
    { id: 'session-root', cwd: 'D:/xashcs2' },
    { id: 'session-child', cwd: 'D:/xashcs2', origin: 'subagent', parentSession: 'session-root' },
  ]
  const h = subagentDeliveryHarness({ headers, promptApi: false, liveRoot: false })
  await assert.rejects(
    () => h.deliverColdSubagentBrief(
      { id: 'message-3', targetSessionId: 'session-child', kind: 'brief', text: '继续' },
      { prefix: '[Butler brief #m3] ', signal: new AbortController().signal },
    ),
    error => error.code === 'SUBAGENT_COLD_WAKE_REFUSED'
      && /no active runtime owner/.test(error.message)
      && /session-root/.test(error.message)
      && /butler_send/.test(error.message),
  )
  assert.deepEqual(h.resumeCalls, [], 'nothing is woken when the team route is unavailable')
})

test('a cold subagent brief reports a paused root goal as a resume hint, and the delivery pass routes before any resume', async () => {
  const headers = [
    { id: 'session-root', cwd: 'D:/xashcs2' },
    { id: 'session-child', cwd: 'D:/xashcs2', origin: 'subagent', parentSession: 'session-root' },
  ]
  const goals = { get: () => ({ phase: 'paused', activation: 'disarmed' }) }
  const h = subagentDeliveryHarness({ headers, goals })
  const result = await h.deliverColdSubagentBrief(
    { id: 'message-4', targetSessionId: 'session-child', kind: 'brief', text: '继续' },
    { prefix: '[Butler brief #m4] ', signal: new AbortController().signal },
  )
  assert.match(result.goalHint, /butler_goal \{ action: "resume" \}/)

  const index = read('index.js')
  const passStart = index.indexOf('const deliverPassOnce')
  const pass = index.slice(passStart, index.indexOf('const label = message.kind', passStart))
  const routeIdx = pass.indexOf('deliverColdSubagentBrief(message,')
  const childResumeIdx = pass.indexOf('resumeSessionId: message.targetSessionId')
  assert.ok(routeIdx > 0, 'the pass routes subagent briefs')
  assert.ok(childResumeIdx > 0, 'ordinary cold targets still resume in place')
  assert.ok(routeIdx < childResumeIdx, 'the subagent branch must run BEFORE the independent resume')
  assert.match(pass.slice(routeIdx - 400, routeIdx), /if \(picture\.isSubagent\) \{/, 'routing is gated on the subagent check')
  assert.match(pass, /ctx\.subagents\.prompt|deliverColdSubagentBrief/) // uses the team channel, not an independent wake
  // Every other cold-wake entry point refuses subagents instead of resuming them.
  const guards = [...index.matchAll(/refuseIndependentSubagentWake\(\{/g)].length
  assert.ok(guards >= 3, `compact/set_team/repair guards present (found ${guards})`)
  assert.match(index, /operation: 'compact'/)
  assert.match(index, /operation: 'switch team mode for'/)
  assert.match(index, /operation: 'repair'/)
  assert.match(index, /operation: 'deliver to'/)
})

test('the role forbids verifying results through the turn outline preview', () => {
  const index = read('index.js')
  assert.match(index, /never treat a turn outline \/ response preview as a complete answer/,
    'role text must warn against turnOutline verification')
  assert.match(index, /butler_read_reply/, 'role text points at the full-reply tool')
  assert.doesNotMatch(index, /handover/i, 'role text no longer mentions handover')
})

// Prompt-text audit (2026-12-25): the role, tool descriptions and locales must
// describe v0.4 current behaviour, not the removed plan/handover world or the
// old "just send 继续" reflex.
test('the injected role text matches current behaviour (no stale plan/continue/team wording)', () => {
  const index = read('index.js')
  const rawRole = index.slice(index.indexOf('const BUTLER_ROLE_TEXT'), index.indexOf('export async function apply'))
  assert.ok(rawRole.length > 1000, 'role text block found')
  // Join the JS string-array literal into the text the model actually receives.
  const role = rawRole.replace(/'\s*,\s*\r?\n\s*'/g, ' ').replace(/\\'/g, "'")
  // Compactness budget (2026-12-25): the role prompt was trimmed from ~5.8k to
  // under 3.5k chars; keep it from silently growing back.
  const roleItems = [...rawRole.matchAll(/^\s*'((?:[^'\\]|\\.)*)',?\s*$/gm)].map(match => match[1].replace(/\\'/g, "'"))
  const roleText = roleItems.join('\n')
  assert.ok(roleText.length >= 2500, 'role text was not gutted')
  assert.ok(roleText.length <= 3500, `role text stays compact (${roleText.length} chars)`)
  assert.deepEqual(roleItems, [...new Set(roleItems)], 'role text has no duplicated lines')
  assert.doesNotMatch(role, /stuck project/i, 'no "stuck projects" (sessions/turns now)')
  assert.match(role, /stuck sessions/, 'alerts are described as session-level')
  assert.doesNotMatch(role, /project_plan|handover|plan-keeper/i, 'removed features are absent')
  assert.match(role, /cold SUBAGENT is refused/, 'role: a cold subagent is not independently woken')
  assert.match(role, /cold ROOT session is resumed and released/, 'role: only a cold root is resumed by set_team')
  assert.match(role, /butler_answer_question/, 'role names the question tool')
  assert.match(role, /Approval and plan-review intents/, 'role: approval/plan-review intents are never answered')
  assert.match(role, /butler_goal \{ action: "resume" \}/, 'role: goal recovery uses resume')
  assert.match(role, /instead\s+of sending\s+another "继续"/, 'role: no send-continue reflex in goal mode')
  assert.match(role, /NEVER resume a subagent as an independent/, 'role: subagent cold-wake rule present')
})

test('tool descriptions describe the current cold-subagent, goal and question rules', () => {
  const index = read('index.js')
  const block = (name) => {
    const start = index.indexOf(`name: '${name}'`)
    const next = index.indexOf("name: 'butler_", start + 10)
    // Join the JS string-concatenation source into the description text.
    return index.slice(start, next > start ? next : start + 4000).replace(/'\s*\+\s*'/g, '').replace(/\\'/g, "'")
  }
  assert.match(block('butler_send'), /including subagents/, 'send covers subagents explicitly')
  assert.match(block('butler_send'), /cold ROOT or ordinary target/, 'send qualifies which cold targets are resumed')
  assert.match(block('butler_set_team'), /cold SUBAGENT session is REFUSED/, 'set_team refuses cold subagents')
  assert.match(block('butler_compact'), /cold SUBAGENT is REFUSED/, 'compact refuses cold subagents')
  assert.match(block('butler_repair_tools'), /cold SUBAGENT is REFUSED/, 'repair refuses cold subagents')
  assert.match(block('butler_answer_question'), /Only ORDINARY questions/, 'answer tool limits scope')
  assert.match(block('butler_answer_question'), /approval and plan-review intents/, 'answer tool names the excluded intents')
  assert.match(block('butler_goal'), /automatic failure stop is recovered by action "resume"/, 'goal tool states the recovery path')
  assert.match(block('butler_goal'), /do not send another "继续"/, 'goal tool rejects the send-continue reflex')
  assert.match(block('butler_goal'), /control its ROOT's goal/, 'goal tool redirects subagent targets to the root')
})

test('README, locales and package metadata are in sync with the audited prompts', () => {
  const readme = read('README.md')
  assert.match(readme, /\| `firstTokenTimeoutMs` \| `300000` \|/, 'README documents the 5-minute default')
  assert.match(readme, /冷\*\*根\*\*会话 resume→切换→\*\*立即释放\*\*/, 'README set_team: only cold roots are resumed')
  assert.match(readme, /冷\*\*子代理\*\*会被拒绝并提示/, 'README set_team: cold subagents are refused')
  assert.match(readme, /冷子代理不走这条路/, 'README cold delivery points at the subagent route')
  const zh = JSON.parse(read('locale/zh.json')).meta.description
  const en = JSON.parse(read('locale/en.json')).meta.description
  assert.match(zh, /冷根会话自动 resume 后立即释放；冷子代理会被拒绝/, 'zh locale set_team wording')
  assert.match(zh, /butler_answer_question 只代答被委派的普通提问/, 'zh locale answer scope')
  assert.match(en, /a cold ROOT session is resumed then released immediately; a cold SUBAGENT is refused/, 'en locale set_team wording')
  assert.match(en, /butler_answer_question answers only ordinary questions/, 'en locale answer scope')
  assert.match(readme, /\| `crashWatch` \| `true` \|/, 'README documents crashWatch')
  assert.match(readme, /\| `crashWatchLookbackMs` \| `600000` \|/, 'README documents the lookback')
  assert.match(zh, /崩溃日志（crash-\*\.log）/, 'zh locale mentions crash watcher')
  assert.match(en, /watches the DSH Desktop crash logs/, 'en locale mentions crash watcher')
  assert.equal(JSON.parse(read('package.json')).version, '0.4.4')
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
  const body = index.slice(start, index.indexOf("name: 'butler_compact'", start))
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
  const body = index.slice(start, start + 12000)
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

// A degraded tool set is diagnosed through the registry's own public reader and
// repaired only through the paths the API actually offers (see
// .butler/evidence/tool-recovery.md §2).
test('butler_tool_diagnose reads preset diagnostics from the registry, not from guesses', () => {
  const index = read('index.js')
  const start = index.indexOf("name: 'butler_tool_diagnose'")
  assert.ok(start > 0, 'diagnose tool present')
  const body = index.slice(start, start + 6000)
  assert.match(body, /ctx\.get\('agentPresets'\)/, 'resolves the preset registry service')
  assert.match(body, /presets\.list\(\)/, 'list() is the public reader that runs diagnostic()')
  assert.match(body, /presets\.presetForSession\(/, 'names the preset each session is bound to')
  assert.match(body, /ctx\.tools\.definitions\(agent\)/, 'reads each live agent tool set')
  assert.match(body, /toolSetHealth\(names\)/, 'reuses the shared core-tool detector')
  assert.match(body, /broken/, 'surfaces the "waiting for <services>" diagnostic text')
})

test('butler_repair_tools refuses what the API cannot do and never fakes a repair', () => {
  const index = read('index.js')
  const start = index.indexOf("name: 'butler_repair_tools'")
  assert.ok(start > 0, 'repair tool present')
  const body = index.slice(start, start + 7000)
  // The only programmatic path is resume; select() and recompose() cannot work.
  assert.match(body, /ctx\.agents\.resume\(/, 'resumes from the persisted log to re-run mountPreset')
  assert.match(body, /toolRepairRefusal\(/, 'refusals come from the pure decision function')
  // ctx.agents exposes no dispose handle: a live agent must be released first.
  assert.match(body, /ctx\.agents\.get\(targetSessionId\)/, 'checks liveness before deciding')
  assert.match(body, /LIVE agent/, 'refuses a live foreign agent instead of forcing a dispose')
  assert.doesNotMatch(body, /agents\.list\(\)\.find/, 'does not invent a handle lookup that does not exist')
})

// Regression: `Session` has no `events` property (only snapshotEvents/ownEvents/
// eventAt, with `log` private), so `session.events || []` silently scanned
// nothing and every waiting card looked absent.
test('butler_answer_question builds the official answer item shape', () => {
  const index = read('index.js')
  const start = index.indexOf("name: 'butler_answer_question'")
  const body = index.slice(start, index.indexOf("name: 'butler_compact'", start))
  // AskUserQuestionAnswerItem = { id, selected: string[], custom? }
  // (dsh-user-questions/src/types.ts:73-86). A `value` field is not part of the
  // contract and leaves `selected` absent, so the card never settled even though
  // the reply was delivered (cd76755e seq=62).
  assert.match(body, /selected: \[chosen\]/, 'a listed option becomes selected')
  assert.match(body, /custom: chosen/, 'free text becomes custom')
  assert.doesNotMatch(body, /value: parts\[index\]/, 'never emits the non-existent value field')
  // Answered cards must be excluded. A queued reply reaches the log as a
  // `user/message` whose source names the call, so the scan subtracts on that
  // source kind rather than on the inbox-splice event name.
  assert.match(body, /'user-question-reply'/, 'honours the inbox reply path')
  assert.match(body, /data\.source\.callId/, 'subtracts replies not yet admitted as user/message')
})

test('butler_answer_question reads the session log through snapshotEvents()', () => {
  const index = read('index.js')
  const start = index.indexOf("name: 'butler_answer_question'")
  assert.ok(start > 0, 'answer tool present')
  const body = index.slice(start, start + 12000)
  assert.match(body, /snapshotEvents\(\)/, 'uses the public event reader')
  // Guard the actual iteration, not the explanatory comment above it.
  assert.doesNotMatch(body, /for \(const event of agent\.session\.events/,
    'never iterates the non-existent events property')
  // The current tool set admits the legacy blocking schema, whose calls the
  // projection never tracks (projection.ts:248), so the log scan is load-bearing.
  assert.match(body, /ask_user_question/, 'scans ask_user_question tool/call events')
  assert.match(body, /toolCallId/, 'matches results by toolCallId')
})

test('butler_answer_question never substitutes inbox steering for the official answerer', () => {
  const index = read('index.js')
  const start = index.indexOf("name: 'butler_answer_question'")
  const body = index.slice(start, index.indexOf("name: 'butler_compact'", start))
  assert.match(body, /service\.answer\(agent, target\.callId, \{ answers \}\) !== true/,
    'refuses if the official continued-question API does not accept the answer')
  assert.match(body, /no reply was queued/, 'explains the unsupported blocking case')
  assert.match(body, /answered: false, queued: true/, 'queue acceptance is not card settlement')
  assert.doesNotMatch(body, /answer_to_pending_question|agent\.steer\(/, 'does not inject a fallback reply')
})

// Exercise the actual registered listener with a host stub, without modifying a profile.
function questionHooks({ rules = [], defer, timeoutMs = 90000 } = {}) {
  const index = read('index.js')
  const block = index.slice(index.indexOf('  const questionWaiters ='), index.indexOf('  const scanAllLiveQuestions ='))
  const alertSource = index.slice(index.indexOf('  const questionAlertText ='), index.indexOf('  const isPendingQuestionResult ='))
  const hooks = new Map()
  const agent = { session: { id: 'target', snapshotEvents: () => [] } }
  const actor = { session: { id: 'butler' } }
  let actorId = 'butler'
  let dispose
  let afterPut
  const audit = new Map()
  const alerts = []
  const ctx = {
    agents: { get: id => id === 'butler' ? actor : id === 'target' ? agent : undefined },
    get: () => undefined,
    logger: { warn() {} },
    effect: setup => { dispose = setup() },
    on: (name, listener, options) => {
      hooks.set(name, { listener, options })
      return () => hooks.delete(name)
    },
  }
  const toolStart = index.indexOf("name: 'butler_answer_question'")
  const executeSource = index.slice(index.indexOf('async execute(args, exec)', toolStart), index.indexOf('const offCompact', toolStart))
    .replace(/\s*\}\)\)\s*$/, '')
  const { questionWaiters: waiters, execute } = runInNewContext(`${block}\n${alertSource}\n;({ questionWaiters, ${executeSource} })`, {
    ctx, AsyncLocalStorage, createQuestionWaiter, authorizedQuestionAnswer, butlerQuestionAnswer, randomUUID,
    domain: {
      table: () => ({
        async put(id, row) { audit.set(id, row); await afterPut?.() },
        async update(id, update) { audit.set(id, update(audit.get(id))) },
      }),
      global: { get: () => ({ butlerSessionId: actorId }) },
    },
    questionKey: (sessionId, callId) => `${sessionId}::${callId}`,
    queueToButler: async (fromSessionId, text, dedupeKey) => { alerts.push({ fromSessionId, text, dedupeKey }) },
    config: { questionAnswerRules: rules, questionDeferToButler: defer, questionAnswerTimeoutMs: timeoutMs },
    resolveTargetSession: async input => {
      const id = String(input)
      if (id === 'target') {
        return { requestedSessionId: id, sessionId: 'target', session: { id: 'target' }, resolvedFrom: 'full', liveAgent: agent }
      }
      throw new Error(`no session "${id}" exists in any registered workspace.`)
    },
  })
  return { hooks, waiters, agent, actor, execute, audit, alerts, dispose: () => dispose?.(),
    afterAuditWrite: fn => { afterPut = fn }, changeActor: id => { actorId = id } }
}

test('question waterfall registration honors the defer switch and keeps the config defaults', () => {
  const index = read('index.js')
  const configBlock = index.slice(index.indexOf('export const Config ='), index.indexOf('const MAX_BRIEF'))
  assert.match(configBlock, /questionDeferToButler: z\.boolean\(\)\.default\(true\)/,
    'dynamic delegation is enabled by default under the owner override')
  assert.equal(questionHooks({ rules: [], defer: false }).hooks.size, 0,
    'defer:false with no rules registers no interception')
  assert.ok(questionHooks({ rules: [], defer: true }).hooks.size > 0,
    'defer:true registers without preconfigured rules')
})

test('ordinary question waterfall uses the live tool call ID and delegates on unload', async () => {
  const questions = [{ id: 'test', question: 'Choose a color', options: [{ label: 'Blue' }] }]
  const rules = [{ sessionId: 'target', questionId: 'test', question: questions[0].question, answer: 'Blue' }]
  const { agent, hooks, waiters, dispose, alerts } = questionHooks({ rules })
  const execute = hooks.get('tools/execute').listener
  const { options, listener: request } = hooks.get('user-questions/request')
  assert.equal(options.global, true)
  assert.equal(options.prepend, true)
  const payload = { agent, questions, signal: new AbortController().signal }
  let delegated = 0
  const next = () => ++delegated
  assert.equal(await request(payload, next), 1, 'no trusted tool origin delegates')
  assert.equal(await execute({ name: 'ask_user_question', callId: 'x', agent }, () => request({ ...payload, wait: { callId: 'wrong' } }, next)), 2)
  const run = id => execute({ name: 'ask_user_question', callId: id, agent }, () => request(payload, next))
  try {
    const first = run('first')
    const second = run('second')
    const reply = { answers: [{ id: 'test', selected: ['Blue'] }] }
    assert.equal(waiters.size, 2)
    assert.equal(waiters.get('target::first').answer(reply), true)
    assert.equal(await first, reply)
    assert.equal(delegated, 2, 'successful claim does not call the UI listener')
    assert.equal(alerts.length, 0, 'a configured rule hits the fast path without waiting for an alert')
    dispose()
    assert.equal(await second, 3)
    assert.equal(waiters.size, 0)
  } finally {
    dispose()
  }
})

test('owner-rule answer is audited and cannot win after losing authority during the write', async () => {
  const questions = [{ id: 'test', question: 'Choose a color', options: [{ label: 'Blue' }, { label: 'Red' }] }]
  const h = questionHooks({ rules: [{ sessionId: 'target', questionId: 'test', question: questions[0].question, answer: 'Blue' }] })
  const run = callId => h.hooks.get('tools/execute').listener({ name: 'ask_user_question', callId, agent: h.agent },
    () => h.hooks.get('user-questions/request').listener({ agent: h.agent, questions, signal: new AbortController().signal }, () => 'UI'))
  const exec = { agent: h.actor, callId: 'actor-call', signal: new AbortController().signal }
  const args = { targetSessionId: 'target', callId: 'first', answer: 'Blue' }
  try {
    const first = run('first')
    await assert.rejects(h.execute({ ...args, answer: 'Red' }, exec), /configured option/)
    assert.equal(h.audit.size, 0)
    assert.equal((await h.execute(args, exec)).answered, true)
    assert.equal((await first).answers[0].selected[0], 'Blue')
    const [record] = h.audit.values()
    assert.equal(record.actorSessionId, 'butler')
    assert.equal(record.actorCallId, 'actor-call')
    assert.equal(record.callId, 'first')
    assert.equal(record.outcome, 'waterfall-resolved')
    assert.equal(record.answer, 'Blue')
    const second = run('second')
    h.afterAuditWrite(() => h.changeActor('new-butler'))
    await assert.rejects(h.execute({ ...args, callId: 'second' }, exec), /no answer was submitted/)
    assert.equal([...h.audit.values()][1].outcome, 'not-resolved')
    h.dispose()
    assert.equal(await second, 'UI')
  } finally {
    h.dispose()
  }
})

test('unmatched ordinary questions defer to butler, alert full shape, and accept dynamic answers', async () => {
  const questions = [{ id: 'style', header: 'Style', question: 'Pick a style', detail: 'No approval intent',
    options: [{ label: 'Terse', description: 'fewer words' }, { label: 'Verbose', description: 'more words' }],
    multiSelect: true }]
  const h = questionHooks({ rules: [], defer: true })
  const run = callId => h.hooks.get('tools/execute').listener({ name: 'ask_user_question', callId, agent: h.agent },
    () => h.hooks.get('user-questions/request').listener({ agent: h.agent, questions, signal: new AbortController().signal }, () => 'UI'))
  const exec = { agent: h.actor, callId: 'actor-call', signal: new AbortController().signal }
  try {
    const first = run('dynamic-1')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.waiters.size, 1)
    assert.equal(h.alerts.length, 1)
    assert.match(h.alerts[0].text, /dynamic-1/, 'alert names the exact callId')
    assert.match(h.alerts[0].text, /Style/, 'alert names the header')
    assert.match(h.alerts[0].text, /Pick a style/, 'alert carries the question text')
    assert.match(h.alerts[0].text, /id: style/, 'alert carries the question id')
    assert.match(h.alerts[0].text, /detail: No approval/, 'alert carries detail')
    assert.match(h.alerts[0].text, /Terse — fewer words/, 'alert carries option descriptions')
    assert.match(h.alerts[0].text, /multiSelect: true/, 'alert carries multiSelect')
    assert.match(h.alerts[0].text, /butler_answer_question/, 'alert tells the butler how to answer')
    const result = await h.execute({ targetSessionId: 'target', callId: 'dynamic-1', answer: 'Terse' }, exec)
    assert.equal(result.answered, true)
    assert.equal(result.via, 'waterfall')
    assert.deepEqual(await first, { answers: [{ id: 'style', selected: ['Terse'] }] })
    const [record] = h.audit.values()
    assert.equal(record.outcome, 'waterfall-resolved')
    assert.equal(record.answer, 'Terse')
    assert.equal(record.actorSessionId, 'butler')
    assert.equal(record.actorCallId, 'actor-call')

    const second = run('dynamic-2')
    await new Promise(resolve => setImmediate(resolve))
    const custom = await h.execute({ targetSessionId: 'target', callId: 'dynamic-2', answer: 'Use fewer words' }, exec)
    assert.equal(custom.answered, true)
    assert.deepEqual(await second, { answers: [{ id: 'style', selected: [], custom: 'Use fewer words' }] })
  } finally {
    h.dispose()
  }
})

test('approval intents never defer, and an unanswered deferral times out back to the UI', async () => {
  const approval = [{ id: 'approve', question: 'Run shell?', intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
    options: [{ label: 'Allow' }, { label: 'Deny' }] }]
  let delegated = 0
  const next = () => ++delegated
  const blocked = questionHooks({ rules: [], defer: true })
  try {
    const value = await blocked.hooks.get('tools/execute').listener(
      { name: 'ask_user_question', callId: 'approval-1', agent: blocked.agent },
      () => blocked.hooks.get('user-questions/request').listener(
        { agent: blocked.agent, questions: approval, signal: new AbortController().signal }, next))
    assert.equal(value, 1)
    assert.equal(blocked.waiters.size, 0)
    assert.equal(blocked.alerts.length, 0, 'approval cards stay in the UI flow')
    await assert.rejects(blocked.execute({ targetSessionId: 'target', callId: 'approval-1', answer: 'Allow' },
      { agent: blocked.actor, callId: 'c', signal: new AbortController().signal }), /no pending question/)
  } finally {
    blocked.dispose()
  }

  const h = questionHooks({ rules: [], defer: true, timeoutMs: 20 })
  try {
    const value = await h.hooks.get('tools/execute').listener(
      { name: 'ask_user_question', callId: 'timeout-1', agent: h.agent },
      () => h.hooks.get('user-questions/request').listener(
        { agent: h.agent, questions: approval, signal: new AbortController().signal }, next))
    // The approval request is never deferred even with no rules.
    assert.equal(value, 2)
    const ordinary = [{ id: 'pick', question: 'Pick one', options: [{ label: 'A' }] }]
    const answer = await h.hooks.get('tools/execute').listener(
      { name: 'ask_user_question', callId: 'timeout-2', agent: h.agent },
      () => h.hooks.get('user-questions/request').listener(
        { agent: h.agent, questions: ordinary, signal: new AbortController().signal }, next))
    assert.equal(answer, 3)
    assert.equal(h.waiters.size, 0)
    const delegation = [...h.audit.values()].find(row => row.callId === 'timeout-2')
    assert.equal(delegation.outcome, 'delegated-timeout')
    assert.equal(delegation.actorSessionId, undefined)
  } finally {
    h.dispose()
  }
})

test('butler_set_model checks credentials before selecting and butler_models marks missing routes', () => {
  const index = read('index.js')
  const modelsStart = index.indexOf("name: 'butler_models'")
  const modelsEnd = index.indexOf("name: 'butler_set_model'", modelsStart)
  const models = index.slice(modelsStart, modelsEnd)
  assert.match(models, /providerCredentialStatus\(/, 'models reads live credential availability')
  assert.match(models, /\[no credential/, 'models marks a provider without credentials')
  assert.match(models, /Available provider routes:/, 'models lists route availability')
  const setStart = modelsEnd
  const setEnd = index.indexOf("name: 'butler_set_team'", setStart)
  const set = index.slice(setStart, setEnd)
  assert.match(set, /const availability = await providerCredentialStatus\(provider\)/)
  assert.match(set, /switching would leave the session unable to run/)
  assert.ok(set.indexOf('providerCredentialStatus(provider)') < set.indexOf('target.model.select('),
    'credentials are checked BEFORE the model selection is committed')
  assert.match(set, /availability\.status === 'missing'/)
  assert.match(index, /await credentials\.describe\(ref\)\)\.configured/,
    'the credential probe asks only whether a reference is configured')
  assert.doesNotMatch(index, /credentials\.resolve\(|credentials\.set\(|credentials\.unset\(/,
    'butler never reads secret values or changes credentials')
  assert.match(index, /credentialFailure\(entry\.lastErrorCode, entry\.lastErrorStatus\)/,
    'butler_report classifies credential errors in health flags')
  assert.match(index, /\[credential issue\]/, 'health flags show the credential label')
})

// Exercise the real butler_set_model tool with fake LLM/credentials and an
// in-memory agent, including the subagent model-selection-policy guard.
function setModelHarness() {
  const index = read('index.js')
  const helperStart = index.indexOf('  const cwdOf = (session) => {')
  const helperEnd = index.indexOf('  const providerCredentialStatus = async (provider) => {')
  const helperBlock = index.slice(helperStart, helperEnd)
  const setStart = index.indexOf("    const offSetModel = ctx.tools.register(defineTool({")
  const setEnd = index.indexOf("    const offSetTeam = ctx.tools.register(defineTool({", setStart)
  const setBlock = index.slice(setStart, setEnd)
  const targetId = 'session-11111111-1111-1111-1111-111111111111'
  let policy
  let events = []
  let selected
  const target = {
    session: {
      id: targetId,
      header: { origin: 'subagent' },
      ownEvents: () => events,
      snapshotEvents: () => events,
    },
    model: {
      current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }),
      select: selection => { selected = selection },
    },
  }
  const ctx = {
    get: service => {
      if (service === 'llm') {
        return {
          listProviders: () => [{ id: 'zzzdeepseek' }, { id: 'deepseek-account' }],
          resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'max' }] } }),
        }
      }
      if (service === 'sessionQuery') {
        return { listSessions: async () => [{ header: { id: targetId, cwd: 'C:/ws' }, live: true, persisted: true }] }
      }
      if (service === 'workspaceRegistry') {
        return { list: () => [{ path: 'C:/ws', sessionIds: [targetId] }], archivedSessionIds: [] }
      }
      return undefined
    },
    sessionProjections: { stateOf: (_session, key) => key === 'subagentModelSelectionPolicy' ? policy : undefined },
    agents: { get: id => id === targetId ? target : undefined, list: () => [target] },
    subagents: { rootOf: candidate => candidate },
    workingDirectory: { get: () => 'C:/ws' },
    tools: { register: candidate => candidate },
    logger: { warn() {} },
  }
  const { tool } = runInNewContext(`${helperBlock}\n${setBlock}\n;({ tool: offSetModel })`, {
    ctx, defineTool: candidate => candidate, path, readFile: async () => '', writeFile: async () => {}, mkdir: async () => {},
    sessionShortId,
    resolveSessionReference, formatSessionReferenceError,
    providerCredentialStatus: async () => ({ status: 'ok', refs: [], oauth: false }),
    subagentModelSwitchProblem,
  })
  return {
    tool, targetId,
    setPolicy: value => { policy = value },
    setEvents: value => { events = value },
    selected: () => selected,
    exec: { agent: { session: { id: 'session-butler' } }, signal: new AbortController().signal },
  }
}

test('butler_set_model refuses subagent routes outside allowedModels and never selects them', async () => {
  const h = setModelHarness()
  const run = args => h.tool.execute({
    targetSessionId: h.targetId, provider: 'zzzdeepseek', model: 'deepseek-v4.1-flash-1214', reasoningEffort: 'low', ...args,
  }, h.exec)
  const policy = [
    { provider: 'qwen-token-plan-cn', model: 'qwen4-max' },
    { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
  ]
  h.setPolicy(policy)
  h.setEvents([{ type: 'subagent/descriptor', data: {
    agentProvider: 'deepseek-account', agentModel: 'deepseek-v4-pro',
  } }])
  // Route not in allowedModels: refused, model untouched.
  await assert.rejects(run({}), error => /refusing to switch to zzzdeepseek\/deepseek-v4\.1-flash-1214/.test(error.message)
    && /not in this subagent's allowedModels/.test(error.message)
    && /unresumable/.test(error.message))
  assert.equal(h.selected(), undefined, 'model.select is not called on refusal')

  // Allowed route succeeds.
  await run({ provider: 'deepseek-account', model: 'deepseek-v4-pro' })
  assert.equal(h.selected().provider, 'deepseek-account')
  assert.equal(h.selected().model, 'deepseek-v4-pro')
  assert.equal(h.selected().reasoningEffort, 'low')

  // Already-broken descriptor route (the oc2-p1 incident): any switch is refused.
  h.setEvents([{ type: 'subagent/descriptor', data: {
    agentProvider: 'zzzdeepseek', agentModel: 'deepseek-v4.1-flash-1214',
  } }])
  await assert.rejects(run({ provider: 'deepseek-account', model: 'deepseek-v4-pro' }),
    error => /resume route zzzdeepseek\/deepseek-v4\.1-flash-1214/.test(error.message)
      && /already NOT_RESUMABLE/.test(error.message)
      && /first-wins/.test(error.message))

  // The index guard must run BEFORE target.model.select.
  const index = read('index.js')
  const setStart = index.indexOf("name: 'butler_set_model'")
  const setEnd = index.indexOf("name: 'butler_set_team'", setStart)
  const set = index.slice(setStart, setEnd)
  assert.ok(set.indexOf('subagentModelSwitchProblem({') < set.indexOf('target.model.select('),
    'subagent policy guard runs before the model selection is committed')
  assert.match(set, /origin === 'subagent'/)
  assert.match(set, /subagentModelSelectionPolicy/)
})

test('providerCredentialStatus probes presence only and resolves missing, native and OAuth routes', async () => {
  const index = read('index.js')
  const block = index.slice(index.indexOf('  const providerCredentialStatus ='),
    index.indexOf('  /** Human-readable marker'))
  const namespaces = [
    { ns: 'llm-pi-ai', value: { providers: {
      'qwen-token-plan-cn': { apiKeyEnv: 'QWEN_TOKEN_PLAN_CN_API_KEY' },
    } } },
    { ns: 'llm-deepseek-api-key', value: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
  ]
  const configurable = [
    { provider: 'qwen-token-plan-cn', displayName: 'Qwen', settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'qwen-token-plan-cn'] },
    { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek-api-key', settingsPath: [] },
    { provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: 'llm-deepseek-account', settingsPath: [] },
  ]
  let configured = new Set(['QWEN_TOKEN_PLAN_CN_API_KEY'])
  const oauth = new Set()
  const checks = []
  const ctx = {
    logger: { warn() {} },
    get: service => service === 'llm' ? {
      listConfigurableProviders: () => configurable,
    } : service === 'settings' ? {
      describe: () => namespaces,
    } : service === 'credentials' ? {
      describe: async ref => {
        checks.push(ref)
        return { configured: configured.has(ref) }
      },
      describeRecord: async key => {
        checks.push(key)
        return { configured: oauth.has(key) }
      },
      resolve: async () => { throw new Error('credential value must never be read here') },
      set: async () => { throw new Error('butler must never write credentials') },
      unset: async () => { throw new Error('butler must never write credentials') },
    } : undefined,
  }
  const { providerCredentialStatus } = runInNewContext(`${block}\n;({ providerCredentialStatus })`, {
    ctx, credentialState,
  })
  assert.equal((await providerCredentialStatus('qwen-token-plan-cn')).status, 'ok')
  assert.deepEqual(checks, ['QWEN_TOKEN_PLAN_CN_API_KEY'], 'configured API-key ref is ok; only presence is queried')
  const missing = await providerCredentialStatus('deepseek-official')
  assert.deepEqual(missing, { status: 'missing', refs: ['DEEPSEEK_API_KEY'], oauth: false })
  configured = new Set([...configured, 'DEEPSEEK_API_KEY'])
  assert.equal((await providerCredentialStatus('deepseek-official')).status, 'ok',
    'after the key is configured the route is usable again')
  const accountMissing = await providerCredentialStatus('deepseek-account')
  assert.equal(accountMissing.status, 'missing')
  assert.equal(accountMissing.oauth, true)
  oauth.add('deepseek-account-platform/default')
  assert.equal((await providerCredentialStatus('deepseek-account')).status, 'ok',
    'a signed-in account credential satisfies the OAuth route')
  assert.deepEqual(checks.filter(ref => ref.includes('deepseek-account-platform')),
    ['deepseek-account-platform/default', 'deepseek-account-platform/default'])
})

// Exercise the real inspectModelErrorEvent source with a host stub. The events
// below are the exact shapes from session-1bbea007 seq 1052 and seq 1054.
function modelErrorHarness() {
  const index = read('index.js')
  const block = index.slice(index.indexOf('  const inspectModelErrorEvent ='),
    index.indexOf('  // Health sentinel: observe only;'))
  const health = new Map()
  const alerts = []
  const session = { id: 'session-1bbea007-7e73-4340-985b-7d38d440f403' }
  const agent = { options: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } }
  const ctx = {
    agents: { get: id => id === session.id ? agent : undefined },
    logger: { warn() {} },
  }
  const healthOf = issueId => {
    if (!health.has(issueId)) {
      health.set(issueId, {
        sessionId: issueId, consecutiveErrors: 0, lastError: '', lastErrorAt: 0, lastSeen: 0,
        stallAlerted: false, lastRoute: 'qwen-token-plan-cn/deepseek-v4.1-flash@high',
      })
    }
    return health.get(issueId)
  }
  const { inspectModelErrorEvent } = runInNewContext(
    `${block}\n;({ inspectModelErrorEvent })`, {
      ctx, healthOf, persistHealth: () => {},
      queueToButler: (sessionId, text) => { alerts.push({ sessionId, text }) },
      formatInterruptedTurnAlert, modelErrorFromEvent,
      formatRoute: options => `${options.provider}/${options.model}@${options.reasoningEffort}`,
      cwdOf: () => 'C:/workspace',
    })
  return { session, inspect: inspectModelErrorEvent, health, alerts }
}

test('log replay: the real seq 1052 attempt + seq 1054 turn/end PI_AI_ERROR produces an alert', () => {
  const h = modelErrorHarness()
  const id = h.session.id
  const interruptedFailure = { message: 'Upstream response stream was interrupted', code: 'PI_AI_ERROR' }
  const attemptEvent = {
    type: 'assistant/attempt',
    data: { turn: 3, step: 48, stream: [
      { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error', failure: interruptedFailure } } },
    ] },
  }
  const turnEndEvent = {
    type: 'turn/end',
    data: { turn: 3, reason: { kind: 'error', error: interruptedFailure } },
  }
  h.inspect(h.session, attemptEvent)
  assert.equal(h.alerts.length, 0, 'an attempt-level error is recorded but does not alert by itself')
  assert.equal(h.health.get(id).turnFailureCount, 1)
  assert.equal(h.health.get(id).lastErrorCode, 'PI_AI_ERROR')
  assert.ok(h.health.get(id).attemptErrorAt > 0)

  h.inspect(h.session, turnEndEvent)
  assert.equal(h.alerts.length, 1, 'turn/end reason.kind=error must produce the missing alert')
  const text = h.alerts[0].text
  assert.equal(h.alerts[0].sessionId, id)
  assert.match(text, /本轮因模型错误中断/)
  assert.match(text, /路由：qwen-token-plan-cn\/deepseek-v4\.1-flash@high/)
  assert.match(text, /错误：PI_AI_ERROR — Upstream response stream was interrupted/)
  assert.match(text, /中断回合：turn 3/)
  assert.match(text, /本轮失败：1 次/)
  assert.match(text, /建议：上游流中断/)
  assert.equal(h.health.get(id).interruptedTurnAlertedTurn, 3)
  assert.ok(h.health.get(id).alertedAt > 0, 'the failed turn arms the existing recovery notice')

  h.inspect(h.session, turnEndEvent)
  assert.equal(h.alerts.length, 1, 'the same turn is reported only once (turn-stopping + turn/end)')
  h.inspect(h.session, { ...turnEndEvent, data: { ...turnEndEvent.data, turn: 4 } })
  assert.equal(h.alerts.length, 2, 'a second failed turn alerts again')
  assert.match(h.alerts[1].text, /中断回合：turn 4/)
})

test('log replay: a bare turn/end error alerts without any attempt event and recovered attempts clear', () => {
  const h = modelErrorHarness()
  const id = h.session.id
  h.inspect(h.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'error',
    error: { message: 'The server had an error while processing your request', code: 'PI_AI_ERROR' } } } })
  assert.equal(h.alerts.length, 1, 'turn/end alone is enough to alert')
  assert.match(h.alerts[0].text, /服务端 500/)
  h.inspect(h.session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(h.alerts.length, 1, 'a non-error turn/end never alerts')

  h.inspect(h.session, { type: 'assistant/attempt', data: { turn: 5, step: 1, stream: [
    { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error',
      failure: { message: 'Upstream response stream was interrupted', code: 'PI_AI_ERROR' } } } },
  ] } })
  assert.ok(h.health.get(id).turnErrorAt > 0)
  h.inspect(h.session, { type: 'assistant/message', data: { turn: 5 } })
  assert.equal(h.health.get(id).turnErrorAt, undefined, 'a successful retry clears the in-turn error marker')
  assert.equal(h.health.get(id).attemptErrorAt, undefined)
})

test('model-error monitoring is wired to session/event and the existing turn-stopping alert', () => {
  const index = read('index.js')
  assert.match(index, /inspectQuestionEvent\(session, event\)\s*\n\s*inspectModelErrorEvent\(session, event\)/,
    'session/event listener inspects model errors for every session')
  assert.match(index, /const inspectModelErrorEvent = \(session, event\) => \{/)
  assert.match(index, /const observed = cleanTurnEnd \? undefined : modelErrorFromEvent\(event\)/)
  assert.match(index, /entry\.turnFailureCount = \(Number\(entry\.turnFailureCount\) \|\| 0\) \+ 1/,
    'attempt errors count toward the current turn')
  assert.match(index, /entry\.interruptedTurnAlertedTurn === turn/, 'turn/end dedupes per turn')
  assert.match(index, /entry\.alertedAt = now/, 'a failed turn arms the recovery notice')
  assert.match(index, /errorInterruptDue\(stoppingEntry, turnHadError, payload\.turn\)/,
    'the existing turn-stopping guard dedupes by turn')
  assert.match(index, /stoppingEntry\.interruptedTurnAlertedTurn = payload\.turn/)
  assert.match(index, /stoppingEntry\.alertedAt = alertedAt/)
  const logic = read('logic.js')
  assert.match(logic, /export function modelErrorFromEvent\(event\)/)
  assert.match(logic, /event\.type === 'turn\/end'/)
  assert.match(logic, /const chunk = stream\[index\]\?\.chunk/)
  assert.match(logic, /export function piAiErrorAdvice\(/)
})

test('butler registers butler:conventions on the global prompt layer for every agent', () => {
  const index = read('index.js')
  const start = index.indexOf('  // Global tool-use convention.')
  const end = index.indexOf('  // Butler role section lifecycle')
  assert.ok(start > 0 && end > start, 'global convention block present')
  const block = index.slice(start, end)
  assert.match(block, /ctx\.effect\(\(\) => ctx\.systemPrompt\.section\(\{/,
    'registered via the unscoped plugin context, not an agent context')
  assert.match(block, /name: TOOL_CONVENTIONS_SECTION\.name/)
  assert.match(block, /order: TOOL_CONVENTIONS_SECTION\.order/)
  assert.match(block, /text: TOOL_CONVENTIONS_SECTION\.text/)
  assert.doesNotMatch(block, /agent\.ctx/, 'the convention is not limited to one agent')
  assert.match(index, /TOOL_CONVENTIONS_SECTION,[\s\S]{0,600}from '\.\/logic\.js'/)
  // The butler role stays per-agent and unchanged.
  assert.match(index, /agent\.ctx\.systemPrompt\.section\(\{\s*name: 'butler:role',\s*order: 9300,/)
  const logic = read('logic.js')
  assert.match(logic, /name: 'butler:conventions'/)
  assert.match(logic, /order: 9200/)
  assert.match(logic, /只用于联网浏览/)
  const zh = JSON.parse(read('locale/zh.json')).meta.description
  const en = JSON.parse(read('locale/en.json')).meta.description
  assert.match(zh, /全局工具使用约定/)
  assert.match(en, /global tool-use convention/i)
  assert.doesNotMatch(zh, /handover|project_plan|plan_write/, 'locale no longer advertises removed features')
  assert.doesNotMatch(en, /handover|project_plan|plan_write/, 'locale no longer advertises removed features')
  assert.match(read('README.md'), /## 全局工具使用约定/)
})

// Exercise the real butler_goal tool source against a fake GoalService that
// follows the installed dsh-goal contract (live agent only, exact CAS ref,
// phase transitions, GoalError codes).
function goalHarness() {
  const index = read('index.js')
  const start = index.indexOf('    const summarizeGoal = (goal) => (')
  const end = index.indexOf('    return () => {', start)
  const block = index.slice(start, end)
  const audits = []
  const agents = new Map()
  const calls = []
  const state = new Map()
  let nextId = 0
  const fail = (code, message) => {
    const error = new Error(message)
    error.code = code
    return error
  }
  const goalOf = agent => state.get(agent)
  const checkRef = (agent, ref) => {
    const current = goalOf(agent)
    if (!current) throw fail('GOAL_NOT_FOUND', 'no current goal')
    if (current.id !== ref.id || current.revision !== ref.revision) {
      throw fail('GOAL_STALE_REVISION', `stale goal ref "${ref.id}" revision ${ref.revision}`)
    }
    return current
  }
  const transition = (agent, ref, operation, allowed, phase, activation, blockedReason) => {
    const current = checkRef(agent, ref)
    if (!allowed.includes(current.phase)) {
      throw fail('GOAL_INVALID_TRANSITION', `cannot ${operation} goal "${current.id}" from phase "${current.phase}"`)
    }
    const { blockedReason: _oldReason, ...rest } = current
    const view = { ...rest, revision: current.revision + 1, phase, activation, updatedAt: current.updatedAt + 1,
      ...(blockedReason === undefined ? {} : { blockedReason }) }
    state.set(agent, view)
    return view
  }
  const goals = {
    get(agent) { calls.push(['get']); return goalOf(agent) },
    create(agent, request) {
      calls.push(['create', request])
      const current = goalOf(agent)
      if (current && current.phase !== 'complete') {
        throw fail('GOAL_ALREADY_EXISTS', `goal "${current.id}" already exists with phase "${current.phase}"`)
      }
      if (typeof request?.objective !== 'string' || request.objective.trim().length === 0) {
        throw fail('GOAL_INVALID_OBJECTIVE', 'goal objective must be a non-empty string')
      }
      const view = {
        id: `goal-${++nextId}`, revision: 1, objective: request.objective.trim(), phase: 'active',
        maxGoalRounds: request.maxGoalRounds ?? 256, roundsStarted: 0, createdAt: 1, updatedAt: 1, activation: 'armed',
      }
      state.set(agent, view)
      return view
    },
    edit(agent, ref, request) {
      calls.push(['edit', ref, request])
      const current = checkRef(agent, ref)
      if (request.objective === undefined && request.maxGoalRounds === undefined) {
        throw fail('GOAL_INVALID_EDIT', 'goal edit requires objective and/or maxGoalRounds')
      }
      const view = { ...current, revision: current.revision + 1, updatedAt: current.updatedAt + 1,
        ...(request.objective === undefined ? {} : { objective: request.objective.trim() }),
        ...(request.maxGoalRounds === undefined ? {} : { maxGoalRounds: request.maxGoalRounds }) }
      state.set(agent, view)
      return view
    },
    pause(agent, ref) {
      calls.push(['pause', ref])
      return transition(agent, ref, 'pause', ['active'], 'paused', 'disarmed')
    },
    resume(agent, ref) {
      calls.push(['resume', ref])
      return transition(agent, ref, 'resume', ['active', 'paused', 'blocked'], 'active', 'armed')
    },
    complete(agent, ref) {
      calls.push(['complete', ref])
      return transition(agent, ref, 'complete', ['active', 'paused', 'blocked'], 'complete', 'disarmed')
    },
    block(agent, ref, reason) {
      calls.push(['block', ref, reason])
      if (typeof reason?.code !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(reason.code)
        || typeof reason?.message !== 'string' || reason.message.trim().length === 0) {
        throw fail('GOAL_INVALID_BLOCK_REASON', 'goal block reason requires a lower-kebab-case code and a non-empty message')
      }
      return transition(agent, ref, 'block', ['active'], 'blocked', 'disarmed', { code: reason.code, message: reason.message.trim() })
    },
  }
  const ctx = {
    get: service => service === 'goals' ? goals : undefined,
    agents: { get: id => agents.get(id) },
    tools: { register: tool => tool },
    logger: { warn() {} },
  }
  const goalAudit = { put: async (id, row) => { audits.push(row) } }
  const { tool } = runInNewContext(`${block}\n;({ tool: offGoal })`, {
    ctx, goalAudit, defineTool: tool => tool, randomUUID: () => `audit-${audits.length}`,
    isSubagentSessionHeader,
    resolveTargetSession: async input => {
      const id = String(input)
      const known = agents.get(id) ?? (id === 'session-cold' ? { session: { id } } : undefined)
      if (!known) throw new Error(`no session "${id}" exists in any registered workspace.`)
      return { requestedSessionId: id, sessionId: id, session: { id }, resolvedFrom: 'full', liveAgent: agents.get(id) }
    },
  })
  return { tool, audits, agents, calls, goals }
}

test('butler_goal create/get/edit/pause/resume/block/complete with audits', async () => {
  const h = goalHarness()
  const target = { session: { id: 'session-target' } }
  h.agents.set('session-target', target)
  const exec = { agent: { session: { id: 'session-butler' } } }
  const run = args => h.tool.execute({ targetSessionId: 'session-target', ...args }, exec)

  const empty = await run({ action: 'get' })
  assert.equal(empty.sessionId, 'session-target')
  assert.equal(empty.exists, false)
  const created = await run({ action: 'create', objective: '测试目标', maxGoalRounds: 3 })
  assert.equal(created.sessionId, 'session-target')
  assert.equal(created.exists, true)
  assert.equal(created.goal.phase, 'active')
  assert.equal(created.goal.objective, '测试目标')
  assert.equal(created.goal.maxGoalRounds, 3)
  assert.equal(created.goal.revision, 1)
  assert.equal(created.goal.activation, 'armed')
  const goalId = created.goal.id

  const read = await run({ action: 'get' })
  assert.equal(read.exists, true)
  assert.equal(read.goal.id, goalId)
  assert.equal(read.goal.phase, 'active')

  const paused = await run({ action: 'pause' })
  assert.equal(paused.goal.phase, 'paused')
  assert.equal(paused.goal.revision, 2)
  assert.equal(paused.goal.activation, 'disarmed')
  const resumed = await run({ action: 'resume' })
  assert.equal(resumed.goal.phase, 'active')
  assert.equal(resumed.goal.revision, 3)
  assert.equal(resumed.goal.activation, 'armed')
  const edited = await run({ action: 'edit', objective: '新目标', maxGoalRounds: 5 })
  assert.equal(edited.goal.objective, '新目标')
  assert.equal(edited.goal.maxGoalRounds, 5)
  assert.equal(edited.goal.revision, 4)
  const blocked = await run({ action: 'block' })
  assert.equal(blocked.goal.phase, 'blocked')
  assert.equal(blocked.goal.blockedReason.code, 'blocked-by-butler')
  assert.equal(blocked.goal.blockedReason.message, 'Blocked by the registered butler')
  const unblocked = await run({ action: 'resume' })
  assert.equal(unblocked.goal.phase, 'active')
  assert.equal(unblocked.goal.blockedReason, undefined)
  const completed = await run({ action: 'complete' })
  assert.equal(completed.goal.phase, 'complete')
  assert.equal(completed.goal.activation, 'disarmed')

  assert.deepEqual(h.audits.map(row => row.action),
    ['create', 'pause', 'resume', 'edit', 'block', 'resume', 'complete'])
  assert.equal(h.audits.every(row => row.targetSessionId === 'session-target'), true)
  assert.equal(h.audits.every(row => row.actorSessionId === 'session-butler'), true)
  assert.equal(h.audits.every(row => row.goalId === goalId), true)
  assert.equal(h.audits[0].beforePhase, undefined)
  assert.equal(h.audits[0].afterPhase, 'active')
  assert.equal(h.audits[1].beforePhase, 'active')
  assert.equal(h.audits[1].afterPhase, 'paused')
  assert.equal(h.audits[1].beforeRevision, 1)
  assert.equal(h.audits[1].afterRevision, 2)
  assert.ok(h.audits.every(row => typeof row.at === 'number'))

  // Caller-provided valid block reason is passed through unchanged.
  const second = await run({ action: 'create', objective: '第二个目标' })
  assert.equal(second.goal.phase, 'active')
  assert.equal(second.goal.id === goalId, false)
  const customBlocked = await run({ action: 'block',
    blockedReason: { code: 'waiting-for-user', message: 'Need the owner key' } })
  assert.equal(customBlocked.goal.blockedReason.code, 'waiting-for-user')
  assert.equal(customBlocked.goal.blockedReason.message, 'Need the owner key')
})

test('butler_goal propagates GOAL_NOT_FOUND / GOAL_ALREADY_EXISTS and refuses cold targets', async () => {
  const h = goalHarness()
  const target = { session: { id: 'session-target' } }
  h.agents.set('session-target', target)
  const exec = { agent: { session: { id: 'session-butler' } } }
  const run = (args, execArg = exec) => h.tool.execute({ targetSessionId: 'session-target', ...args }, execArg)

  const expectCode = async (promise, code) => {
    await assert.rejects(promise, error => {
      assert.equal(error.code, code)
      assert.match(error.message, new RegExp(code))
      return true
    })
  }
  await expectCode(run({ action: 'pause' }), 'GOAL_NOT_FOUND')
  await run({ action: 'create', objective: 'X' })
  await expectCode(run({ action: 'create', objective: 'Y' }), 'GOAL_ALREADY_EXISTS')
  await expectCode(run({ action: 'block', blockedReason: { code: 'BAD_CODE', message: 'x' } }), 'GOAL_INVALID_BLOCK_REASON')
  // edit with no fields reaches the official GOAL_INVALID_EDIT error.
  await expectCode(run({ action: 'edit' }), 'GOAL_INVALID_EDIT')
  assert.equal(h.audits.length, 1, 'failed mutations write no success audit')

  // Cold target: clear error and butler_send hint; never auto-resume.
  await assert.rejects(
    h.tool.execute({ targetSessionId: 'session-cold', action: 'get' }, exec),
    error => /not live/.test(error.message) && /butler_send/.test(error.message),
  )
  await assert.rejects(
    h.tool.execute({ targetSessionId: 'session-cold', action: 'pause' }, exec),
    error => /not live/.test(error.message) && /never resumes a cold session/.test(error.message),
  )
  assert.deepEqual(h.calls.filter(call => call[0] === 'get').length >= 2, true)
})

test('butler_goal is guard restricted to the registered butler and refuses missing goals cleanly', async () => {
  const index = read('index.js')
  const start = index.indexOf("name: 'butler_goal'")
  assert.ok(start > 0, 'butler_goal tool present')
  const body = index.slice(start, start + 9000)
  assert.match(body, /Restricted to the registered butler session/)
  assert.match(body, /butler_send/)
  assert.match(body, /never auto-resumes a session/)
  assert.match(body, /GOAL_ALREADY_EXISTS/)
  assert.match(body, /blockedReason defaults to/)
  assert.match(index, /!BUTLER_TOOL_NAMES\.includes\(exec\.name\)/)
  assert.match(index, /offGoal\(\)/)
})

// Exercise the real butler_send tool + real session resolver against a fake
// session corpus and in-memory outbox (never touches the real outbox).
function sendHarness() {
  const index = read('index.js')
  const helperStart = index.indexOf('  const cwdOf = (session) => {')
  const helperEnd = index.indexOf('  const providerCredentialStatus = async (provider) => {')
  const helperBlock = index.slice(helperStart, helperEnd)
  const sendStart = index.indexOf('    const offSend = ctx.tools.register(defineTool({')
  const sendEnd = index.indexOf('    const offModels = ctx.tools.register(defineTool({', sendStart)
  const sendBlock = index.slice(sendStart, sendEnd)
  const liveId = 'session-1bbea007-7e73-4340-985b-7d38d440f403'
  const liveAgent = { session: { id: liveId }, status: 'idle' }
  const records = [
    { header: { id: 'session-a1824596-52d1-4b26-8be8-d4f837d46098', cwd: 'E:\\valorant source' }, live: false, persisted: true },
    { header: { id: 'session-a1824596-aaaa-4b26-8be8-d4f837d46099', cwd: 'E:\\other' }, live: false, persisted: true },
    { header: { id: liveId, cwd: 'C:\\ws' }, live: true, persisted: true },
  ]
  const outboxMap = new Map()
  const outbox = {
    put: async (id, record) => { outboxMap.set(id, record) },
    get: key => outboxMap.get(key),
    keys: () => [...outboxMap.keys()],
  }
  const ctx = {
    get: service => {
      if (service === 'sessionQuery') return { listSessions: async () => records }
      if (service === 'sessionTitle') return { get: () => ({ title: '测试会话' }) }
      if (service === 'workspaceRegistry') {
        return { list: () => [{ path: 'C:\\ws', sessionIds: [liveId] }], archivedSessionIds: [] }
      }
      return undefined
    },
    agents: { get: id => id === liveId ? liveAgent : undefined, list: () => [liveAgent] },
    workingDirectory: { get: () => 'C:\\ws' },
    logger: { warn() {} },
    tools: { register: candidate => candidate },
    subagents: { rootOf: candidate => candidate },
  }
  let nextId = 0
  const { tool } = runInNewContext(`${helperBlock}\n${sendBlock}\n;({ tool: offSend })`, {
    ctx, outbox, defineTool: candidate => candidate, randomUUID: () => `msg-${++nextId}`,
    MAX_BRIEF: 8000, path, readFile: async () => { throw new Error('ENOENT') },
    writeFile: async () => {}, mkdir: async () => {},
    sessionShortId, isSubagentSessionHeader,
    resolveSessionReference, formatSessionReferenceError,
  })
  return { tool, outboxMap, outbox, liveId }
}

test('butler_send rejects unknown/ambiguous ids before queueing and resolves short prefixes', async () => {
  const h = sendHarness()
  const exec = { agent: { session: { id: 'session-butler' } }, signal: new AbortController().signal }
  const run = args => h.tool.execute({ text: 'brief text', ...args }, exec)

  // Unknown guessed id: immediate error with the real candidate, nothing queued.
  await assert.rejects(
    run({ targetSessionId: 'session-a1824596-0ffe-4f4a-9d34-1c2e2a6a4b16' }),
    error => /^no session "session-a1824596-0ffe-4f4a-9d34-1c2e2a6a4b16" exists in any registered workspace\./.test(error.message)
      && /Did you mean:/.test(error.message)
      && error.message.includes('session-a1824596-52d1-4b26-8be8-d4f837d46098  (E:\\valorant source)'))
  assert.equal(h.outboxMap.size, 0, 'an unknown id never enters the outbox')

  // Ambiguous 8-char prefix: lists both candidates, still nothing queued.
  await assert.rejects(
    run({ targetSessionId: 'a1824596' }),
    error => /ambiguous session id "a1824596" matches 2 sessions:/.test(error.message)
      && /a1824596-52d1-4b26-8be8-d4f837d46098/.test(error.message)
      && /a1824596-aaaa-4b26-8be8-d4f837d46099/.test(error.message))
  assert.equal(h.outboxMap.size, 0, 'an ambiguous prefix never enters the outbox')

  const COLD_DELIVERY = 'queued — butler is resuming the cold target now; the brief enters its context at the target\'s next step boundary and is marked consumed only when that turn completes. NOT consumed yet.'
  const LIVE_DELIVERY = 'queued — the brief enters the target\'s context at its next step boundary and is marked consumed only when that turn completes. NOT consumed yet.'

  // Unique prefix to a cold persisted session: full id echoed, active-resume wording.
  const cold = await run({ targetSessionId: 'a1824596-52d1' })
  assert.equal(cold.targetSessionId, 'session-a1824596-52d1-4b26-8be8-d4f837d46098')
  assert.equal(cold.requestedTargetSessionId, 'a1824596-52d1')
  assert.equal(cold.delivery, COLD_DELIVERY)
  assert.doesNotMatch(cold.delivery, /opened or warmed/)
  assert.equal(h.tool.output.render({}, cold)[0].text,
    'queued for session-a1824596-52d1-4b26-8be8-d4f837d46098 (resolved from a1824596-52d1) — '
      + COLD_DELIVERY.slice('queued — '.length),
    'short prefix render keeps the resolved explanation and the active-resume body')
  const coldRecord = h.outboxMap.get(cold.messageId)
  assert.equal(coldRecord.targetSessionId, 'session-a1824596-52d1-4b26-8be8-d4f837d46098')
  assert.equal(coldRecord.targetInput, 'a1824596-52d1')
  assert.equal(coldRecord.status, 'pending')

  // Full cold id: no resolved prefix, exact cold wording.
  const coldFull = await run({ targetSessionId: 'session-a1824596-52d1-4b26-8be8-d4f837d46098' })
  assert.equal(coldFull.targetSessionId, 'session-a1824596-52d1-4b26-8be8-d4f837d46098')
  assert.equal(coldFull.requestedTargetSessionId, undefined)
  assert.equal(coldFull.delivery, COLD_DELIVERY)
  assert.equal(h.tool.output.render({}, coldFull)[0].text, COLD_DELIVERY)

  // Short id for the live session: resolves to the full id, live wording with resolved prefix.
  const liveShort = h.liveId.slice('session-'.length, 'session-'.length + 8)
  const live = await run({ targetSessionId: liveShort })
  assert.equal(live.targetSessionId, h.liveId)
  assert.equal(live.requestedTargetSessionId, liveShort)
  assert.equal(live.delivery, LIVE_DELIVERY)
  assert.equal(h.tool.output.render({}, live)[0].text,
    `queued for ${h.liveId} (resolved from ${liveShort}) — ${LIVE_DELIVERY.slice('queued — '.length)}`)

  // Full correct id still works unchanged: exact live wording, no resolved prefix.
  const full = await run({ targetSessionId: h.liveId })
  assert.equal(full.targetSessionId, h.liveId)
  assert.equal(full.requestedTargetSessionId, undefined)
  assert.equal(full.delivery, LIVE_DELIVERY)
  assert.equal(h.tool.output.render({}, full)[0].text, LIVE_DELIVERY)
  assert.equal(h.outboxMap.size, 4)
})

// Exercise the delivered-vs-consumed lifecycle helpers with an in-memory outbox.
function briefLifecycleHarness() {
  const index = read('index.js')
  const start = index.indexOf('  const briefTurnEndAt = new Map()')
  const end = index.indexOf('  // Cold-target waking:', start)
  const block = index.slice(start, end)
  const rows = new Map()
  const outbox = {
    keys: () => [...rows.keys()],
    get: key => rows.get(key),
    update: async (key, fn) => {
      const current = rows.get(key)
      if (current !== undefined) rows.set(key, fn(current))
    },
  }
  const ctx = { logger: { warn() {} } }
  const helpers = runInNewContext(
    `${block}\n;({ inspectBriefTurnEvent, requeueDelivered, markDeliveredConsumed, archiveDeliveredBacklog })`,
    { outbox, ctx, MAX_ATTEMPTS: 3 })
  return { ...helpers, rows, outbox }
}

test('a completed turn consumes delivered briefs; an aborted/disposed turn requeues them', async () => {
  const h = briefLifecycleHarness()
  h.rows.set('msg-1', { id: 'msg-1', targetSessionId: 'session-t', status: 'delivered', deliveredAt: 1000, attempts: 1 })
  h.rows.set('msg-2', { id: 'msg-2', targetSessionId: 'session-t', status: 'delivered', deliveredAt: 1600, attempts: 1 })
  const session = { id: 'session-t' }
  // First completed turn consumes msg-1 (delivered after the previous bound).
  await h.markDeliveredConsumed('session-t', 0, 1500)
  assert.equal(h.rows.get('msg-1').consumedAt, 1500)
  // msg-2 was delivered after that turn and its turn aborts (disposed): requeued.
  await h.requeueDelivered('session-t', 'turn aborted (disposed) before the brief completed', 1500)
  assert.equal(h.rows.get('msg-2').status, 'pending')
  assert.match(h.rows.get('msg-2').requeueReason, /disposed/)
  assert.equal(h.rows.get('msg-1').status, 'delivered', 'already-consumed brief is not requeued')
  // A disposed session requeues every delivered-but-unconsumed brief even without a window.
  h.rows.set('msg-3', { id: 'msg-3', targetSessionId: 'session-t', status: 'delivered', deliveredAt: 2000, attempts: 1 })
  await h.requeueDelivered('session-t', 'session was disposed while delivered briefs were unconsumed')
  assert.equal(h.rows.get('msg-3').status, 'pending')
  // Event dispatch itself: completed turn marks delivered messages consumed.
  h.rows.set('msg-4', { id: 'msg-4', targetSessionId: 'session-t', status: 'delivered', deliveredAt: 3000, attempts: 1 })
  h.inspectBriefTurnEvent(session, { type: 'turn/end', time: 3500, data: { reason: { kind: 'completed' } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.rows.get('msg-4').consumedAt, 3500)
  // Attempts exhausted: requeue converts to a readable failed record.
  h.rows.set('msg-5', { id: 'msg-5', targetSessionId: 'session-t', status: 'delivered', deliveredAt: 4000, attempts: 3 })
  await h.requeueDelivered('session-t', 'session was disposed while delivered briefs were unconsumed')
  assert.equal(h.rows.get('msg-5').status, 'failed')
  assert.equal(h.rows.get('msg-5').failureReason, 'delivery lost when session went cold')
  // Startup backlog cleanup: delivered-but-unconsumed rows are archived, NEVER re-sent.
  h.rows.set('msg-6', { id: 'msg-6', targetSessionId: 'session-t', status: 'delivered',
    deliveredAt: 5000, attempts: 1 })
  h.rows.set('msg-7', { id: 'msg-7', targetSessionId: 'session-t', status: 'delivered',
    deliveredAt: 5100, attempts: 1 })
  h.rows.set('msg-8', { id: 'msg-8', targetSessionId: 'session-t', status: 'delivered',
    deliveredAt: 5200, attempts: 1, consumedAt: 5300 })
  h.rows.set('msg-9', { id: 'msg-9', targetSessionId: 'session-t', status: 'pending', attempts: 1 })
  await h.archiveDeliveredBacklog()
  for (const id of ['msg-6', 'msg-7']) {
    assert.equal(h.rows.get(id).status, 'canceled', `${id} is archived, not pending`)
    assert.match(h.rows.get(id).archivedReason, /never re-sent/)
    assert.ok(Number.isFinite(h.rows.get(id).archivedAt))
    assert.notEqual(h.rows.get(id).status, 'pending')
  }
  assert.equal(h.rows.get('msg-8').status, 'delivered', 'already-consumed row is left alone')
  assert.equal(h.rows.get('msg-9').status, 'pending', 'genuinely pending row is left alone')
  // Idempotent: a second cleanup is a no-op (no duplicate archive mutation).
  const before = h.rows.get('msg-6')
  await h.archiveDeliveredBacklog()
  assert.equal(h.rows.get('msg-6'), before)
})

test('brief lifecycle hooks are wired and cold delivery failures are readable', () => {
  const index = read('index.js')
  assert.match(index, /inspectBriefTurnEvent\(session, event\)/)
  assert.match(index, /ctx\.on\('session\/disposed'/)
  assert.match(index, /requeueDelivered\(payload\.agent\.session\.id, 'session was disposed while delivered briefs were unconsumed'\)/)
  assert.match(index, /failureReason = unknownSession \? 'unknown session id' : 'cold target resume failed'/)
  assert.match(index, /SessionPersistenceNotFoundError/)
  assert.match(index, /earlierPending/)
  assert.match(index, /archiveDeliveredBacklog\(\)/)
  assert.match(index, /if \(message\.status === 'canceled'\) \{[\s\S]{0,200}RETENTION_MS[\s\S]{0,120}outbox\.delete/,
    'archived backlog rows expire through the same retention cleanup')
  assert.match(index, /status: 'canceled',\s*archivedAt: Date\.now\(\)/)
  assert.doesNotMatch(index, /requeueUnconfirmedOnRestart/)
  assert.doesNotMatch(index, /lifecycleTracked/)
  assert.match(index, /NOT consumed yet/)
  assert.match(index, /butler is resuming the cold target now/)
  assert.match(index, /the butler actively resumes cold targets \(load only, no turn\) to deliver them/)
  assert.doesNotMatch(index, /opened or warmed/)
  assert.doesNotMatch(index, /after it is opened/)
})

// Exercise the real cold-session collector with fake official services and an
// in-memory projection-cache fallback (never touches the real filesystem).
function coldSessionHarness(now = 1_800_000_000_000) {
  const index = read('index.js')
  const start = index.indexOf('  const collectColdSessionEntries = async (signal) => {')
  const end = index.indexOf('  const providerCredentialStatus = async (provider) => {', start)
  const block = index.slice(start, end)
  const ids = {
    a: 'session-aaaa1111-0000-0000-0000-000000000001',
    b: 'session-bbbb2222-0000-0000-0000-000000000002',
    c: 'session-cccc3333-0000-0000-0000-000000000003',
    d: 'session-dddd4444-0000-0000-0000-000000000004',
    e: 'session-eeee5555-0000-0000-0000-000000000005',
    live: 'session-11111111-0000-0000-0000-000000000006',
    sub: 'session-ffff6666-0000-0000-0000-000000000007',
  }
  const records = [
    { header: { id: ids.a, cwd: 'C:\\ws\\default-workspace', createdAt: now - 10_000 }, live: false, persisted: true },
    { header: { id: ids.b, cwd: 'E:\\valorant source', createdAt: now - 20_000 }, live: false, persisted: true },
    { header: { id: ids.c, cwd: 'C:\\ws', createdAt: now - 30_000 }, live: false, persisted: true },
    { header: { id: ids.d, cwd: 'C:\\ws', createdAt: now - 40_000 }, live: false, persisted: true },
    { header: { id: ids.e, cwd: 'C:\\ws', createdAt: now - 50_000 }, live: false, persisted: true },
    { header: { id: ids.live, cwd: 'C:\\ws', createdAt: now - 60_000 }, live: true, persisted: true },
    { header: { id: ids.sub, cwd: 'C:\\ws', createdAt: now - 70_000, origin: 'subagent' }, live: false, persisted: true },
  ]
  const summaries = [
    { sessionId: ids.a, cwd: 'C:\\ws\\default-workspace', updatedAt: now - 60_000,
      projections: { kind: 'cached', asOfSeq: 1, values: { title: { title: 'Project A' } } } },
    { sessionId: ids.b, updatedAt: now - 120_000, projections: { kind: 'cached', asOfSeq: 1, values: {} } },
    { sessionId: ids.c, updatedAt: now - 180_000 },
    { sessionId: ids.d, updatedAt: now - 240_000 },
    { sessionId: ids.e, updatedAt: now - 300_000,
      projections: { kind: 'cached', asOfSeq: 1, values: { title: { title: 'Archived E' } } } },
  ]
  const ctx = {
    get: service => {
      if (service === 'sessionQuery') {
        return {
          listSessions: async () => records,
          readTitleSnapshots: async missing => missing.map(id => id === ids.b
            ? { sessionId: id, status: 'fulfilled', value: { title: { title: 'Project B' } } }
            : { sessionId: id, status: 'fulfilled', value: {} }),
        }
      }
      if (service === 'workspaceRegistry') return { archivedSessionIds: [ids.e] }
      if (service === 'sessionController') return { list: async () => ({ items: summaries }) }
      return undefined
    },
    agents: { list: () => [{ session: { id: ids.live } }] },
    logger: { warn() {} },
  }
  const readFile = async target => {
    if (target.includes(ids.c)) {
      return JSON.stringify({ record: { rows: { title: { val: { title: 'Project C' } } } } })
    }
    const error = new Error('ENOENT')
    error.code = 'ENOENT'
    throw error
  }
  const { collectColdSessionEntries } = runInNewContext(`${block}\n;({ collectColdSessionEntries })`, {
    ctx, path, homedir: () => 'C:/home', readFile,
    sessionTitleFromSummary, sessionTitleText,
  })
  return { collectColdSessionEntries, ids, now }
}

test('cold sessions take titles from summary projections, then title snapshots, then projcache', async () => {
  const h = coldSessionHarness()
  const entries = await h.collectColdSessionEntries(new AbortController().signal)
  assert.deepEqual(entries.map(entry => entry.id), [h.ids.a, h.ids.b, h.ids.c, h.ids.d, h.ids.e],
    'live and subagent sessions are excluded; archived is passed through for the row helper to filter')
  assert.equal(entries.find(entry => entry.id === h.ids.a).title, 'Project A',
    'title comes from summary.projections.values.title, not summary.title')
  assert.equal(entries.find(entry => entry.id === h.ids.b).title, 'Project B',
    'fallback to official sessionQuery.readTitleSnapshots')
  assert.equal(entries.find(entry => entry.id === h.ids.c).title, 'Project C',
    'final fallback reads the projection cache')
  assert.equal(entries.find(entry => entry.id === h.ids.d).title, undefined,
    'a genuinely titleless session stays undefined for buildColdSessionRows')
  assert.equal(entries.find(entry => entry.id === h.ids.e).archived, true)
  const view = buildColdSessionRows(entries, { now: h.now })
  assert.equal(view.total, 4, 'archived excluded from the cold section')
  assert.deepEqual(view.rows.map(row => row.title).sort(), ['(untitled)', 'Project A', 'Project B', 'Project C'])
  assert.equal(view.rows.some(row => row.id === h.ids.e), false)
})

test('cold-session helper is read-only, archived-excluding and truncated', () => {
  const index = read('index.js')
  const helperStart = index.indexOf('  const collectColdSessionEntries = async (signal) => {')
  const helperEnd = index.indexOf('  const providerCredentialStatus = async (provider) => {', helperStart)
  assert.ok(helperStart > 0 && helperEnd > helperStart, 'cold collector present')
  const helper = index.slice(helperStart, helperEnd)
  assert.match(helper, /ctx\.get\('sessionQuery'\)/, 'uses official sessionQuery')
  assert.match(helper, /await query\.listSessions\(signal\)/, 'calls listSessions directly')
  assert.match(helper, /await query\.readTitleSnapshots\(missing, signal\)/, 'official title-snapshot fallback')
  assert.match(helper, /sessionTitleFromSummary\(/, 'extracts title from summary projections')
  assert.match(helper, /session_projcache/, 'projection cache is the final fallback only')
  assert.match(helper, /ctx\.get\('workspaceRegistry'\)\?\.archivedSessionIds/, 'excludes archivedSessionIds from the registry')
  assert.match(helper, /controller\.list\(\{\}, signal\)/, 'uses official summaries for title and last activity')
  assert.doesNotMatch(helper, /workspace\.json|agents\.resume|observeSession|readSessionMarkdown/,
    'cold listing must not read workspace.json, resume/wake agents, or open session files')
  const reportStart = index.indexOf("name: 'butler_report'")
  const reportBlock = index.slice(reportStart, index.indexOf("name: 'butler_send'", reportStart))
  assert.match(reportBlock, /collectColdSessionEntries\(signal\)/)
  assert.match(reportBlock, /buildColdSessionRows\(entries/, 'filters/sorts/truncates via the tested pure helper')
  assert.match(reportBlock, /if \(cold\.total > 0\) \{/, 'omits the section when no cold sessions remain')
  assert.match(reportBlock, /## Cold sessions \(\$\{cold\.total\}\)/)
  assert.match(reportBlock, /\.\.\. and \$\{cold\.omitted\} more/)
})

test('butler_report and the plugin no longer carry any handover or plan-keeper surface', () => {
  const index = read('index.js')
  const logic = read('logic.js')
  const readme = read('README.md')
  assert.doesNotMatch(index, /handover/i, 'no handover code or text in the entry')
  assert.doesNotMatch(index, /project_plan|plan_keeper/i, 'no plan-keeper integration in the entry')
  assert.doesNotMatch(logic, /handover|project_plan|plan_keeper/i, 'no handover/plan helpers in logic.js')
  assert.doesNotMatch(readme, /handover|project_plan|plan_keeper/i, 'README no longer advertises them')
  const reportStart = index.indexOf("name: 'butler_report'")
  const reportBlock = index.slice(reportStart, index.indexOf("name: 'butler_send'", reportStart))
  assert.doesNotMatch(reportBlock, /## Projects/, 'the Projects section is gone')
  assert.doesNotMatch(reportBlock, /handover:/, 'the per-session handover line is gone')
  assert.match(reportBlock, /## Live sessions/)
  assert.match(reportBlock, /## Cold sessions/)
})

test('the stuck alert is deduped per (session, turn) and defaults to five minutes', () => {
  const index = read('index.js')
  const logic = read('logic.js')
  assert.match(index, /firstTokenTimeoutMs: z\.number\(\)\.min\(1000\)\.default\(300000\)/,
    '5-minute default threshold')
  assert.match(index, /const stuckAlertedTurns = new Map\(\)/, 'turn map lives outside the request window')
  assert.match(index, /stuckAlertAlreadyRaised\(stuckAlertedTurns, sessionId, turn\)/)
  // The entry is written only AFTER the alert is queued.
  assert.match(index, /await queueToButler\(sessionId, formatStuckAlert\(\{[\s\S]{0,600}?\)\)\s*\n\s*if \(turn !== undefined\) stuckAlertedTurns\.set\(sessionId, turn\)/)
  assert.match(index, /offs\.push\(ctx\.on\('session\/disposed', \(session\) => \{\s*\n\s*stuckAlertedTurns\.delete\(session\.id\)/)
  assert.match(index, /thresholdMs: config\.firstTokenTimeoutMs/)
  assert.match(logic, /export function stuckAlertAlreadyRaised\(/)
  assert.match(logic, /同一 turn 最多提醒一次/)
})

test('toolRepairRefusal guards self-repair, running sessions and healthy targets', async () => {
  const { toolRepairRefusal } = await import('./logic.js')
  const base = { sessionId: 's', ownSessionId: 'b', status: 'idle', hasPersistence: true, currentlyMissing: ['pwsh'] }
  assert.equal(toolRepairRefusal(base), undefined)
  assert.match(toolRepairRefusal({ ...base, sessionId: '' }), /non-empty string/)
  assert.match(toolRepairRefusal({ ...base, ownSessionId: 's' }), /issuing this call/)
  assert.match(toolRepairRefusal({ ...base, hasPersistence: false }), /persistence is not configured/)
  assert.match(toolRepairRefusal({ ...base, currentlyMissing: [] }), /nothing to repair/)
  const running = toolRepairRefusal({ ...base, status: 'running' })
  assert.match(running, /RUNNING/)
  assert.match(running, /force: true/, 'names the explicit override')
  assert.equal(toolRepairRefusal({ ...base, status: 'running', force: true }), undefined)
})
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

test('first-token threshold defaults to five minutes of silence', () => {
  const src = read('index.js')
  const match = src.match(/firstTokenTimeoutMs: z\.number\(\)\.min\(\d+\)\.default\((\d+)\)/)
  assert.ok(match, 'firstTokenTimeoutMs must be configurable')
  assert.equal(Number(match[1]), 300000, 'a slow relay answering in 60-90s must not alert')
})
