/**
 * Super Butler pure logic: formatting and state decisions with no Harness
 * imports, so the shipped test suite can exercise them with plain Node.
 * @module @local/dsh-butler/logic
 */

import { zstdDecompressSync } from 'node:zlib'

/**
 * Deployment-global tool-use convention injected into every agent's system
 * prompt by the Host plugin (unscoped registration). Keep this text short: it
 * is sent with every model request. Order 9200 sorts before `butler:role` (9300).
 */
export const TOOL_CONVENTIONS_SECTION = Object.freeze({
  name: 'butler:conventions',
  order: 9200,
  text: [
    '## 工具使用边界',
    '`mcp__playwright__*` 只用于联网浏览，不要用它处理本地文件或命令：',
    '- 读本地文件用 read / glob / grep；写用 write / edit；命令用 pwsh',
    '- 看本地成果（SVG/PNG/HTML）用系统默认程序打开，不要起浏览器自动化',
    "- browser_run_code_unsafe 无 node 动态 import，import('node:fs') 必失败",
    '- 插件重载交给用户（Plugins 页面或重启），不要调 `plugin_manager`',
    '不要在工作区根目录或 `.butler/evidence/` 新建散装 md；证据写进任务报告或会话正文。',
  ].join('\n'),
})

/**
 * Safety guard for agent-initiated plugin_manager calls. A 2026-12-14 hung
 * self-reload left `include:butler disabled: true` on disk and locked later
 * plugin_manager calls; agents must let the user restart DSH / use Plugins UI.
 * Read-only listing actions stay allowed.
 * @param action - plugin_manager's action argument.
 * @returns a refusal reason, or undefined when the action may proceed.
 */
export function pluginManagerGuardReason(action) {
  const readOnly = new Set(['list_plugins', 'list_bundles', 'list_version_exemptions'])
  if (typeof action === 'string' && readOnly.has(action)) return undefined
  return 'dsh-butler safety guard: agent-initiated plugin_manager mutations are disabled after the '
    + '2026-12-14 reload-hang incident (a hung reload left the butler plugin disabled on disk). '
    + 'Ask the user to use the Plugins page or restart DSH. Read-only list actions remain allowed.'
}

