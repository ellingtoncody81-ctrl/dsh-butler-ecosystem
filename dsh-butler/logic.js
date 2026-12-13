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