/**
 * Super Butler pure logic: formatting and state decisions with no Harness
 * imports, so the shipped test suite can exercise them with plain Node.
 * @module @local/dsh-butler/logic
 */

/** Truncate text, marking the omission. */
export function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/** Count project plan steps per status. */
export function countStatuses(steps) {
  const counts = { pending: 0, inProgress: 0, completed: 0 }
  for (const step of steps) {
    if (step.status === 'pending') counts.pending++
    else if (step.status === 'in_progress') counts.inProgress++
    else counts.completed++
  }
  return counts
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
export function failureAdvice(code, status) {
  const c = String(code || 'UNKNOWN').toUpperCase()
  if (c === 'RATE_LIMIT' || status === 429) return '限流，稍等或换模型'
  if (c === 'AUTH' || c === 'MISSING_CREDENTIAL' || c === 'INVALID_CREDENTIAL'
    || c === 'ACCOUNT_SIGN_IN_REQUIRED' || c === 'ACCOUNT_TOKEN_INVALID'
    || status === 401 || status === 403) return '凭据问题，重试无用，需检查 API key / 账户配置'
  if (c === 'QUOTA' || c === 'ACCOUNT_QUOTA') return '余额耗尽，需充值或换 provider'
  if (c === 'CONTENT_REFUSED' || status === 422) return '内容被拒，修改输入后重试'
  if (c === 'CONTEXT_WINDOW_EXCEEDED') return '上下文超限，压缩该会话（butler_compact）或开新会话'
  if (c === 'UNKNOWN_MODEL' || c === 'NO_ADAPTER' || c === 'MODEL_UNSUPPORTED'
    || c === 'DISCOVERY_FAILED' || c === 'DISCOVERY_UNSUPPORTED' || c.startsWith('INVALID_MODEL')) {
    return '模型路由无效，换模型'
  }
  if (c === 'TIMEOUT' || c === 'TRANSPORT' || c === 'SERVER' || c === 'STREAM_CLOSED'
    || c === 'MALFORMED_RESPONSE' || c === 'EMPTY_RESPONSE' || c === 'PI_AI_ERROR'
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
  lines.push(`建议：${failureAdvice(code, status)}`)
  return lines.join('\n')
}

/**
 * Render the alert for a request that produced NO token beyond the threshold.
 * @param stuck - the in-flight state (provider/model/effort when known).
 * @param sessionId - the stuck session.
 * @param now - detection epoch milliseconds.
 * @returns the alert text queued to the butler.
 */
export function formatStuckAlert({ sessionId, route, turn, step, startedAt, now }) {
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000))
  const lines = [
    '🚨 模型无响应（疑似卡死）',
    `会话：${sessionId}`,
    `请求已发出 ${seconds} 秒，零 token 返回（宿主自动重试窗口约 60 秒，判断其未能自行恢复）`,
  ]
  if (route) lines.push(`路由：${route}`)
  if (turn !== undefined) lines.push(`位置：turn ${turn} step ${step}`)
  lines.push(`时间：${new Date(now).toISOString()}`)
  lines.push('建议：打开该会话中断本回合，然后降低 effort 或换模型重试。')
  lines.push('（本告警只报告，不会中断该会话。）')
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
  lines.push('核对请读 .butler/evidence/*.md、session-search 或原始会话日志——绝不用 turn outline 预览。')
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
 * Decide whether a caller may use butler tools, including identity MIGRATION
 * across a session fork.
 *
 * A message-rewind fork produces a NEW session id with no `parentSession`
 * lineage (the controller's fork path never records one), so a strict equality
 * check permanently disables the butler after any edit/rewind. The migration
 * rule below is deliberately narrow to avoid widening the authority:
 *
 *   'allow'     — the caller IS the registered butler;
 *   'migrate'   — the caller shares the registered butler's cwd, was created
 *                 AFTER it was registered, and is a ROOT session (a rewound
 *                 continuation of the same working conversation);
 *   'deny'      — everything else, including subagents and other sessions.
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
}) {
  if (!registeredSessionId) {
    return { action: 'deny', reason: 'no butler is registered yet; the user initializes one with /butler in the intended session' }
  }
  if (callerSessionId === registeredSessionId) return { action: 'allow' }
  // Migration is only for a forked continuation of the SAME conversation:
  // same workspace directory, created after registration, and a root session
  // (subagents inherit their root and must never seize the role).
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
    reason: 'the registered butler session was replaced (session fork/rewind); butler identity migrated to this session',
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
 * EXCLUDES butler_* / plan_* / MCP / working_directory: those are registered on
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

/** Render the tool-set degradation alert the butler relays to the user. */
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
    + '\n原因：预设插件树挂载时部分插件仍在等待 Host 服务，被标为 pending 而未就绪'
    + '\n（DSH 已知行为，非损坏，通常 1-3 轮内自愈）'
    + '\n建议：**直接在该会话再发一条消息**，不要新开会话——'
    + '下一个 turn 会重新挂载预设树，核心工具通常恢复。'
    + '若连续 3 轮仍缺，再考虑新开会话。'
}