/** Human-friendly age for report rows: just now / 45m ago / 3h ago / 2d ago. */
export function formatRelativeAge(timestamp, now = Date.now()) {
  const time = Number(timestamp)
  const current = Number(now)
  if (!Number.isFinite(time) || time <= 0 || !Number.isFinite(current)) return '—'
  const seconds = Math.max(0, Math.floor((current - time) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

/**
 * Extract display text from a title value that may be a plain string or a
 * SessionTitleSnapshot `{ title, ... }` (summary projections, title snapshots,
 * projcache `rows.title.val`).
 * @param value - candidate title value.
 * @returns trimmed non-empty title, or undefined.
 */
export function sessionTitleText(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    return text.length > 0 ? text : undefined
  }
  if (value && typeof value === 'object' && typeof value.title === 'string') {
    const text = value.title.trim()
    return text.length > 0 ? text : undefined
  }
  return undefined
}

/**
 * Extract the title from an official SessionSummary. The controller list does
 * not expose a top-level `title` field; cold summaries carry it inside
 * `projections.values.title` (cached) or, for live rows, the sequenced block.
 * A top-level `title` is accepted too for forward compatibility.
 */
export function sessionTitleFromSummary(summary) {
  return sessionTitleText(summary?.title)
    ?? sessionTitleText(summary?.projections?.values?.title)
}

/** Compact workspace label: last path segment, truncated when still too long. */
export function compactWorkspacePath(cwd, maxLength = 36) {
  const value = String(cwd ?? '').trim()
  if (value.length === 0) return '—'
  const trimmed = value.replace(/[\\/]+$/, '')
  const base = trimmed.split(/[\\/]/).pop() || trimmed
  const limit = Number.isInteger(maxLength) && maxLength > 1 ? maxLength : 36
  return base.length > limit ? `${base.slice(0, limit - 1)}…` : base
}

/**
 * Prepare butler_report cold-session rows: drop archived entries, sort by last
 * activity (newest first), and truncate with an omitted count.
 * @param entries - `{ id, workspace?, title?, updatedAt?, archived? }`.
 * @param options - `now` and max rows `limit` (default 20).
 * @returns `{ total, rows, omitted }`.
 */
export function buildColdSessionRows(entries, { now = Date.now(), limit = 20 } = {}) {
  const maxRows = Number.isInteger(limit) && limit > 0 ? limit : 20
  const rows = (Array.isArray(entries) ? entries : [])
    .filter(entry => entry && typeof entry.id === 'string' && entry.id.length > 0 && entry.archived !== true)
    .map(entry => {
      const title = String(entry.title ?? '').replace(/\s+/g, ' ').trim()
      const updatedAt = Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0
      return {
        id: entry.id,
        shortId: sessionShortId(entry.id) ?? entry.id,
        workspace: compactWorkspacePath(entry.workspace),
        title: title.length > 0 ? title : '(untitled)',
        updatedAt,
        age: formatRelativeAge(updatedAt, now),
      }
    })
    .sort((a, b) => (b.updatedAt - a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { total: rows.length, rows: rows.slice(0, maxRows), omitted: Math.max(0, rows.length - maxRows) }
}

/**
 * Resolve a full session id or a unique prefix (with or without the `session-`
 * prefix) against the known session catalogue. Returns structured failures so
 * callers never queue a guessed id.
 * @param input - requested session id or prefix.
 * @param sessions - catalogue entries `{ id, cwd?, workspace? }`.
 * @param options - optional `maxSuggestions`.
 * @returns `{ ok: true, session, resolvedFrom }` or a failure with suggestions.
 */
export function resolveSessionReference(input, sessions, options = {}) {
  const raw = String(input ?? '').trim()
  if (raw.length === 0) return { ok: false, code: 'EMPTY', input: raw, suggestions: [] }
  const entries = Array.isArray(sessions)
    ? sessions.filter(entry => entry && typeof entry.id === 'string' && entry.id.length > 0)
    : []
  const exact = entries.find(entry => entry.id === raw)
  if (exact) return { ok: true, exact: true, resolvedFrom: 'full', session: exact }
  const lower = raw.toLowerCase()
  const needle = lower.startsWith('session-') ? lower : `session-${lower}`
  const matches = entries.filter(entry => entry.id.toLowerCase().startsWith(needle))
  if (matches.length === 1) {
    return { ok: true, exact: false, resolvedFrom: 'prefix', session: matches[0] }
  }
  if (matches.length > 1) {
    return {
      ok: false, code: 'AMBIGUOUS', input: raw, matches, totalMatches: matches.length,
    }
  }
  const maxSuggestions = Number.isInteger(options.maxSuggestions) && options.maxSuggestions > 0
    ? options.maxSuggestions : 5
  return {
    ok: false, code: 'NOT_FOUND', input: raw,
    suggestions: suggestSessionReferences(raw, entries, maxSuggestions),
  }
}

/** Rank candidate sessions for a not-found id: same 8-char prefix first, then common prefix. */
function suggestSessionReferences(input, entries, max) {
  const lower = input.toLowerCase()
  const body = lower.startsWith('session-') ? lower.slice('session-'.length) : lower
  const inputSid = body.slice(0, 8)
  const scored = []
  for (const entry of entries) {
    const id = entry.id.toLowerCase()
    const idBody = id.startsWith('session-') ? id.slice('session-'.length) : id
    let score = 0
    if (inputSid.length >= 4 && idBody.slice(0, inputSid.length) === inputSid) score += 1000
    let lcp = 0
    while (lcp < id.length && lcp < lower.length && id[lcp] === lower[lcp]) lcp += 1
    let lcpBody = 0
    while (lcpBody < idBody.length && lcpBody < body.length && idBody[lcpBody] === body[lcpBody]) lcpBody += 1
    score += lcpBody
    if (score >= 4) scored.push({ entry, score })
  }
  scored.sort((a, b) => b.score - a.score || (a.entry.id < b.entry.id ? -1 : 1))
  return scored.slice(0, max).map(item => item.entry)
}

/**
 * Format a failed session resolution as an actionable error message with
 * candidates (never a bare "not found" for a mistyped id).
 * @param result - failure returned by {@link resolveSessionReference}.
 * @param options - optional `maxCandidates`.
 * @returns human-readable message.
 */
export function formatSessionReferenceError(result, options = {}) {
  const maxCandidates = Number.isInteger(options.maxCandidates) && options.maxCandidates > 0
    ? options.maxCandidates : 10
  const describe = entry => {
    const where = entry.workspace || entry.cwd
    return `  ${entry.id}${typeof where === 'string' && where.length > 0 ? `  (${where})` : ''}`
  }
  if (!result) return 'session reference could not be resolved'
  if (result.code === 'EMPTY') return '`targetSessionId` must be a non-empty string'
  if (result.code === 'AMBIGUOUS') {
    const matches = result.matches || []
    const total = result.totalMatches ?? matches.length
    const lines = [`ambiguous session id "${result.input}" matches ${total} sessions:`]
    for (const entry of matches.slice(0, maxCandidates)) lines.push(describe(entry))
    if (total > maxCandidates) {
      lines.push(`…and ${total - maxCandidates} more; provide a longer prefix or the full session id.`)
    } else {
      lines.push('Provide a longer prefix or the full session id.')
    }
    return lines.join('\n')
  }
  if (result.code === 'NOT_FOUND') {
    const lines = [`no session "${result.input}" exists in any registered workspace.`]
    const suggestions = result.suggestions || []
    if (suggestions.length > 0) {
      lines.push('Did you mean:')
      for (const entry of suggestions.slice(0, maxCandidates)) lines.push(describe(entry))
    }
    return lines.join('\n')
  }
  return `cannot resolve session "${result.input ?? ''}"`
}

/**
 * Check whether switching a subagent's model would leave it unresumable.
 *
 * A subagent's cold resume uses its durable `subagent/descriptor` route
 * (manager.restoreTarget -> materialize), while its explicit child-route
 * authorization is the first `subagent/model-selection-policy` event
 * (`allowedModels`). That projection is first-wins, so appending a later policy
 * event cannot repair it; the descriptor is likewise first-wins. Therefore the
 * only safe plugin-side fix is to refuse a switch that targets a route outside
 * allowedModels, or a session whose descriptor route is already outside it.
 * @param {object} input - classification and routes.
 * @param {boolean} input.isSubagent - whether the target session is a subagent.
 * @param {Array<{provider:string,model:string}>|null|undefined} input.policy - allowedModels.
 * @param {{provider:string,model:string}} input.route - requested route.
 * @param {{provider:string,model:string}|undefined} input.descriptorRoute - descriptor route.
 * @returns {string|undefined} refusal reason, or undefined when the switch is safe.
 */
export function subagentModelSwitchProblem({ isSubagent, policy, route, descriptorRoute }) {
  if (isSubagent !== true) return undefined
  if (!Array.isArray(policy)) return undefined
  const has = (candidate) => candidate && policy.some(entry =>
    entry?.provider === candidate.provider && entry?.model === candidate.model)
  const list = policy.map(entry => `${entry?.provider}/${entry?.model}`).join(', ')
  if (descriptorRoute && !has(descriptorRoute)) {
    return `refusing to switch: this subagent's resume route `
      + `${descriptorRoute.provider}/${descriptorRoute.model} (from its durable subagent/descriptor) `
      + `is not in its allowedModels (${list || '(empty)'}); cold resume is already NOT_RESUMABLE. `
      + 'Appending a new policy or descriptor cannot fix it (both are first-wins); create a replacement subagent.'
  }
  if (route && !has(route)) {
    return `refusing to switch to ${route.provider}/${route.model}: that route is not in this subagent's `
      + `allowedModels (${list || '(empty)'}). Switching would leave it unresumable after it goes cold. `
      + 'Use one of the allowed routes, or add the route in profile settings (new sessions only) and recreate the subagent.'
  }
  return undefined
}

/**
 * Safe directory segment for one session: 8 characters after removing the
 * optional `session-` prefix. Rejects path separators, dots, and traversal.
 * @param sessionId - full session id.
 * @returns the 8-character segment, or undefined when unsafe.
 */
export function sessionShortId(sessionId) {
  const raw = String(sessionId ?? '').replace(/^session-/, '')
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(raw)) return undefined
  return raw.slice(0, 8)
}

/**
 * Whether a persisted session header marks a subagent session.
 *
 * Subagents are not independent conversations: they belong to a root's resident
 * subagent tree. `origin === 'subagent'` is the durable discriminator; a
 * `parentSession` also means the session was created by another session.
 * @param header - session header from sessionQuery/sessionPersistence.
 * @returns true when the session must not be cold-resumed on its own.
 */
export function isSubagentSessionHeader(header) {
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  return typeof header.parentSession === 'string' && header.parentSession.length > 0
}

/**
 * Resolve the subagent-tree root of a session from its header chain.
 *
 * Walks `parentSession` links until a header without a parent is reached. The
 * last node is the root. Returns undefined for roots, unknown sessions, and
 * chains that cannot be resolved (cycle, missing parent, too deep).
 * @param sessionId - the session whose root is wanted.
 * @param headerById - Map or plain object of session id -> header.
 * @param maxDepth - safety cap for pathological chains (default 32).
 * @returns the root session id, or undefined when the chain is not a subagent chain.
 */
export function rootSessionIdOf(sessionId, headerById, maxDepth = 32) {
  const get = (key) => {
    if (headerById === undefined || headerById === null) return undefined
    if (typeof headerById.get === 'function') return headerById.get(key)
    return Object.prototype.hasOwnProperty.call(headerById, key) ? headerById[key] : undefined
  }
  // Session ids appear both with and without the `session-` prefix across DSH
  // surfaces (a bare child id's `parentSession` is often the prefixed form), so
  // resolve a header by either spelling and return the spelling that matched.
  const lookup = (id) => {
    const direct = get(id)
    if (direct !== undefined) return { key: id, header: direct }
    const alternate = id.startsWith('session-') ? id.slice('session-'.length) : `session-${id}`
    const other = get(alternate)
    if (other !== undefined) return { key: alternate, header: other }
    return undefined
  }
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  const seen = new Set([sessionId])
  const start = lookup(sessionId)
  if (start === undefined) return undefined
  let current = start.key
  let header = start.header
  let moved = false
  for (let depth = 0; depth <= maxDepth; depth++) {
    const parent = typeof header.parentSession === 'string' && header.parentSession.length > 0
      ? header.parentSession : undefined
    if (parent === undefined) {
      // A root is the session with no parent; a chain that never left the
      // start (or whose parent is gone) is not a resolvable subagent tree.
      return moved ? current : undefined
    }
    if (seen.has(parent)) return undefined
    seen.add(parent)
    const next = lookup(parent)
    if (next === undefined) return undefined
    current = next.key
    header = next.header
    moved = true
  }
  return undefined
}

/**
 * Refusal for waking a cold subagent as an independent session.
 *
 * Resuming a subagent outside its root gives it no resident activation: team
 * tools then answer "agent has no active runtime owner" and the lead cannot
 * address it ("subagent ... is unavailable"). Delivery must go through the
 * root instead (the butler_send path does); other cold-wake entry points use
 * this refusal rather than silently breaking the tree.
 * @param info - the subagent session, its root when known, and the operation.
 * @returns the message shown to the butler.
 */
export function subagentColdWakeRefusal({ sessionId, rootSessionId, operation = 'wake' } = {}) {
  const root = typeof rootSessionId === 'string' && rootSessionId.length > 0
    ? ` Its root is session ${rootSessionId}; deliver through that root.`
    : ' Its root could not be resolved from the session headers; ask the lead to re-dispatch.'
  return `refusing to ${operation} subagent session ${sessionId} as an independent cold session: `
    + 'a subagent must be resumed under its root, otherwise it loses team membership '
    + '(team tools fail with "agent has no active runtime owner" and the lead sees '
    + '"subagent ... is unavailable").'
    + root
    + ' butler_send now routes subagent briefs through the root automatically; '
    + 'for anything else, drive the root (or ask the lead to re-dispatch) instead of waking the child directly.'
}

/**
 * Hint when a root has a goal that should be resumed instead of sending "继续".
 *
 * The user convention for goal mode: a failure stops the goal automatically, and
 * recovery is `butler_goal { action: 'resume' }` — not another "continue" message.
 * @param goal - goal view from the goals service, or undefined.
 * @returns a short hint string, or undefined when no resume is indicated.
 */
export function goalResumeHint(goal) {
  if (!goal || typeof goal !== 'object') return undefined
  const phase = goal.phase
  if (phase !== 'paused' && phase !== 'active') return undefined
  const disarmed = goal.activation === 'disarmed'
  if (phase !== 'paused' && !disarmed) return undefined
  return `root has a ${phase}${disarmed ? ' (disarmed)' : ''} goal; the user convention is to resume it with `
    + 'butler_goal { action: "resume" } instead of sending another "继续".'
}

/**
 * Parse one DSH Desktop crash report (crash-<time>-<source>.log).
 *
 * The report format is written by E:\dsh\resources\app.asar lib/main.js:
 * header "key: value" lines, an `--- error ---` section, a renderer console
 * section, and optional auxiliary diagnostics. Only the fields we need are
 * extracted; unknown sections are ignored.
 * @param text - the crash report file content.
 * @returns the parsed facts, or undefined when this is not a crash report.
 */
export function parseCrashReport(text) {
  const raw = String(text ?? '')
  if (raw.length === 0 || !/^time:\s/m.test(raw)) return undefined
  const head = raw.split(/\r?\n?--- error ---/)[0]
  const fields = {}
  for (const line of head.split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z ]*?):\s*(.*)$/.exec(line.trim())
    if (match) fields[match[1].toLowerCase()] = match[2].trim()
  }
  const afterError = raw.split(/--- error ---\r?\n/)[1] ?? ''
  const errorBlock = afterError.split(/\r?\n--- /)[0].trim()
  const consoleMatch = /--- renderer console[^\r\n]*---\r?\n([\s\S]*?)(?:\r?\n--- |\s*$)/.exec(raw)
  const consoleText = consoleMatch ? consoleMatch[1].trim() : ''
  const consoleLines = consoleText.length > 0 && !/^\(no error-level renderer console/.test(consoleText)
    ? consoleText.split(/\r?\n/).map(line => line.trimEnd()).filter(line => line.trim().length > 0)
    : []
  return {
    time: fields.time,
    source: fields.source,
    phase: fields.phase,
    app: fields.app,
    platform: fields.platform,
    electron: fields.electron,
    node: fields.node,
    locale: fields.locale,
    shellPid: fields['shell pid'],
    error: errorBlock,
    errorLine: errorBlock.split(/\r?\n/)[0],
    consoleLines,
  }
}

/**
 * Build the butler alert for one newly seen Desktop crash report.
 *
 * Includes host-side context (free memory, largest session logs) and states
 * plainly what the current DSH build does NOT record (exitCode, renderer
 * memory, last UI action, non-error console lines).
 * @param info - parsed report, file name, host memory, largest sessions.
 * @returns the alert text.
 */
export function formatCrashReportNotice({ report, fileName, host, sessions } = {}) {
  const lines = [`[butler crash report] DSH Desktop 崩溃报告：${String(fileName ?? 'unknown')}`]
  const when = report?.time ?? 'unknown'
  lines.push(`时间：${when} · 来源：${report?.source ?? 'unknown'} · 阶段：${report?.phase ?? 'unknown'}`)
  if (report?.app !== undefined || report?.electron !== undefined) {
    lines.push(`应用：${report?.app ?? 'unknown'} · Electron ${report?.electron ?? 'unknown'} · Node ${report?.node ?? 'unknown'}`)
  }
  lines.push(`错误：${String(report?.errorLine ?? 'unknown').slice(0, 300)}`)
  const consoleLines = Array.isArray(report?.consoleLines) ? report.consoleLines : []
  if (consoleLines.length > 0) {
    lines.push('renderer console（最后 8 行）：')
    for (const line of consoleLines.slice(-8)) lines.push(`  ${String(line).slice(0, 400)}`)
  } else {
    lines.push('renderer console：未捕获到 error 级输出（更像原生/内存层崩溃，而不是 JS 异常）。')
  }
  if (host !== undefined) {
    lines.push(`当前内存：可用 ${host.freeMb} MB / 共 ${host.totalGb} GB`)
  }
  if (Array.isArray(sessions) && sessions.length > 0) {
    lines.push('当前最大的会话日志：' + sessions.slice(0, 5).map(item => `${item.id} ${item.mb} MB`).join('、'))
  }
  lines.push('诊断缺口：主进程只记录 render-process-gone 的 reason；exitCode、渲染进程内存、最后 UI 操作与更多 console 级别要改 DSH Desktop（app.asar）后才会有。')
  lines.push('缓解：不要连续打开超大（>10MB）会话；再次崩溃时记下当时操作并重启 DSH。')
  return lines.join('\n')
}

/** Turn the butler's text answer into the official batch, using an offered label when it is one. */
export function butlerQuestionAnswer(questions, parts) {
  if (!Array.isArray(questions) || !Array.isArray(parts) || questions.length === 0
    || parts.length !== questions.length) return undefined
  const answers = []
  for (const [index, question] of questions.entries()) {
    // An approval or plan-review card grants authority; it is never delegated.
    if (question?.intent !== undefined || typeof question.id !== 'string') return undefined
    const chosen = parts[index]
    const labels = Array.isArray(question.options) ? question.options.map(option => String(option.label)) : []
    answers.push(labels.includes(chosen)
      ? { id: question.id, selected: [chosen] }
      : { id: question.id, selected: [], custom: chosen })
  }
  return { answers }
}

/** A rule authorizes exactly one literal answer, never an approval/review or free text. */
export function authorizedQuestionAnswer(rules, sessionId, questions) {
  if (questions?.length !== 1) return undefined
  const [question] = questions
  if (!question || question.intent !== undefined || question.detail !== undefined
    || question.multiSelect || question.multi_select || !Array.isArray(question.options)) return undefined
  const matching = rules.filter(rule => rule.sessionId === sessionId
    && rule.questionId === question.id && rule.question === question.question)
  if (matching.length !== 1) return undefined
  const { answer } = matching[0]
  if (!answer || answer.includes(';') || answer !== answer.trim()
    || question.options.filter(option => option?.label === answer).length !== 1) return undefined
  return answer
}

/** Own one request until its answer, delegation, or cancellation. First settlement wins. */
export function createQuestionWaiter({ signal, timeoutMs, onFinish, now = Date.now }) {
  const expiresAt = now() + timeoutMs
  let open = true
  let timer
  let resolve
  let reject
  const result = new Promise((yes, no) => { resolve = yes; reject = no })
  function finish(action) {
    if (!open) return false
    open = false
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    onFinish()
    action()
    return true
  }
  const abort = () => finish(() => reject(signal.reason ?? new Error('Question canceled')))
  const delegate = () => finish(() => resolve(undefined))
  const answer = (value) => {
    if (signal.aborted) { abort(); return false }
    if (now() >= expiresAt) { delegate(); return false }
    return finish(() => resolve(value))
  }
  timer = setTimeout(delegate, timeoutMs)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  return { result, answer, delegate }
}

/** Truncate text, marking the omission. */
export function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/** One-line model route for reports: provider/model[@effort], empty when unset. */
export function formatRoute(selection) {
  if (!selection || !selection.provider || !selection.model) return ''
  return `${selection.provider}/${selection.model}${selection.reasoningEffort ? `@${selection.reasoningEffort}` : ''}`
}

/**
 * Actionable advice for one model failure, keyed on its code and HTTP status.
 * The status is checked first where it is more specific than the code (an
 * adapter reports a 429 as RATE_LIMIT but a bare 401 arrives as HTTP_401);
 * message text is never parsed, so a localized provider string cannot change
 * the classification.
 * @param code - normalized LlmFailure code (e.g. TIMEOUT, HTTP_502).
 * @param status - optional provider HTTP status.
 * @returns one short Chinese advice line telling the user what to do next.
 */
/** Whether one model failure is about missing, invalid, or sign-in credentials. */
export function credentialFailure(code, status, message) {
  const c = String(code || 'UNKNOWN').toUpperCase()
  if (c === 'PI_AI_ERROR') {
    return /no API key for provider route|missing credential|no stored credential|no credential for provider/i
      .test(String(message ?? ''))
  }
  return c === 'AUTH' || c === 'MISSING_CREDENTIAL' || c === 'INVALID_CREDENTIAL'
    || c === 'ACCOUNT_SIGN_IN_REQUIRED' || c === 'ACCOUNT_TOKEN_INVALID'
    || status === 401 || status === 403
}

/**
 * PI_AI_ERROR wraps several upstream/provider failures, so classify by the
 * message the adapter preserved instead of lumping every one into "retry".
 * @param message - provider error message carried by PI_AI_ERROR.
 * @returns one actionable Chinese advice line.
 */
export function piAiErrorAdvice(message) {
  const text = String(message ?? '')
  if (/no API key for provider route|missing credential|no stored credential|no credential for provider/i.test(text)) {
    return '缺凭据：去模型页配置 API key'
  }
  if (/Upstream response stream was interrupted|stream failed|upstream.{0,40}stream/i.test(text)) {
    return '上游流中断（中转站/服务端问题）：重试，或换 provider/模型'
  }
  if (/The server had an error while processing your request|internal server error/i.test(text)) {
    return '服务端 500：重试或换路由'
  }
  if (/supported API model names are|model names are .{0,200} but you passed|does not support.{0,60}model/i.test(text)) {
    return '模型名不被该 provider 支持：换成它支持的模型'
  }
  return text.length > 0
    ? `PI_AI_ERROR：${truncate(text, 200)}；重试或换路由`
    : 'PI_AI_ERROR：重试或换路由'
}

/**
 * Decide whether one provider route has usable authentication, from the
 * route's declared credential reference(s) and observed presence only.
 * @param route - apiKeyEnv and/or nativeAuth declared for the route.
 * @param observed - refs reported configured, and whether OAuth is stored.
 * @returns ok | missing | unknown plus the refs that were checked.
 */
export function credentialState({ apiKeyEnv, nativeAuth } = {}, { configuredRefs = [], oauthConfigured = false } = {}) {
  if (typeof apiKeyEnv === 'string' && apiKeyEnv.length > 0) {
    return configurationResult([apiKeyEnv], configuredRefs.includes(apiKeyEnv), false)
  }
  if (nativeAuth !== undefined && nativeAuth !== null) {
    const refs = Array.isArray(nativeAuth.env) ? nativeAuth.env.filter(ref => typeof ref === 'string' && ref.length > 0) : []
    if (refs.some(ref => configuredRefs.includes(ref))) return configurationResult(refs, true, false)
    if (oauthConfigured) return configurationResult(refs, true, true)
    return configurationResult(refs, false, nativeAuth.oauth === true)
  }
  return { status: 'unknown', refs: [], oauth: false }
}

function configurationResult(refs, configured, oauth) {
  return { status: configured ? 'ok' : 'missing', refs, oauth }
}

export function failureAdvice(code, status, message) {
  const c = String(code || 'UNKNOWN').toUpperCase()
  if (c === 'PI_AI_ERROR') return piAiErrorAdvice(message)
  if (c === 'RATE_LIMIT' || status === 429) return '限流，稍等或换模型'
  if (credentialFailure(code, status, message)) return '凭据问题，重试无用，需检查 API key / 账户配置'
  if (c === 'QUOTA' || c === 'ACCOUNT_QUOTA') return '余额耗尽，需充值或换 provider'
  if (c === 'CONTENT_REFUSED' || status === 422) return '内容被拒，修改输入后重试'
  if (c === 'CONTEXT_WINDOW_EXCEEDED') return '上下文超限，压缩该会话（butler_compact）或开新会话'
  if (c === 'UNKNOWN_MODEL' || c === 'NO_ADAPTER' || c === 'MODEL_UNSUPPORTED'
    || c === 'DISCOVERY_FAILED' || c === 'DISCOVERY_UNSUPPORTED' || c.startsWith('INVALID_MODEL')) {
    return '模型路由无效，换模型'
  }
  if (c === 'TIMEOUT' || c === 'TRANSPORT' || c === 'SERVER' || c === 'STREAM_CLOSED'
    || c === 'MALFORMED_RESPONSE' || c === 'EMPTY_RESPONSE'
    || (status !== undefined && status >= 500)) return '重试，或换 provider / 模型'
  if (c === 'ABORTED') return '请求被中断（通常是人为停止），如非本意请重试'
  return '重试；反复出现则换 provider / 模型'
}

/**
 * Whether a first-token alert is due for one in-flight model request: the
 * request started (``start`` frame seen) but NO chunk has arrived since, and
 * the elapsed time exceeds the threshold. A request that produced any chunk is
 * SLOW, never stuck, so thinking tokens can never trigger this.
 * @param stuck - the per-session in-flight state, or undefined.
 * @param now - current epoch milliseconds.
 * @param thresholdMs - how long a request may go with zero tokens.
 * @returns whether to alert (callers must then set ``stuck.alerted``).
 */
export function firstTokenStuckDue(stuck, now, thresholdMs) {
  if (!stuck || stuck.chunked || stuck.alerted) return false
  if (typeof stuck.startedAt !== 'number') return false
  return now - stuck.startedAt > thresholdMs
}

/**
 * Whether a stuck alert was already raised for this session's current turn.
 *
 * The in-flight window is recreated on every step and every host retry, so a
 * per-window flag alone lets one slow turn alert once per step. Callers keep a
 * `Map<sessionId, turn>` outside those windows; this predicate decides whether
 * the turn was already reported.
 * @param alertedTurns - Map keyed by session id, value = last alerted turn.
 * @param sessionId - the session being scanned.
 * @param turn - the turn currently in flight (undefined for pre-turn requests).
 */
export function stuckAlertAlreadyRaised(alertedTurns, sessionId, turn) {
  if (turn === undefined || turn === null) return false
  if (alertedTurns === undefined || alertedTurns === null || typeof alertedTurns.get !== 'function') return false
  return alertedTurns.get(sessionId) === turn
}

/**
 * Render the butler alert for one model failure. Only facts the host actually
 * reported are printed; a missing route, status or requestId is omitted rather
 * than shown as "undefined", so the user can trust every field present.
 * @param failure - the observed failure facts.
 * @param sessionId - the session that failed.
 * @param consecutiveErrors - consecutive failures in that session.
 * @param route - provider/model[@effort] display string, may be empty.
 * @param now - failed-at epoch milliseconds.
 * @returns the alert text queued to the butler.
 */
export function formatFailureAlert({ sessionId, code, status, message, requestId, route, consecutiveErrors, now }) {
  const lines = ['⚠️ 模型故障', `会话：${sessionId}`]
  if (route) lines.push(`路由：${route}`)
  const codeLine = String(code || 'UNKNOWN') + (status === undefined ? '' : ` (HTTP ${status})`)
  lines.push(`错误：${codeLine} ${truncate(String(message || ''), 300)}`.trim())
  if (requestId) lines.push(`requestId：${requestId}`)
  lines.push(`连续失败：${consecutiveErrors} 次`)
  if (now) lines.push(`时间：${new Date(now).toISOString()}`)
  lines.push(`建议：${failureAdvice(code, status, message)}`)
  return lines.join('\n')
}

/**
 * Whether a finished turn must raise the "model error interrupted this turn"
 * alert.
 *
 * The user's requirement is: report ANY model error that ENDED a turn, not only
 * a long consecutive-failure streak. The distinction that makes this safe is
 * the turn outcome:
 *
 * - The host retries inside a request, and a failed attempt that the NEXT
 *   attempt recovers from does not end the turn, so `consecutiveErrors` alone
 *   would over-report.
 * - Only when the turn actually stopped while the session still carried errors
 *   did the failure cost the user work — that is what this predicate reports.
 *
 * An episode is reported once PER TURN. A failed attempt that the next attempt
 * recovers from clears its in-turn marker and never reaches this predicate, so
 * it does not over-report. Two different turns that both end in error must
 * alert separately — repeated failure is exactly what the user needs to hear.
 * @param entry - the session's health record, with the error facts re-seated by
 *   the caller (observeTurnStopping clears `consecutiveErrors` by design).
 * @param turnHadError - whether the turn that just stopped carried a model error.
 * @param turn - the turn number when known; used for per-turn de-duplication.
 * @returns true when the interrupted-turn alert is due now.
 */
export function errorInterruptDue(entry, turnHadError, turn) {
  if (!entry) return false
  if (turnHadError !== true) return false
  const errors = Number(entry.consecutiveErrors) || 0
  const marked = entry.turnErrorAt !== undefined && entry.turnErrorAt > 0
  if (errors <= 0 && !marked) return false
  if (turn !== undefined) {
    return entry.interruptedTurnAlertedTurn !== turn
  }
  // Legacy callers without a turn number keep the old one-alert-per-episode
  // suppression; live handlers always pass the turn.
  if (entry.errorEpisodeAlertedAt !== undefined && entry.errorEpisodeAlertedAt > 0) return false
  return true
}

/**
 * Extract a model failure (or a successful assistant message) from a durable
 * session event. `turn/end` is authoritative for a failed turn; an
 * `assistant/attempt` finish chunk catches a stream that threw before the loop
 * could dispatch `agent/request-error` (the PI_AI_ERROR incident).
 * @param event - one session event (`type`, `data`).
 * @returns the normalized observation, or undefined for unrelated events.
 */
export function modelErrorFromEvent(event) {
  if (!event || typeof event !== 'object') return undefined
  const data = event.data
  if (event.type === 'assistant/message') return { kind: 'assistant-message', turn: data?.turn }
  if (event.type === 'turn/end') {
    if (data?.reason?.kind !== 'error') return undefined
    return { kind: 'turn-end', turn: data?.turn, failure: data.reason.error ?? {} }
  }
  if (event.type === 'assistant/attempt') {
    const stream = data?.stream
    if (!Array.isArray(stream)) return undefined
    for (let index = stream.length - 1; index >= 0; index--) {
      const chunk = stream[index]?.chunk
      if (chunk?.type !== 'finish') continue
      if (chunk.reason?.kind !== 'error') return undefined
      return { kind: 'attempt', turn: data?.turn, failure: chunk.reason.failure ?? {} }
    }
  }
  return undefined
}

/**
 * Render the "this turn was interrupted by a model error" alert.
 *
 * Distinct from {@link formatFailureAlert}: that one is a threshold alarm for a
 * host that kept failing, this one reports a single failure that already cost a
 * finished turn. Same facts, different meaning and different advice.
 */
export function formatInterruptedTurnAlert({ sessionId, code, status, message, requestId, route, consecutiveErrors, turn, now }) {
  const lines = ['⚠️ 本轮因模型错误中断', `会话：${sessionId}`]
  if (route) lines.push(`路由：${route}`)
  const codeLine = String(code || 'UNKNOWN') + (status === undefined ? '' : ` (HTTP ${status})`)
  const detail = truncate(String(message || '').trim(), 300)
  lines.push(`错误：${codeLine}${detail ? ` — ${detail}` : ''}`)
  if (requestId) lines.push(`requestId：${requestId}`)
  if (turn !== undefined) lines.push(`中断回合：turn ${turn}`)
  lines.push(`本轮失败：${consecutiveErrors} 次（宿主内部重试仍未能恢复，回合已结束）`)
  if (now) lines.push(`时间：${new Date(now).toISOString()}`)
  lines.push(`建议：${failureAdvice(code, status, message)}`)
  lines.push('（这是自动告警。请转告用户：该会话本轮没产出结果。目标模式下故障会自动停，恢复用 butler_goal resume，'
    + '不要发「继续」；非目标模式才考虑重发或换路由。子代理不要独立冷唤醒，走其根会话/团队通道。）')
  return lines.join('\n')
}

/**
 * Render the alert for a request that produced NO token beyond the threshold.
 * The default threshold is 5 minutes: a slow relay commonly takes 60-90s or
 * more to answer, so one such stretch is NOT a failure.
 * @param stuck - the in-flight state (provider/model/effort when known).
 * @param sessionId - the stuck session.
 * @param now - detection epoch milliseconds.
 * @returns the alert text queued to the butler.
 */
export function formatStuckAlert({ sessionId, route, turn, step, startedAt, now, thresholdMs }) {
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000))
  const thresholdMinutes = Number.isFinite(Number(thresholdMs))
    ? Math.round(Number(thresholdMs) / 60000)
    : 5
  const lines = [
    '🚨 模型长时间无响应（可能是慢，不一定是卡死）',
    `会话：${sessionId}`,
    `请求已发出 ${seconds} 秒，仍未返回任何 token（当前阈值 ${thresholdMinutes} 分钟）。`,
    '中转站在高峰期有时要 60–90 秒甚至更久才回第一个 token；单次偏慢属正常，先不要下结论。',
  ]
  if (route) lines.push(`路由：${route}`)
  if (turn !== undefined) lines.push(`位置：turn ${turn} step ${step}`)
  lines.push(`时间：${new Date(now).toISOString()}`)
  lines.push('建议：先查该会话是否有进展迹象（新事件/工具调用）；持续多次失败再考虑中断本回合、降低 effort 或换模型。')
  lines.push('（本告警只报告，不会中断该会话；同一 turn 最多提醒一次。）')
  return lines.join('\n')
}

/** Render the recovery notice for a session that stopped failing. */
export function formatRecoveryNotice({ sessionId, kind, since }) {
  const minutes = since ? Math.max(1, Math.round((Date.now() - since) / 60000)) : undefined
  return `✅ 已恢复：${sessionId} 模型响应恢复正常`
    + (kind ? `（上次故障：${kind}` : '（')
    + (minutes === undefined ? '' : `，历时约 ${minutes} 分钟`)
    + '）。'
}

/**
 * Short, stable handle for one dispatched message, used in alerts so the butler
 * can look the record up in the outbox without the alert carrying the brief.
 * @param messageId - the outbox record id.
 * @returns the first eight characters.
 */
export function shortId(messageId) {
  return String(messageId || '').slice(0, 8)
}

/**
 * Render ONE completion alert for every brief that a single turn finished.
 *
 * Several briefs sent to a session WHILE it was already running are steered into
 * the same turn, so one turn end completes them all. Emitting one alert per
 * brief made the butler's conversation receive a burst of near-identical
 * notifications in the same millisecond, each embedding the original brief
 * text. The ids alone identify the work; the butler reads the outbox for detail.
 *
 * @param targetSessionId - the session that finished the turn.
 * @param turn - the finished turn number.
 * @param workspace - the session workspace, or an empty/unknown string.
 * @param messageIds - every brief consumed by this turn (at least one).
 * @param now - completion epoch milliseconds.
 * @returns the single alert text.
 */
export function formatCompletionAlert({ targetSessionId, turn, workspace, messageIds, now }) {
  const ids = messageIds.map(shortId)
  const count = ids.length
  const time = now ? new Date(now).toISOString() : 'unknown'
  const lines = [
    `✅ DISPATCHED TASK${count === 1 ? '' : 'S'} FINISHED (${count}) — report to the user now, as your first output.`,
    `会话：${targetSessionId}`,
  ]
  if (workspace && workspace !== 'unknown') lines.push(`工作区：${workspace}`)
  lines.push(`收轮：turn ${turn}，${time}`)
  lines.push(`派发：${ids.map(id => `#${id}`).join('、')}`)
  lines.push('详情请看 butler_report 的 outbox（按上面的短号查原文）。')
  lines.push('回复首行：' + (count === 1
    ? '"✅ <任务>: <结果>"（或 "⚠️ <任务>: <缺什么>"）'
    : `逐条列出这 ${count} 项的结果，每行 "✅/⚠️ <任务>: <结果>"`))
  lines.push('不要回答无关问题，也不要等用户来问。')
  lines.push('核对请用 butler_read_reply 读那个会话的最终回答全文，或直接读原始会话日志——绝不用 turn outline 预览。')
  return lines.join('\n')
}

/**
 * Whether a persisted health record should be pruned: only dead (non-live)
 * sessions unseen beyond the retention window. Live sessions keep records
 * regardless of age; Map membership is irrelevant (startup loads all records).
 */
export function shouldPruneHealth(record, now, retentionMs, isLive) {
  if (!record || isLive) return false
  return now - record.lastSeen > retentionMs
}

/**
 * Apply one lifecycle-status observation to a health record, returning the
 * next record. The stall baseline is the CURRENT turn's start: it is reset on
 * every idle→running edge, so idle time between turns is never counted as
 * running time (the cause of a false stall alert).
 */
export function observeStatus(record, status, now) {
  const next = {
    ...record,
    lastStatus: status,
    lastSeen: now,
  }
  if (status === 'running' && record.lastStatus !== 'running') {
    next.turnStartedAt = now
    next.stallAlerted = false
    // A new turn starts with no in-turn model failure; stale markers from a
    // previous failed turn must not make this turn look interrupted.
    next.turnErrorAt = undefined
    next.attemptErrorAt = undefined
    next.turnFailureCount = 0
    next.consecutiveErrors = 0
  }
  return next
}

/**
 * Apply a turn-stopping observation. Turn end PROMOTES the session to idle
 * explicitly instead of waiting for a separate status event, so an anomalous
 * event order cannot make the next `running` look like the same turn (which
 * would keep a stale baseline and silently suppress the next notice).
 */
export function observeTurnStopping(record, now) {
  return {
    ...record,
    lastStatus: 'idle',
    turnStartedAt: undefined,
    lastTurnEndAt: now,
    lastSeen: now,
    stallAlerted: false,
    consecutiveErrors: 0,
  }
}

/**
 * Running time used for stall detection: measured from the current turn's
 * start only. Returns undefined when the session has no running-turn baseline
 * (so an unknown baseline never triggers a notice).
 */
export function runningTimeOf(entry, now) {
  if (!entry || entry.lastStatus !== 'running' || entry.turnStartedAt === undefined) return undefined
  return Math.max(0, now - entry.turnStartedAt)
}

/** Whether a stall reminder is due for one live session entry. */
export function stallDue(entry, now, stallMinutes) {
  const running = runningTimeOf(entry, now)
  if (running === undefined || entry.stallAlerted) return false
  return running > stallMinutes * 60000
}

/**
 * Detect a system-wide memory emergency that can kill the DSH renderer.
 *
 * The 2026-12-18 renderer OOM was not DSH's own heap: an external process held
 * 28.2 GB of commit and Windows killed the renderer (and dwm) for lack of
 * resources. Free physical memory near zero is the cheapest host-side proxy for
 * that condition (the host plugin cannot read the renderer's heap or the commit
 * charge), so the sentinel watches `os.freemem()` and warns the butler before
 * the next renderer crash.
 * @param options - freePhysicalBytes, thresholdMb, and totalBytes (all optional).
 * @returns undefined when memory looks healthy, else the measured shortfall.
 */
export function memoryPressureProblem({ freePhysicalBytes, thresholdMb = 1024, totalBytes } = {}) {
  const free = Number(freePhysicalBytes)
  const limit = Number(thresholdMb)
  if (!Number.isFinite(free) || free < 0) return undefined
  if (!Number.isFinite(limit) || limit <= 0) return undefined
  if (free >= limit * 1024 * 1024) return undefined
  const total = Number(totalBytes)
  return {
    freeMb: Math.round(free / (1024 * 1024)),
    thresholdMb: Math.round(limit),
    ...(Number.isFinite(total) && total > 0
      ? { totalGb: Math.round((total / (1024 ** 3)) * 10) / 10 }
      : {}),
  }
}

/**
 * Whether a memory warning may be queued again. One alert per episode with a
 * cooldown, so a long low-memory period does not flood the butler.
 * @param state - previous alert state `{ alerted, at }`.
 * @param now - current timestamp.
 * @param cooldownMs - minimum gap between two alerts.
 */
export function memoryAlertDue(state, now, cooldownMs = 30 * 60000) {
  if (state === undefined || state === null || state.alerted !== true) return true
  if (!Number.isFinite(Number(state.at))) return true
  return now - Number(state.at) >= cooldownMs
}

/** Raw session log file name (multi-frame zstd, one JSON event per line). */
export const SESSION_LOG_FILE = 'session.v4.jsonl.zstd'

/** zstd frame magic used by the session log writer. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * Decode a multi-frame zstd session log into parsed events.
 *
 * The log is a concatenation of independently compressed frames (the writer
 * seals a frame per batch), so splitting on the frame magic and decompressing
 * each slice is the only reliable read. Corrupt frames and torn lines are
 * skipped rather than failing the whole read: a reply is still worth returning
 * when the tail frame is damaged.
 * @param buffer - raw file contents.
 * @returns parsed event objects in file order.
 */
export function decodeSessionLogFrames(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return []
  const starts = []
  for (let index = buffer.indexOf(ZSTD_MAGIC, 0); index !== -1; index = buffer.indexOf(ZSTD_MAGIC, index + 4)) {
    starts.push(index)
  }
  const chunks = []
  for (let index = 0; index < starts.length; index += 1) {
    const from = starts[index]
    const to = index + 1 < starts.length ? starts[index + 1] : buffer.length
    try {
      chunks.push(zstdDecompressSync(buffer.subarray(from, to)).toString('utf8'))
    } catch {
      // A truncated final frame is expected after a crash; keep earlier frames.
    }
  }
  const text = chunks.join('')
  const events = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch { /* torn line at a frame boundary */ }
  }
  return events
}

/**
 * Join the text parts of one `assistant/message` event.
 *
 * Assistant messages carry an array of content parts; a step that only calls
 * tools has tool-call parts and NO text, which is exactly the case the reply
 * reader must skip instead of reporting an empty answer.
 * @param event - a parsed session event.
 * @returns the joined text, or '' when the message has no text part.
 */
export function assistantMessageText(event) {
  if (event?.type !== 'assistant/message') return ''
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n')
}

/**
 * Collect the newest assistant replies that actually contain text.
 *
 * Walks the events backwards so a long log does not need to be scanned from
 * the start, skips tool-only assistant messages (counting them), and returns
 * the requested number of replies in chronological order.
 * @param events - decoded session events.
 * @param options - `lastN` (default 1) and `turn` filter (optional).
 * @returns `{ replies, skippedNoText }`; a skipped count refers to the scan
 *   window between the newest reply and the oldest one returned.
 */
export function selectAssistantReplies(events, { lastN = 1 } = {}) {
  const wanted = Number.isInteger(lastN) && lastN > 0 ? lastN : 1
  const replies = []
  let skippedNoText = 0
  for (let index = (Array.isArray(events) ? events.length : 0) - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const text = assistantMessageText(event)
    if (text.trim().length === 0) {
      skippedNoText += 1
      continue
    }
    replies.push({
      turn: typeof event.data?.turn === 'number' ? event.data.turn : undefined,
      time: typeof event.time === 'number' ? event.time : undefined,
      text,
    })
    if (replies.length >= wanted) break
  }
  replies.reverse()
  return { replies, skippedNoText }
}

/**
 * Apply the caller's character budget to one reply.
 *
 * `maxChars <= 0` (the default) NEVER truncates: the whole point of this tool
 * is to show the complete final answer. An explicit positive budget truncates
 * with a marker naming the original length, so a cut is never silent.
 * @param text - full reply text.
 * @param maxChars - 0/undefined means unlimited.
 */
export function clipReplyText(text, maxChars = 0) {
  const value = String(text ?? '')
  const limit = Number(maxChars)
  if (!Number.isFinite(limit) || limit <= 0 || value.length <= limit) {
    return { text: value, chars: value.length, truncated: false }
  }
  const original = value.length
  return {
    text: `${value.slice(0, Math.trunc(limit))}\n…[已截断：原文 ${original} 字符，仅显示前 ${Math.trunc(limit)} 字符]`,
    chars: original,
    truncated: true,
  }
}

/** Replies above this size are returned but flagged, never silently cut. */
export const LARGE_REPLY_CHARS = 200_000

/** Whether a delivered outbox record passed the retention window. */
export function shouldPruneDelivered(message, now, retentionMs) {
  return Boolean(message && message.status === 'delivered' && message.deliveredAt && now - message.deliveredAt > retentionMs)
}

/**
 * Delivery pass decision for one outbox record:
 * 'skip' (not actionable now), 'fail' (attempt cap reached), 'deliver'.
 */
export function deliveryDecision(message, targetLive, maxAttempts) {
  if (!message || message.status !== 'pending') return 'skip'
  if ((message.attempts || 0) >= maxAttempts) return 'fail'
  if (!targetLive) return 'skip'
  return 'deliver'
}

/**
 * Whether a stall notice may be queued. Returns false when the session has no
 * current-turn baseline, is already alerted, or NO BUTLER IS REGISTERED — the
 * caller must not mark the episode as alerted unless the notice was actually
 * queued, otherwise the reminder is lost forever before a butler exists.
 */
export function stallNoticeDue(entry, registryButlerId, now, stallMinutes) {
  if (!entry || entry.stallAlerted) return false
  if (!registryButlerId) return false
  const running = runningTimeOf(entry, now)
  if (running === undefined) return false
  return running > stallMinutes * 60000
}

/**
 * Prove a session is a seeded fork of another session's log by fingerprinting
 * the inherited event prefix (type + time, first 64 events). Official fork()
 * copies the source prefix unchanged while keeping the source alive.
 * @param callerSession - candidate forked Session (needs header/inheritedEventCount/eventAt).
 * @param sourceSession - the registered source Session.
 * @returns true only for a non-empty matching inherited prefix.
 */
export function isVerifiedForkOf(callerSession, sourceSession, { sampleLimit = 64 } = {}) {
  try {
    if (callerSession?.header?.isSeeded !== true) return false
    const inherited = Number(callerSession.inheritedEventCount ?? 0)
    if (!Number.isSafeInteger(inherited) || inherited <= 0) return false
    if (typeof callerSession.eventAt !== 'function' || typeof sourceSession?.eventAt !== 'function') return false
    const limit = Number.isInteger(sampleLimit) && sampleLimit > 0 ? sampleLimit : 64
    const sample = Math.min(inherited, limit)
    for (let seq = 0; seq < sample; seq += 1) {
      const mine = callerSession.eventAt(seq)
      const theirs = sourceSession.eventAt(seq)
      if (!mine || !theirs || mine.type !== theirs.type || mine.time !== theirs.time) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Decide whether a caller may use butler tools, including identity MIGRATION
 * across a session fork.
 *
 * A message-rewind fork produces a NEW session id with no `parentSession`
 * lineage (the controller's fork path never records one), so a strict equality
 * check permanently disables the butler after any edit/rewind. The migration
 * rule below is deliberately narrow to avoid widening the authority:
 *
 *   'allow'     — the caller IS the registered butler;
 *   'migrate'   — the caller is a ROOT session in the same cwd, created after
 *                 registration, and either (a) the registered butler's agent is
 *                 gone (legacy fork/rewind), or (b) the registered butler is
 *                 still live but the caller is a verified fork of its log
 *                 (`isSeeded` + matching inherited event prefix);
 *   'deny'      — everything else, including subagents and other sessions.
 *
 * The old `registeredStillLive` blanket gate assumed a fork always disposes the
 * source. The official controller's fork (`commands.ts:230-311`) does NOT: the
 * source may remain live while the new seeded session takes over. Denying every
 * live-source fork made a legitimate rewind/fork (butler a2fe8920 → a9675b11)
 * lose all butler tools. We now allow that case only when the caller is proven
 * to be a fork of the registered butler's own log (prefix fingerprint match),
 * which still blocks the 2026-12-14 same-workspace dev-session identity theft
 * (`.butler/evidence/butler-identity-race.md`).
 *
 * An empty registry never migrates: only the user's /butler may create the
 * role from nothing.
 * @returns the decision plus a reason for denial.
 */
export function butlerIdentityDecision({
  callerSessionId,
  callerCwd,
  callerCreatedAt,
  callerIsRoot,
  registeredSessionId,
  registeredCwd,
  registeredAt,
  registeredStillLive,
  callerIsForkOfRegistered,
}) {
  if (!registeredSessionId) {
    return { action: 'deny', reason: 'no butler is registered yet; the user initializes one with /butler in the intended session' }
  }
  if (callerSessionId === registeredSessionId) return { action: 'allow' }
  const sameLineage = callerIsRoot === true
    && typeof callerCwd === 'string' && callerCwd.length > 0
    && typeof registeredCwd === 'string' && registeredCwd.length > 0
    && callerCwd === registeredCwd
    && typeof callerCreatedAt === 'number' && typeof registeredAt === 'number'
    && callerCreatedAt > registeredAt
  // A live registered butler keeps the role UNLESS the caller is a verified
  // seed-fork of that same log (the source stayed live across the fork).
  if (registeredStillLive !== false) {
    if (sameLineage && callerIsForkOfRegistered === true) {
      return {
        action: 'migrate',
        reason: 'the registered butler is still live, but this session is a verified fork of its log '
          + '(seeded + inherited prefix match); butler identity migrated to this session',
      }
    }
    return {
      action: 'deny',
      reason: 'butler tools are restricted to the registered butler session '
        + `(${registeredSessionId}, still live); this session is not the butler`,
    }
  }
  // Migration is only for a forked continuation of the SAME conversation: the
  // original is gone, same workspace directory, created after registration, and
  // a root session (subagents inherit their root and must never seize the role).
  if (callerIsRoot !== true) {
    return { action: 'deny', reason: 'butler tools are restricted to the registered butler session' }
  }
  if (typeof callerCwd !== 'string' || callerCwd.length === 0
    || typeof registeredCwd !== 'string' || registeredCwd.length === 0
    || callerCwd !== registeredCwd) {
    return { action: 'deny', reason: 'butler tools are restricted to the registered butler session' }
  }
  if (typeof callerCreatedAt !== 'number' || typeof registeredAt !== 'number'
    || !(callerCreatedAt > registeredAt)) {
    return { action: 'deny', reason: 'butler tools are restricted to the registered butler session' }
  }
  return {
    action: 'migrate',
    reason: 'the registered butler session is gone (fork/rewind); butler identity migrated to this session',
  }
}

/**
 * Why a remote compaction must be refused before any work starts, or
 * `undefined` when it may proceed.
 *
 * Compaction rewrites the durable history of ANOTHER session, so the checks run
 * cheapest-first: a running agent cannot be compacted (the official
 * `compactNow` requires an idle agent with no waking input, and silently
 * interrupting someone's turn is never acceptable), and a session with no
 * routed model has no request envelope to summarise or price the history with.
 */
export function compactRefusal({ sessionId, ownSessionId, status, hasRoute, hasCompactionService }) {
  if (hasCompactionService === false) {
    return 'the compaction service is unavailable in this deployment '
      + '(mount a @deepseek-ai/dsh-compaction backend such as dsh-compaction-basic)'
  }
  if (!sessionId) return '`targetSessionId` must be a non-empty string'
  if (ownSessionId !== undefined && sessionId === ownSessionId) {
    return `refusing to compact ${sessionId}: it is the session issuing this call. `
      + 'Compact the target from another session (for example the butler), or run /compact inside it.'
  }
  if (status === 'running') {
    return `refusing to compact ${sessionId}: the session is RUNNING. Compaction needs an idle agent, `
      + 'and interrupting a turn is never silent. Let it finish (or stop it deliberately), then retry.'
  }
  if (hasRoute === false) {
    return `refusing to compact ${sessionId}: it has no routed model yet (provider/model unset), `
      + 'so there is no request envelope to summarise the history with. Run one turn on it first.'
  }
  return undefined
}

/**
 * Token comparison for one successful compaction.
 *
 * `beforeTokens`/`afterTokens` are the measured request pressure before and
 * after; the summary node is already part of the "after" surface, so the delta
 * includes its cost. A non-positive reduction is reported honestly
 * (`reduced: false`) instead of being rounded up into a win.
 */
export function compactTokenDelta({ beforeTokens, afterTokens, shadowedTokens }) {
  const before = Number.isFinite(beforeTokens) ? beforeTokens : 0
  const after = Number.isFinite(afterTokens) ? afterTokens : 0
  const delta = before - after
  return {
    beforeTokens: before,
    afterTokens: after,
    savedTokens: delta,
    reduced: delta > 0,
    ratio: before > 0 ? Math.round((delta / before) * 1000) / 1000 : 0,
    shadowedTokens: Number.isFinite(shadowedTokens) ? shadowedTokens : 0,
  }
}

/**
 * Decide whether a workspace may be deleted. Returns an error message when the
 * deletion must be refused, or undefined when it may proceed.
 *
 * Deleting a workspace registration never removes the directory or session
 * logs (registry contract), so the guard is about intent, not data loss:
 * - the workspace the caller currently runs in is always refused;
 * - unarchived sessions block deletion unless the caller explicitly forces it.
 * Archived sessions keep their slot but are already hidden, so they do not
 * count toward the blocking number.
 */
export function workspaceDeleteProblem({ workspacePath, ownCwd, sessionIds, archivedSessionIds, force }) {
  if (ownCwd !== undefined && workspacePath !== undefined && ownCwd === workspacePath) {
    return 'refusing to delete: the current session is running in this workspace'
  }
  const archived = new Set(archivedSessionIds || [])
  const live = (sessionIds || []).filter(id => !archived.has(id))
  if (live.length > 0 && force !== true) {
    return `refusing to delete: ${live.length} session(s) are not archived (${live.slice(0, 5).join(', ')})`
  }
  return undefined
}

/**
 * Core tools whose absence means the session cannot do real work. Deliberately
 * EXCLUDES butler_* / MCP / working_directory: those are registered on
 * other fibers and survive the failure mode this check detects, so treating
 * their absence the same way would produce noise (different workspaces mount
 * different MCP servers, so an absolute tool count is meaningless).
 */
export const CORE_TOOLS = Object.freeze(['pwsh', 'read', 'write', 'edit', 'glob', 'grep'])

/**
 * Diagnose a degraded tool set from the tool names a session currently resolves.
 *
 * Background (`.butler/evidence/tool-recovery.md`): while a preset subtree
 * mounts, rows whose `inject` services are not yet reachable are marked
 * `pending` and `mountPreset` only throws for `failed` rows, so a session can
 * briefly resolve a tool set with every `dsh-tool-*` entry missing. It heals by
 * itself on a later resume, which is why the advice below is "send another
 * message", NOT "start a new session".
 *
 * @param names - tool names the session resolves right now (any order, may repeat).
 * @returns `ok` when every core tool is present; otherwise the missing core
 *   tools plus the severity and the operation advice.
 */
export function toolSetHealth(names) {
  const present = new Set(names || [])
  const missing = CORE_TOOLS.filter(name => !present.has(name))
  if (missing.length === 0) {
    return { ok: true, missing: [], severity: 'none', total: present.size }
  }
  // Losing a CLI is what breaks real work first, but ANY missing core tool is
  // the same defect; the split only tunes the wording.
  const critical = missing.includes('pwsh') || missing.includes('read') || missing.includes('write')
  return {
    ok: false,
    missing,
    severity: critical ? 'critical' : 'degraded',
    total: present.size,
  }
}

/**
 * Whether a degraded tool set is worth telling the user about NOW.
 *
 * One alert per episode: the condition persists across several turns by design
 * (it heals on a later resume), so alerting every turn would be noise. A new
 * episode is only reported after the set was observed healthy again, which is
 * exactly what `previouslyDegraded` tracks.
 * @param health - result of {@link toolSetHealth}.
 * @param previous - the last 'degraded'/'ok' state recorded for this session.
 * @returns true on the healthy→degraded edge only.
 */
export function toolSetAlertDue(health, previous) {
  if (health?.ok !== false) return false
  return previous !== 'degraded'
}

/**
 * Render the tool-set degradation alert the butler relays to the user.
 *
 * The advice deliberately does NOT promise self-healing: `session-8ff256ba`
 * resumed three times and stayed degraded after two of them
 * (`.butler/evidence/tool-recovery-round3.md`), so "send another message" is
 * not a reliable remedy. The first step is always to find out WHAT the preset
 * tree is waiting for.
 */
export function formatToolSetAlert({ sessionId, missing, severity, total, now }) {
  const what = missing.join(', ')
  const when = new Date(now || Date.now()).toISOString().replace('T', ' ').slice(0, 19)
  const headline = severity === 'critical'
    ? `会话工具集降级 — 缺 ${missing.length} 个核心工具`
    : `会话工具集降级 — 缺 ${missing.length} 个核心工具（非致命）`
  return `[butler 工具集健康告警] ${headline}`
    + `\n会话：${sessionId}`
    + `\n当前工具数：${total}`
    + `\n缺失：${what}`
    + `\n时间：${when}Z`
    + '\n原因：预设插件树挂载时部分插件未激活（行被标为 pending，或绑定已失效）'
    + '\n建议：先运行 `butler_tool_diagnose` 确认是哪个 preset 行在等待服务。'
    + '若为 pending 行且持续不恢复，需重启 DSH（重载插件无效）。'
}

/**
 * Why a tool-set repair must be refused before the (destructive) dispose runs,
 * or `undefined` when it may proceed.
 *
 * Repair is `dispose → resume`, which is the ONLY way to force `mountPreset`
 * to re-run for an already-live agent: `select()` refuses any started session
 * and `recompose()` is a no-op for the current generation (see
 * `.butler/evidence/tool-recovery.md` §2). Disposing an agent cancels its turn,
 * so every guard below exists to make sure that only happens deliberately.
 *
 * @param sessionId - target session.
 * @param ownSessionId - caller, which must never repair itself mid-turn.
 * @param status - live agent status, or 'idle' for a handle we resumed ourselves.
 * @param hasPersistence - whether `sessionPersistence` is mounted (resume needs it).
 * @param currentlyMissing - core tools missing right now; empty means "already healthy".
 * @param force - caller override for a running session.
 * @returns refusal text, or undefined when the repair may run.
 */
export function toolRepairRefusal({ sessionId, ownSessionId, status, hasPersistence, currentlyMissing, force }) {
  if (!sessionId) return '`targetSessionId` must be a non-empty string'
  if (ownSessionId !== undefined && sessionId === ownSessionId) {
    return `refusing to repair ${sessionId}: it is the session issuing this call. `
      + 'Disposing the caller would cancel the very turn making the request; repair it from another session.'
  }
  if (currentlyMissing !== undefined && Array.isArray(currentlyMissing) && currentlyMissing.length === 0) {
    return `nothing to repair on ${sessionId}: every core tool is already present`
  }
  if (hasPersistence === false) {
    return 'cannot repair: session persistence is not configured, so the disposed agent could not be resumed'
  }
  if (status === 'running' && force !== true) {
    return `refusing to repair ${sessionId}: the session is RUNNING and a repair disposes the agent, `
      + 'which cancels the current turn. Wait for it to go idle, or pass `force: true` if losing that turn is acceptable.'
  }
  return undefined
}

/** Render the outcome of a tool-set repair. */
export function formatToolRepairResult({ sessionId, before, after, repaired, reason }) {
  const list = names => (names.length === 0 ? 'none' : names.join(', '))
  if (!repaired) {
    return `Tool-set repair on ${sessionId} did NOT fix the session: ${reason || 'unknown reason'}\n`
      + `  before: ${before.length === 0 ? 'all core tools present' : 'missing ' + list(before)}\n`
      + `  after:  ${after.length === 0 ? 'all core tools present' : 'missing ' + list(after)}`
  }
  return `Tool-set repair on ${sessionId} succeeded (dispose → resume re-mounted the preset subtree).\n`
    + `  before: missing ${list(before)}\n`
    + '  after:  all core tools present\n'
    + 'The session keeps its full history; the next message it receives will see `pwsh`/`read`/`write` again.'
}