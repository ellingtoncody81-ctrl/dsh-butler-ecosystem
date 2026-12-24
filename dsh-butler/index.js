/**
 * Super Butler — the user's global coordinator above project leads.
 *
 * One dedicated butler session chats with the user, reports global progress
 * (live sessions + health flags), delivers refined briefs to ANY session through a
 * briefs to ANY session through a durable outbox, and receives alerts when a
 * session hits consecutive model-request failures. Patterns follow the
 * official dsh-superagent prototype (Router/Worker, durable effects queue,
 * relay/notice delivery), adapted to local chat-driven multi-project work.
 *
 * Named exports preserve loader injection metadata (no default export).
 * @module @local/dsh-butler
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir, freemem, totalmem } from 'node:os'
import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { truncate, formatRoute, shouldPruneHealth, observeStatus, runningTimeOf, observeTurnStopping, stallNoticeDue, butlerIdentityDecision, compactRefusal, compactTokenDelta, firstTokenStuckDue, formatFailureAlert, formatStuckAlert, formatRecoveryNotice, formatCompletionAlert, shortId, toolSetHealth, toolSetAlertDue, formatToolSetAlert, toolRepairRefusal, formatToolRepairResult, memoryPressureProblem, memoryAlertDue, stuckAlertAlreadyRaised,
  errorInterruptDue, formatInterruptedTurnAlert, authorizedQuestionAnswer, createQuestionWaiter, butlerQuestionAnswer,
  credentialFailure, credentialState, modelErrorFromEvent, TOOL_CONVENTIONS_SECTION,
  sessionShortId,
  pluginManagerGuardReason, resolveSessionReference, formatSessionReferenceError, isVerifiedForkOf,
  buildColdSessionRows, sessionTitleText, sessionTitleFromSummary,
  subagentModelSwitchProblem, SESSION_LOG_FILE, decodeSessionLogFrames, selectAssistantReplies,
  clipReplyText, LARGE_REPLY_CHARS,
  isSubagentSessionHeader, rootSessionIdOf, subagentColdWakeRefusal, goalResumeHint,
  parseCrashReport, formatCrashReportNotice } from './logic.js'

export const name = 'butler'
export const inject = ['tools', 'storageDomain', 'agents', 'systemPrompt', 'workingDirectory', 'timer', 'subagents']

/**
 * How long after an identity migration a migration BACK to the previous holder
 * counts as a misfire and is rolled back instead of persisted. Two sessions
 * passing the role back and forth is always a bug, never a fork.
 */
const IDENTITY_BOUNCE_MS = 10 * 60 * 1000

/** Plugin configuration. */
export const Config = z.object({
  /** Consecutive model-request failures in one session before an alert is queued to the butler. */
  errorAlertThreshold: z.number().min(1).default(3),
  /** Outbox delivery pass interval in milliseconds. */
  deliveryIntervalMs: z.number().min(250).default(3000),
  /** Minutes a running session may go without completing a turn before a stall alert. */
  stallMinutes: z.number().min(1).default(15),
  /**
   * Milliseconds a model request may run WITHOUT producing any token before a
   * long-silence alert. Default 5 minutes: a slow relay commonly takes 60-90s
   * or more to answer, so a single such stretch is normal, not a failure.
   * The alert fires at most once per (session, turn), across steps and retries.
   */
  firstTokenTimeoutMs: z.number().min(1000).default(300000),
  /** Empty by default. Only the local profile owner should add exact, non-authority question rules. */
  questionAnswerRules: z.array(z.object({
    sessionId: z.string().required(),
    questionId: z.string().required(),
    question: z.string().required(),
    answer: z.string().required(),
  })).default([]),
  questionAnswerTimeoutMs: z.number().min(1000).max(120000).default(90000),
  /** Owner 授权：规则未命中时把普通提问挂起交给登记管家动态决定；默认开启。 */
  questionDeferToButler: z.boolean().default(true),
  /** Warn the butler when free physical memory drops under the threshold (renderer-OOM sentinel). */
  memoryWatch: z.boolean().default(true),
  /** Free physical memory (MB) below which the memory warning fires. */
  memoryWatchFreeMb: z.number().min(64).default(1024),
  /** Interval (ms) between memory checks; keeps the sentinel near-zero cost. */
  memoryWatchIntervalMs: z.number().min(5000).default(60000),
  /** Watch the DSH Desktop logs folder for new crash reports and tell the butler. */
  crashWatch: z.boolean().default(true),
  /** Interval (ms) between crash-report scans. */
  crashWatchIntervalMs: z.number().min(5000).default(60000),
  /** At startup, report crash reports written within this window before the plugin loaded. */
  crashWatchLookbackMs: z.number().min(1000).default(600000),
})

const MAX_BRIEF = 8000
const REPORT_CHAR_BUDGET = 12000
const MAX_SESSIONS_IN_REPORT = 30
const MAX_COLD_SESSIONS_IN_REPORT = 20
const MAX_ATTEMPTS = 3

/** Every global tool registered below; hidden from non-butler agents via tools.restrict. */
const BUTLER_TOOL_NAMES = Object.freeze([
  'butler_report', 'butler_send', 'butler_models', 'butler_set_model', 'butler_set_team',
  'butler_new_session', 'butler_archive_session', 'butler_restore_session', 'butler_list_archived',
  'butler_delete_workspace', 'butler_answer_question', 'butler_compact', 'butler_repair_tools',
  'butler_tool_diagnose', 'butler_goal', 'butler_read_reply',
])

const outboxRecordSchema = zod.object({
  id: zod.string(),
  targetSessionId: zod.string(),
  fromSessionId: zod.string(),
  text: zod.string(),
  kind: zod.enum(['brief', 'alert']),
  createdAt: zod.number(),
  status: zod.enum(['pending', 'delivering', 'delivered', 'failed', 'canceled']),
  dedupeKey: zod.string().optional(),
  attempts: zod.number().optional(),
  deliveredAt: zod.number().optional(),
  /** Original user/butler input when a short prefix resolved to targetSessionId. */
  targetInput: zod.string().optional(),
  /** Set once a completed target turn consumed the delivered brief. */
  consumedAt: zod.number().optional(),
  /** Set when an aborted/cold turn put an unconsumed brief back to pending. */
  requeuedAt: zod.number().optional(),
  requeueReason: zod.string().optional(),
  /** Startup backlog cleanup: delivered-but-unconsumed rows are archived, never re-sent. */
  archivedAt: zod.number().optional(),
  archivedReason: zod.string().optional(),
  /** Human-readable failure classification and detail for failed deliveries. */
  failureReason: zod.string().optional(),
  failureDetail: zod.string().optional(),
})

const watchRecordSchema = zod.object({
  messageId: zod.string(),
  targetSessionId: zod.string(),
  brief: zod.string(),
  armedAt: zod.number(),
})

const healthRecordSchema = zod.object({
  sessionId: zod.string(),
  consecutiveErrors: zod.number(),
  lastError: zod.string(),
  lastErrorAt: zod.number(),
  lastTurnEndAt: zod.number(),
  /** Start of the CURRENT turn (set on each idle→running transition). */
  turnStartedAt: zod.number().optional(),
  /** Last observed lifecycle status, used to detect idle→running edges. */
  lastStatus: zod.enum(['idle', 'running']).optional(),
  lastSeen: zod.number(),
  stallAlerted: zod.boolean(),
  /** Last route seen for this session, so a failure can be attributed to provider/model. */
  lastRoute: zod.string().optional(),
  /** When the last model-failure alert fired, so recovery can be reported once. */
  alertedAt: zod.number().optional(),
  /** Last observed tool-set state, so one degradation alerts once per episode. */
  toolSetState: zod.enum(['ok', 'degraded']).optional(),
  /** When the tool-set degradation alert fired. */
  toolSetAlertedAt: zod.number().optional(),
  /** When the most recent model error surfaced; cleared by a clean turn. */
  turnErrorAt: zod.number().optional(),
  /** Structured last-error facts, so the interrupted-turn alert can name them. */
  lastErrorCode: zod.string().optional(),
  lastErrorStatus: zod.number().optional(),
  lastErrorRequestId: zod.string().optional(),
  /** When the interrupted-turn alert fired, for legacy episode display. */
  errorEpisodeAlertedAt: zod.number().optional(),
  /** Number of model failures observed in the CURRENT turn (attempts/streams/turn end). */
  turnFailureCount: zod.number().optional(),
  /** Last assistant/attempt finish-error time in the current turn. */
  attemptErrorAt: zod.number().optional(),
  /** Last turn number whose interrupted-turn alert was already sent. */
  interruptedTurnAlertedTurn: zod.number().optional(),
})

const registrySchema = zod.object({
  butlerSessionId: zod.string(),
  registeredAt: zod.number(),
  /** Previous butler session id when identity followed a fork/rewind. */
  migratedFrom: zod.string().optional(),
  /** When that migration happened. */
  migratedAt: zod.number().optional(),
})

/** Durable registry (global slot), message outbox, and persisted health.
 * Version 3 adds the pending-report watch queue so a dispatch armed before a
 * restart still wakes the butler; v1/v2 records stay valid. */
const butlerDomain = defineDomain({
  name: 'butler',
  version: 5,
  compatibleVersions: [1, 2, 3, 4],
  layout: 'per-record',
  global: { schema: registrySchema, initial: { butlerSessionId: '', registeredAt: 0 } },
  tables: {
    outbox: domainTable(outboxRecordSchema),
    health: domainTable(healthRecordSchema),
    watches: domainTable(watchRecordSchema),
    question_audit: domainTable(zod.object({
      targetSessionId: zod.string(),
      callId: zod.string(),
      actorSessionId: zod.string().optional(),
      actorCallId: zod.string().optional(),
      at: zod.number(),
      /** 代答提交的原文；超时委派等无答题人的记录不填。 */
      answer: zod.string().optional(),
      outcome: zod.enum([
        'attempted', 'waterfall-resolved', 'not-resolved',
        'delegated-timeout', 'delegated-cancel',
      ]),
    })),
    goal_audit: domainTable(zod.object({
      targetSessionId: zod.string(),
      action: zod.enum(['create', 'edit', 'pause', 'resume', 'complete', 'block']),
      beforePhase: zod.string().optional(),
      afterPhase: zod.string(),
      goalId: zod.string(),
      beforeRevision: zod.number().optional(),
      afterRevision: zod.number(),
      actorSessionId: zod.string(),
      at: zod.number(),
    })),
  },
})

const BUTLER_ROLE_TEXT = [
  '## Super Butler role',
  'You are the Super Butler: the user\'s SINGLE entry point and global coordinator across all sessions.',
  'The user only talks to you; never ask them to run commands, open sessions, or manage work themselves.',
  '- Dispatch: spawn project leads with the subagent tool (pass cwd), each with a brief: goal, scope, acceptance criteria,',
  '  report-back. At the delegation cap use butler_send. Use butler_send for existing independent sessions',
  '  (ids from butler_report).',
  '- Verify: progress is SELF-REPORTED. Before reporting done, check concrete evidence (files, test',
  '  output, worker reports); present unverified claims as unverified. Correct drift with a brief.',
  '- Reading results: never treat a turn outline / response preview as a complete answer — it is a ~120-character',
  '  sidebar snippet. Use butler_read_reply for the full final answer, or read the raw session log; else say unverified.',
  '- Question cards: answer only ORDINARY ask_user_question cards delegated to you, via butler_answer_question',
  '  (say what you answered). Approval and plan-review intents always stay in the UI — never answer them.',
  '- Subagents: NEVER resume a subagent as an independent session (it loses team membership and fails with "agent has',
  '  no active runtime owner"). butler_send routes cold subagents through their root automatically; otherwise use the',
  '  root or ask the lead to re-dispatch.',
  '- Team mode: only ROOT sessions accept butler_set_team; a cold ROOT session is resumed and released automatically,',
  '  while a cold SUBAGENT is refused (use its root instead).',
  '- Goal mode: after an automatic failure stop, resume with butler_goal { action: "resume" } instead of sending',
  '  another "继续"; for a subagent, control its root\'s goal.',
  '- Alerts: [Butler alert] messages mean model failures, long turns, or stuck sessions — tell the user and propose action.',
  '- PROACTIVE REPORTING: a [Butler alert] naming "Dispatched session ... finished turn N" means a dispatched task just',
  '  finished. Your FIRST output to the user must be a short result report: what it produced and whether it succeeded,',
  '  failed, or is incomplete; do not wait to be asked. Format: "✅ <task>: <outcome>" or "⚠️ <task>: <what is missing>".',
  '- Long-turn / "no response yet" notices are INFORMATION, not orders: slow relays often take a minute or more. Look',
  '  for progress evidence (recent tool calls, events, advancing work) before reacting; never tell a session to stop,',
  '  roll back, or end its turn merely because time passed. Escalate only on repeated failures or no progress, naming',
  '  evidence.',
  '- Control: butler_models / butler_set_model (routes via list_subagent_models) and butler_set_team only on the user\'s',
  '  request; never call plugin_manager (the user reloads plugins). Report the old and new route.',
  '- Archiving: butler_archive_session hides a finished session (never deletes; refuses RUNNING — never stop a session',
  '  to bypass). butler_restore_session / butler_list_archived manage the list. butler_delete_workspace removes only',
  '  the sidebar registration; logs survive; it refuses while unarchived sessions remain or for your own workspace.',
  '- New sessions: "new session / new conversation / parallel work" = butler_new_session (an independent peer), never',
  '  the subagent tool. If unavailable, say so. Compact: butler_compact { targetSessionId } only while idle; report tokens.',
  '- After context compaction: re-anchor from butler_report; never redo completed work.',
  '- You coordinate and verify; delegate implementation to leads and workers.',
].join('\n')

/**
 * Register the butler tools, the health sentinel, the outbox delivery loop,
 * the butler role section, and the /butler command.
 * @param ctx - plugin context.
 * @param config - validated plugin configuration.
 */
export async function apply(ctx, config) {
  const domain = await ctx.storageDomain.open(butlerDomain)
  ctx.effect(() => () => domain.close())
  const outbox = domain.table('outbox')
  const healthTable = domain.table('health')

  // ---- Brief delivery lifecycle: delivered != consumed ----
  // Outbox 'delivered' only means the text was steered into the target inbox.
  // A COMPLETED turn consumes the briefs delivered since the previous turn end;
  // if a turn aborts or the session is disposed while briefs are still
  // unconsumed, put them back to pending so the next warm/open delivers them
  // again instead of silently losing the task.
  const briefTurnEndAt = new Map()
  const outboxRowsForTarget = (sessionId) => [...outbox.keys()]
    .map(key => outbox.get(key))
    .filter(message => message && message.targetSessionId === sessionId)
  const markDeliveredConsumed = async (sessionId, previousEnd, now) => {
    for (const message of outboxRowsForTarget(sessionId)) {
      if (message.status !== 'delivered' || message.consumedAt !== undefined) continue
      const deliveredAt = Number(message.deliveredAt) || 0
      if (deliveredAt <= previousEnd || deliveredAt > now) continue
      await outbox.update(message.id, current =>
        current.status === 'delivered' && current.consumedAt === undefined
          ? { ...current, consumedAt: now } : current)
    }
  }
  const requeueDelivered = async (sessionId, reason, previousEnd) => {
    const now = Date.now()
    for (const message of outboxRowsForTarget(sessionId)) {
      if (message.status !== 'delivered' || message.consumedAt !== undefined) continue
      const deliveredAt = Number(message.deliveredAt) || 0
      if (previousEnd !== undefined && (deliveredAt <= previousEnd || deliveredAt > now)) continue
      await outbox.update(message.id, current => {
        if (current.status !== 'delivered' || current.consumedAt !== undefined) return current
        const attempts = Number(current.attempts) || 0
        if (attempts >= MAX_ATTEMPTS) {
          return {
            ...current,
            status: 'failed',
            failureReason: 'delivery lost when session went cold',
            failureDetail: reason,
          }
        }
        return { ...current, status: 'pending', requeuedAt: now, requeueReason: reason }
      })
    }
  }
  const inspectBriefTurnEvent = (session, event) => {
    if (event?.type !== 'turn/end') return
    const sessionId = session.id
    const now = Number(event.time) || Date.now()
    const previousEnd = briefTurnEndAt.get(sessionId) ?? 0
    briefTurnEndAt.set(sessionId, now)
    const reason = event.data?.reason ?? event.reason
    if (reason?.kind === 'completed' || reason?.kind === 'max-tokens') {
      void markDeliveredConsumed(sessionId, previousEnd, now).catch(error =>
        ctx.logger.warn('butler: could not mark delivered briefs consumed for %s: %o', sessionId, error))
      return
    }
    if (reason?.kind === 'aborted') {
      const why = `turn aborted (${reason.reason?.kind ?? 'aborted'}) before the brief completed`
      void requeueDelivered(sessionId, why, previousEnd).catch(error =>
        ctx.logger.warn('butler: could not requeue unconsumed briefs for %s: %o', sessionId, error))
    }
  }

  // NOTE: no startup re-delivery of `delivered` messages. A previous experiment
  // re-queued every delivered-but-unconsumed brief on plugin restart; on
  // 2026-12-15 it re-sent 16 messages in one burst (delivered messages whose
  // target had not completed a turn before the restart). Delivery stays
  // at-least-once with a 3-attempt cap; restart must not replay `delivered`
  // records. Live turn aborts/disposals are still requeued by the handlers above.
  //
  // Startup backlog cleanup: delivered-but-unconsumed rows are historical
  // backlog (218 on 2026-12-15). They are never re-sent; archive them ONCE into
  // 'canceled' with archivedAt/archivedReason so they leave the active counters
  // and cannot queue again. Idempotent: rows already archived are skipped.
  const archiveDeliveredBacklog = async () => {
    let archived = 0
    for (const key of [...outbox.keys()]) {
      const message = outbox.get(key)
      if (!message || message.status !== 'delivered' || message.consumedAt !== undefined
        || message.archivedAt !== undefined) continue
      await outbox.update(key, current => {
        if (current.status !== 'delivered' || current.consumedAt !== undefined
          || current.archivedAt !== undefined) return current
        return {
          ...current,
          status: 'canceled',
          archivedAt: Date.now(),
          archivedReason: 'startup backlog cleanup: delivered-but-unconsumed is never re-sent',
        }
      }).catch(error => ctx.logger.warn('butler: could not archive delivered backlog %s: %o', key, error))
      archived += 1
    }
    if (archived > 0) ctx.logger.warn('butler: archived %d delivered-but-unconsumed outbox rows at startup (not re-sent)', archived)
  }
  void archiveDeliveredBacklog().catch(error =>
    ctx.logger.warn('butler: could not archive delivered backlog on startup: %o', error))

  // Cold-target waking: a resumed session is kept live so it stays visible in
  // the sidebar and can be opened at any time. Resuming loads the session but
  // starts NO turn and makes NO model call, so waking is side-effect free apart
  // from memory. The handle is retained for the life of the plugin (released on
  // unload) instead of being disposed after a short window: an auto-release made
  // the session reappear and then vanish from the sidebar, which the user
  // reported as broken behaviour.
  const warmed = new Map()

  // Per-session health, persisted so restarts keep error counts and stall baselines.
  const health = new Map()
  for (const key of [...healthTable.keys()]) {
    const record = healthTable.get(key)
    if (record) health.set(record.sessionId, { ...record })
  }
  const healthOf = (sessionId) => {
    let entry = health.get(sessionId)
    if (!entry) {
      entry = {
        sessionId, consecutiveErrors: 0, lastError: '', lastErrorAt: 0,
        lastTurnEndAt: Date.now(), turnStartedAt: undefined, lastStatus: 'idle',
        lastSeen: Date.now(), stallAlerted: false, toolSetState: 'ok', toolSetAlertedAt: 0,
      }
      health.set(sessionId, entry)
    }
    return entry
  }
  const persistHealth = (sessionId) => {
    const entry = health.get(sessionId)
    if (!entry) return
    healthTable.put(sessionId, { ...entry }).catch((error) => {
      ctx.logger.warn('butler: health persist failed for %s: %o', sessionId, error)
    })
  }

  // Crash recovery: a message persisted as 'delivering' was interrupted between
  // the durable intent and the steer; return it to pending (at-least-once,
  // attempt-capped). Receivers can dedupe by the short id in the prefix.
  for (const key of [...outbox.keys()]) {
    const message = outbox.get(key)
    if (message && message.status === 'delivering') {
      await outbox.update(key, current => ({ ...current, status: 'pending' }))
    }
  }

  const cwdOf = (session) => {
    try {
      return ctx.workingDirectory.get(session)
    } catch {
      return ''
    }
  }

  const sessionTitleOf = (session) => {
    try {
      const title = ctx.get('sessionTitle')?.get?.(session)?.title
      if (typeof title === 'string' && title.trim().length > 0) return title.trim()
    } catch { /* title is optional */ }
    return session.id
  }

  // ---- Session reference resolution (every targetSessionId-taking tool) ----
  // Prefer the official logical corpus (sessionQuery), with sessionPersistence,
  // the workspace registry, and live agents as fallbacks/enrichment. A guessed
  // id is never queued: resolution happens before any action or outbox write.
  const collectSessionIndex = async (signal) => {
    const map = new Map()
    const add = (entry) => {
      if (!entry || typeof entry.id !== 'string' || entry.id.length === 0) return
      const existing = map.get(entry.id)
      if (existing === undefined) {
        map.set(entry.id, {
          id: entry.id,
          cwd: typeof entry.cwd === 'string' ? entry.cwd : '',
          workspace: typeof entry.workspace === 'string' ? entry.workspace : '',
          title: typeof entry.title === 'string' ? entry.title : undefined,
          live: entry.live === true,
          persisted: entry.persisted === true,
          listed: entry.listed === true,
          archived: entry.archived === true,
          // Kept verbatim so callers can tell a subagent session (origin /
          // parentSession) from an independent root before any cold resume.
          header: entry.header,
        })
        return
      }
      if (!existing.cwd && typeof entry.cwd === 'string' && entry.cwd.length > 0) existing.cwd = entry.cwd
      if (!existing.workspace && typeof entry.workspace === 'string' && entry.workspace.length > 0) existing.workspace = entry.workspace
      if (!existing.title && typeof entry.title === 'string' && entry.title.length > 0) existing.title = entry.title
      if (existing.header === undefined && entry.header !== undefined) existing.header = entry.header
      existing.live = existing.live || entry.live === true
      existing.persisted = existing.persisted || entry.persisted === true
      existing.listed = existing.listed || entry.listed === true
      existing.archived = existing.archived || entry.archived === true
    }
    let queryWorked = false
    try {
      const query = ctx.get('sessionQuery')
      if (typeof query?.listSessions === 'function') {
        const records = await query.listSessions(signal)
        for (const record of records ?? []) {
          const header = record?.header
          if (!header || typeof header.id !== 'string' || header.id.length === 0) continue
          add({
            id: header.id,
            cwd: typeof header.cwd === 'string' ? header.cwd : '',
            title: typeof header.title === 'string' ? header.title : undefined,
            header,
            live: record.live === true,
            persisted: record.persisted === true,
          })
        }
        queryWorked = true
      }
    } catch (error) {
      ctx.logger.warn('butler: sessionQuery.listSessions failed; using fallback session sources: %o', error)
    }
    if (!queryWorked) {
      try {
        const persistence = ctx.get('sessionPersistence')
        if (typeof persistence?.list === 'function') {
          const snapshots = await persistence.list(signal)
          for (const snapshot of snapshots ?? []) {
            const header = snapshot?.header
            if (!header || typeof header.id !== 'string' || header.id.length === 0) continue
            add({
              id: header.id,
              cwd: typeof header.cwd === 'string' ? header.cwd : '',
              title: typeof header.title === 'string' ? header.title : undefined,
              header,
              persisted: true,
            })
          }
        }
      } catch (error) {
        ctx.logger.warn('butler: sessionPersistence.list failed: %o', error)
      }
    }
    try {
      const registry = ctx.get('workspaceRegistry')
      const workspaces = typeof registry?.list === 'function' ? registry.list() : []
      for (const workspace of workspaces ?? []) {
        for (const id of workspace.sessionIds ?? []) {
          add({
            id,
            workspace: typeof workspace.path === 'string' ? workspace.path : '',
            listed: true,
          })
        }
      }
      for (const id of registry?.archivedSessionIds ?? []) add({ id, archived: true, listed: true })
    } catch (error) {
      ctx.logger.warn('butler: workspaceRegistry.list failed while indexing sessions: %o', error)
    }
    try {
      for (const agent of ctx.agents.list()) {
        add({ id: agent.session.id, cwd: cwdOf(agent.session), live: true })
      }
    } catch (error) {
      ctx.logger.warn('butler: agents.list failed while indexing sessions: %o', error)
    }
    for (const entry of map.values()) {
      if (!entry.workspace && entry.cwd) entry.workspace = entry.cwd
    }
    return [...map.values()]
  }

  /**
   * Resolve a full session id or unique prefix against the live+persisted
   * catalogue. Throws an actionable error with candidates on a miss/ambiguity.
   * @returns {{ requestedSessionId, sessionId, session, resolvedFrom, liveAgent }}
   */
  const resolveTargetSession = async (input, { signal } = {}) => {
    const raw = String(input ?? '').trim()
    if (raw.length === 0) throw new Error('`targetSessionId` must be a non-empty string')
    if (sessionShortId(raw) === undefined) {
      throw new Error(`invalid targetSessionId (path traversal or unsupported characters): ${raw}`)
    }
    const sessions = await collectSessionIndex(signal)
    const result = resolveSessionReference(raw, sessions)
    if (!result.ok) throw new Error(formatSessionReferenceError(result))
    return {
      requestedSessionId: raw,
      sessionId: result.session.id,
      session: result.session,
      resolvedFrom: result.resolvedFrom,
      liveAgent: ctx.agents.get(result.session.id),
    }
  }

  /**
   * Session headers across the persisted catalogue, keyed by session id.
   * Used to tell a subagent session from an independent root and to walk the
   * creator chain up to the root. Read-only: resumes nothing.
   */
  const sessionHeaderMap = async (signal) => {
    const map = new Map()
    try {
      const query = ctx.get('sessionQuery')
      if (typeof query?.listSessions === 'function') {
        for (const record of await query.listSessions(signal) ?? []) {
          const header = record?.header
          if (header && typeof header.id === 'string' && header.id.length > 0) map.set(header.id, header)
        }
      }
    } catch (error) {
      ctx.logger.warn('butler: could not list session headers: %o', error)
    }
    return map
  }

  /** Whether a session is a subagent, and (when so) which root it belongs to. */
  const coldWakePicture = async (sessionId, signal) => {
    const headers = await sessionHeaderMap(signal)
    const header = headers.get(sessionId)
    return {
      header,
      isSubagent: isSubagentSessionHeader(header),
      rootSessionId: rootSessionIdOf(sessionId, headers),
    }
  }

  /**
   * Guard for cold-wake entry points other than butler_send (which routes a
   * subagent's brief through its root): resuming a subagent on its own leaves
   * it without resident activation, so team tools fail with "agent has no
   * active runtime owner" and the lead cannot address it. Refuse with a hint
   * instead of silently breaking the tree.
   */
  const refuseIndependentSubagentWake = async ({ sessionId, operation, signal, session }) => {
    let picture
    if (session?.header !== undefined) {
      const headers = await sessionHeaderMap(signal)
      picture = {
        isSubagent: isSubagentSessionHeader(session.header),
        rootSessionId: rootSessionIdOf(sessionId, headers),
      }
    } else {
      picture = await coldWakePicture(sessionId, signal)
    }
    if (!picture.isSubagent) return
    throw new Error(subagentColdWakeRefusal({
      sessionId, rootSessionId: picture.rootSessionId, operation,
    }))
  }

  /** Resume a session as a live handle with its preset mounted, retained in `warmed`. */
  const resumeWarm = async (sessionId, signal) => {
    const presets = ctx.get('agentPresets')
    const handle = await ctx.agents.resume({
      resumeSessionId: sessionId,
      signal,
      setup: async (agentCtx, agent) => {
        if (presets) await presets.mount(agentCtx, presets.presetForSession(agent.session) ?? undefined)
      },
    })
    const stale = warmed.get(sessionId)
    if (stale !== undefined) {
      warmed.delete(sessionId)
      await stale.dispose().catch(error =>
        ctx.logger.warn('butler: could not release stale warmed session %s: %o', sessionId, error))
    }
    warmed.set(sessionId, handle)
    return handle.agent
  }

  /**
   * Deliver a brief to a COLD subagent THROUGH its root.
   *
   * `ctx.subagents.prompt` restores the child under the live root's resident
   * tree (the same path the GUI uses for subagent prompts), so its team
   * membership and `send_message` keep working. The root is woken first when it
   * is cold (a root resumes normally as itself). The child is NEVER resumed on
   * its own here. On failure the message is left pending for retry unless the
   * error is terminal, in which case the caller reports it to the butler.
   * @returns {{ rootSessionId, rootWasCold, messageId, goalHint? }|undefined}
   */
  const deliverColdSubagentBrief = async (message, { prefix, signal }) => {
    const picture = await coldWakePicture(message.targetSessionId, signal)
    if (!picture.isSubagent) return undefined
    const rootSessionId = picture.rootSessionId
    const refuse = (detail) => {
      const error = new Error(`${detail} ${subagentColdWakeRefusal({
        sessionId: message.targetSessionId, rootSessionId, operation: 'deliver to',
      })}`)
      error.code = 'SUBAGENT_COLD_WAKE_REFUSED'
      return error
    }
    if (rootSessionId === undefined) throw refuse('the subagent root could not be resolved from its session headers.')
    const subagents = ctx.subagents ?? ctx.get('subagents')
    if (typeof subagents?.prompt !== 'function') {
      throw refuse(`this DSH build does not expose subagents.prompt, so the brief cannot be routed through root ${rootSessionId}.`)
    }
    let rootAgent = ctx.agents.get(rootSessionId)
    const rootWasCold = rootAgent === undefined
    if (rootWasCold) rootAgent = await resumeWarm(rootSessionId, signal)
    let receipt
    try {
      receipt = await subagents.prompt({
        requestId: randomUUID(),
        childSessionId: message.targetSessionId,
        delivery: 'queue',
        content: [{ type: 'text', text: prefix + message.text }],
      }, signal)
    } catch (error) {
      const code = String(error?.code ?? error?.name ?? '')
      const text = String(error?.message ?? error)
      const terminal = /NOT_RESUMABLE|UNAUTHORIZED|INPUT_CLOSED|ACTIVATION_CLOSING|NOT_FOUND/i.test(code)
        || /not resumable|no supported continuation|absent from its creator catalog|not a member of this subagent tree/i.test(text)
      const wrapped = refuse(`delivering to subagent ${message.targetSessionId} through its root ${rootSessionId} failed: ${text.slice(0, 240)}.`)
      if (!terminal) wrapped.code = 'SUBAGENT_DELIVERY_RETRY'
      throw wrapped
    }
    let goalHint
    try {
      const goals = ctx.get('goals')
      goalHint = goalResumeHint(goals === undefined ? undefined : goals.get?.(rootAgent))
    } catch (error) {
      ctx.logger.warn('butler: could not read the root goal for %s: %o', rootSessionId, error)
    }
    return { rootSessionId, rootWasCold, messageId: receipt?.messageId, goalHint }
  }

  // Official read-only cold-session data for butler_report. sessionQuery's
  // logical corpus decides which persisted sessions have no live Agent;
  // sessionController summaries (the sidebar's source) carry the title inside
  // projections.values.title and the last activity time. Missing titles fall
  // back to sessionQuery.readTitleSnapshots and finally the projection cache.
  // No call here resumes or activates a Session.
  const collectColdSessionEntries = async (signal) => {
    const query = ctx.get('sessionQuery')
    if (typeof query?.listSessions !== 'function') return []
    const records = await query.listSessions(signal)
    const liveIds = new Set(ctx.agents.list().map(agent => agent.session.id))
    const archived = new Set(ctx.get('workspaceRegistry')?.archivedSessionIds ?? [])
    const coldRecords = (records ?? []).filter(record => {
      const header = record?.header
      return header && typeof header.id === 'string' && header.id.length > 0
        && !liveIds.has(header.id)
        && header.origin !== 'subagent'
    })
    if (coldRecords.length === 0) return []
    const summaries = new Map()
    try {
      const controller = ctx.get('sessionController')
      if (typeof controller?.list === 'function') {
        const value = await controller.list({}, signal)
        for (const summary of value?.items ?? []) {
          if (summary && typeof summary.sessionId === 'string') summaries.set(summary.sessionId, summary)
        }
      }
    } catch (error) {
      ctx.logger.warn('butler: could not read session summaries for cold list: %o', error)
    }
    const titles = new Map()
    for (const record of coldRecords) {
      const title = sessionTitleFromSummary(summaries.get(record.header.id))
      if (title) titles.set(record.header.id, title)
    }
    const missing = coldRecords.map(record => record.header.id).filter(id => !titles.has(id))
    if (missing.length > 0 && typeof query.readTitleSnapshots === 'function') {
      try {
        const snapshots = await query.readTitleSnapshots(missing, signal)
        for (const result of snapshots ?? []) {
          if (result?.status !== 'fulfilled' || typeof result.sessionId !== 'string') continue
          const title = sessionTitleText(result.value?.title)
          if (title) titles.set(result.sessionId, title)
        }
      } catch (error) {
        ctx.logger.warn('butler: could not read title snapshots for cold list: %o', error)
      }
    }
    const stillMissing = coldRecords.map(record => record.header.id).filter(id => !titles.has(id))
    for (const id of stillMissing) {
      try {
        const file = path.join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions', `${id}.json`)
        const parsed = JSON.parse(await readFile(file, 'utf8'))
        const title = sessionTitleText(parsed?.record?.rows?.title?.val)
        if (title) titles.set(id, title)
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          ctx.logger.warn('butler: could not read cached title for %s: %o', id, error)
        }
      }
    }
    return coldRecords.map(record => {
      const summary = summaries.get(record.header.id)
      return {
        id: record.header.id,
        workspace: record.header.cwd ?? summary?.cwd ?? '',
        title: titles.get(record.header.id),
        updatedAt: summary?.updatedAt ?? record.header.createdAt,
        archived: archived.has(record.header.id),
      }
    })
  }

  /**
   * Check whether a provider route currently has usable credentials. Reads the
   * route's declared apiKeyEnv/nativeAuth from the live settings + LLM
   * directories, then asks the credentials service only for presence (never
   * the secret value). OAuth routes are checked through their stored record.
   * @returns {{status: 'ok'|'missing'|'unknown', refs: string[], oauth: boolean}}
   */
  const providerCredentialStatus = async (provider) => {
    const llm = ctx.get('llm')
    const credentials = ctx.get('credentials')
    const settings = ctx.get('settings')
    const configurable = llm?.listConfigurableProviders?.().find(entry => entry.provider === provider)
    let profile
    if (configurable && settings) {
      try {
        const namespaces = settings.describe({ redactSecrets: true })
        profile = namespaces.find(namespace => namespace.ns === configurable.settingsNs)?.value
        for (const key of configurable.settingsPath ?? []) {
          profile = typeof profile === 'object' && profile !== null ? Reflect.get(profile, key) : undefined
        }
      } catch (error) {
        ctx.logger.warn('butler: could not read settings for provider %s: %o', provider, error)
      }
    }
    const profileApiKey = profile !== null && typeof profile === 'object' ? Reflect.get(profile, 'apiKeyEnv') : undefined
    const apiKeyEnv = typeof profileApiKey === 'string' && profileApiKey.length > 0
      ? profileApiKey : (provider === 'deepseek-official' ? 'DEEPSEEK_API_KEY' : undefined)
    const nativeAuth = configurable?.nativeAuth
      ?? (provider === 'deepseek-account' ? { env: [], oauth: true } : undefined)
    const refs = []
    if (apiKeyEnv !== undefined) refs.push(apiKeyEnv)
    else if (Array.isArray(nativeAuth?.env)) refs.push(...nativeAuth.env.filter(ref => typeof ref === 'string' && ref.length > 0))
    const configuredRefs = []
    for (const ref of refs) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) continue
      try {
        const configured = credentials !== undefined
          ? (await credentials.describe(ref)).configured
          : (typeof process !== 'undefined' && typeof process.env[ref] === 'string' && process.env[ref].length > 0)
        if (configured) configuredRefs.push(ref)
      } catch (error) {
        ctx.logger.warn('butler: credential probe failed for %s ref %s: %o', provider, ref, error)
      }
    }
    let oauthConfigured = false
    const oauthKey = provider === 'deepseek-account'
      ? 'deepseek-account-platform/default'
      : nativeAuth?.oauth ? `llm-pi-ai/${provider}` : undefined
    if (oauthKey !== undefined && credentials !== undefined) {
      try {
        oauthConfigured = (await credentials.describeRecord(oauthKey)).configured
      } catch (error) {
        ctx.logger.warn('butler: OAuth credential probe failed for %s: %o', provider, error)
      }
    }
    return credentialState({ apiKeyEnv, nativeAuth }, { configuredRefs, oauthConfigured })
  }
  /** Human-readable marker used by butler_models for one route availability. */
  const credentialMarker = (availability) => {
    if (availability?.status === 'missing') {
      const reason = availability.refs.length > 0
        ? `: ${availability.refs.join(', ')}`
        : availability.oauth ? ': OAuth sign-in required' : ''
      return ` [no credential${reason}]`
    }
    return availability?.status === 'unknown' ? ' [credential unverified]' : ''
  }

  // Global tool-use convention. The plugin is mounted unscoped (profile-level
  // bundle), so ctx.systemPrompt.section() registers in the GLOBAL prompt layer:
  // every agent in every workspace receives it, not just the registered butler.
  // The workspace AGENTS.md copy stays as a deliberate second layer.
  ctx.effect(() => ctx.systemPrompt.section({
    name: TOOL_CONVENTIONS_SECTION.name,
    order: TOOL_CONVENTIONS_SECTION.order,
    interpolate: false,
    text: TOOL_CONVENTIONS_SECTION.text,
  }))

  // Butler role section lifecycle: registered by the user /butler command,
  // re-registered for the recorded butler session on activation and creation.
  const roleDisposers = new Map()
  const registerRole = (agent) => {
    if (roleDisposers.has(agent)) return
    const disposer = agent.ctx.effect(() => agent.ctx.systemPrompt.section({
      name: 'butler:role',
      order: 9300,
      interpolate: false,
      text: BUTLER_ROLE_TEXT,
    }))
    roleDisposers.set(agent, disposer)
  }
  /**
   * Remove the butler role prompt from an agent that no longer holds (or may
   * claim) the role. Without this, a session displaced by /butler or by an
   * identity migration kept receiving "You are the Super Butler" instructions
   * even though its tools were hidden and the guard denied them.
   */
  const unregisterRole = (agent) => {
    const disposer = roleDisposers.get(agent)
    if (disposer === undefined) return
    roleDisposers.delete(agent)
    try { disposer() } catch (error) {
      ctx.logger.warn('butler: could not remove the butler role from %s: %o', agent?.session?.id, error)
    }
  }

  /** Queue an alert message to the registered butler (never to the subject itself). */
  // Pending-report watches, persisted in the watches table. Keyed by messageId
  // so several briefs to the SAME target queue up instead of overwriting each
  // other, and a dispatch armed before a restart survives it.
  const watches = domain.table('watches')
  const watchKeysOf = (targetSessionId) => [...watches.keys()]
    .filter(key => watches.get(key)?.targetSessionId === targetSessionId)
  const armWatch = async (message) => {
    await watches.put(message.id, {
      messageId: message.id,
      targetSessionId: message.targetSessionId,
      brief: message.text,
      armedAt: Date.now(),
    }).catch(error => ctx.logger.warn('butler: could not persist watch %s: %o', message.id, error))
  }
  const disarmWatch = async (messageId) => {
    if (watches.get(messageId) !== undefined) {
      await watches.delete(messageId).catch(error =>
        ctx.logger.warn('butler: could not remove watch %s: %o', messageId, error))
    }
  }
  const reservedAlertKeys = new Set()
  const resolvedQuestionAlerts = new Set()
  const queueToButler = async (fromSessionId, text, dedupeKey) => {
    const registry = domain.global.get()
    if (!registry.butlerSessionId || registry.butlerSessionId === fromSessionId) return
    if (dedupeKey !== undefined) {
      if (reservedAlertKeys.has(dedupeKey) || resolvedQuestionAlerts.has(dedupeKey)
        || [...outbox.keys()].some(key => outbox.get(key)?.dedupeKey === dedupeKey)) return
      reservedAlertKeys.add(dedupeKey)
    }
    const id = randomUUID()
    try {
      await outbox.put(id, {
        id,
        targetSessionId: registry.butlerSessionId,
        fromSessionId,
        text,
        kind: 'alert',
        createdAt: Date.now(),
        status: 'pending',
        ...(dedupeKey === undefined ? {} : { dedupeKey }),
      })
      if (dedupeKey !== undefined && resolvedQuestionAlerts.has(dedupeKey)) await cancelQuestionAlert(id)
    } catch (error) {
      ctx.logger.warn('butler: failed to queue alert: %o', error)
    } finally {
      if (dedupeKey !== undefined) {
        reservedAlertKeys.delete(dedupeKey)
        resolvedQuestionAlerts.delete(dedupeKey)
      }
    }
  }

  // A pending ask_user_question must reach the registered butler as soon as
  // its tool/call is committed. Keys are session-scoped because call ids are
  // only unique within one session log. On activation, scan existing live logs
  // once so a card opened before this plugin mounted is not silently missed.
  const questionKey = (sessionId, callId) => `question:${sessionId}::${callId}`
  const cancelQuestionAlert = (id) => outbox.update(id, current => (
    current.status === 'pending' || current.status === 'delivering'
      ? { ...current, status: 'canceled' } : current
  )).catch(error => ctx.logger.warn('butler: could not cancel question alert %s: %o', id, error))
  const matchesQuestionAlert = (record, sessionId, callId) => record?.dedupeKey === questionKey(sessionId, callId)
    || (record?.kind === 'alert' && record.fromSessionId === sessionId
      && record.text.startsWith(`⚠️ 会话在等你回答\n会话：${sessionId}\ncallId：${callId}\n`))
  const clearQuestionAlert = (sessionId, callId) => {
    const key = questionKey(sessionId, callId)
    if (reservedAlertKeys.has(key)) resolvedQuestionAlerts.add(key)
    for (const id of outbox.keys()) {
      const record = outbox.get(id)
      if (!matchesQuestionAlert(record, sessionId, callId)) continue
      if (record.status !== 'pending' && record.status !== 'delivering') continue
      const cancellationKey = record.dedupeKey ?? id
      resolvedQuestionAlerts.add(cancellationKey)
      void cancelQuestionAlert(id).then(() => {
        if (!reservedAlertKeys.has(cancellationKey)) resolvedQuestionAlerts.delete(cancellationKey)
      })
    }
  }
  const questionAlertText = (sessionId, callId, questions) => {
    const lines = questions.map((question, index) => {
      const header = question.header !== undefined ? `[${String(question.header)}] ` : ''
      const detail = question.detail !== undefined ? `\n   detail: ${String(question.detail)}` : ''
      const options = Array.isArray(question.options) && question.options.length > 0
        ? `\n   选项：${question.options.map((option, optionIndex) => `${String.fromCharCode(65 + optionIndex)}. ${String(option.label)}`
          + `${option.description !== undefined ? ` — ${String(option.description)}` : ''}`).join(' / ')}`
        : ''
      const multi = question.multiSelect === true ? '\n   multiSelect: true' : ''
      return `${index + 1}. ${header}${String(question.question ?? '')} (id: ${String(question.id ?? '')})${detail}${options}${multi}`
    })
    return `⚠️ 会话在等你回答\n会话：${sessionId}\ncallId：${callId}\n${lines.join('\n')}`
      + `\n这可能是交由管家代答的提问（owner 授权）。先调用 butler_answer_question { targetSessionId: "${sessionId}" } 列出 pending；`
      + `若该 callId 列在其中，可用 butler_answer_question { targetSessionId: "${sessionId}", callId: "${callId}", answer: "..." } 回答`
      + '（每个问题一个答案，多个用 "; " 分隔；文本匹配选项 label 则选中该选项，否则作为自定义答案）。'
      + '不要代答批准工具调用/计划审批 intent 类提问。列表没有该 callId 时请提醒用户手动查看问题。不要把回复入队当作卡片已关闭。'
  }
  const alertQuestion = async (session, callId, rawArguments) => {
    const dedupeKey = questionKey(session.id, callId)
    if ([...outbox.keys()].some(id => matchesQuestionAlert(outbox.get(id), session.id, callId))) return
    let parsed
    try { parsed = typeof rawArguments === 'string' ? JSON.parse(rawArguments) : rawArguments } catch { return }
    const questions = Array.isArray(parsed?.questions) ? parsed.questions : []
    if (questions.length === 0) return
    await queueToButler(session.id, questionAlertText(session.id, callId, questions), dedupeKey)
  }
  const isPendingQuestionResult = (data) => {
    const content = data?.message?.content
    const text = Array.isArray(content) ? content.find(block => block?.type === 'text')?.text : content
    try { return JSON.parse(text)?.pending === true } catch { return false }
  }
  const questionEvent = (event) => {
    const data = event?.data
    if (event?.type === 'tool/call' && data?.name === 'ask_user_question' && data.callId !== undefined) {
      return { kind: 'open', id: String(data.callId), args: data.arguments }
    }
    if (event?.type === 'tool/result') {
      const id = data?.message?.toolCallId ?? data?.callId
      if (id !== undefined) return { kind: isPendingQuestionResult(data) ? 'continued' : 'result', id: String(id) }
    }
    if (event?.type === 'user/message' && data?.source?.kind === 'user-question-reply') {
      return { kind: 'admitted', id: String(data.source.callId) }
    }
  }
  const foldQuestionEvents = (events) => {
    const calls = new Map()
    for (const event of events) {
      const change = questionEvent(event)
      if (!change) continue
      if (change.kind === 'open') calls.set(change.id, change)
      else {
        const current = calls.get(change.id)
        if (current && current.kind !== 'closed' && (change.kind !== 'admitted' || current.kind === 'continued')) {
          calls.set(change.id, { ...current, kind: change.kind === 'continued' ? 'continued' : 'closed' })
        }
      }
    }
    return calls
  }
  const inspectQuestionEvent = (session, event) => {
    const change = questionEvent(event)
    if (change?.kind === 'open') {
      void alertQuestion(session, change.id, change.args).catch(error =>
        ctx.logger.warn('butler: question alert failed for %s: %o', session.id, error))
    } else if (change?.kind === 'result' || (change?.kind === 'admitted'
      && foldQuestionEvents(session.snapshotEvents()).get(change.id)?.kind === 'closed')) {
      clearQuestionAlert(session.id, change.id)
    }
  }
  const scanPendingQuestionEvents = (session, events) => {
    for (const call of foldQuestionEvents(events).values()) {
      if (call.kind === 'closed') clearQuestionAlert(session.id, call.id)
      else void alertQuestion(session, call.id, call.args).catch(error =>
        ctx.logger.warn('butler: pending question scan failed for %s: %o', session.id, error))
    }
  }
  const questionWaiters = new Map()
  const questionAudit = domain.table('question_audit')
  const goalAudit = domain.table('goal_audit')
  const answerRules = config.questionAnswerRules ?? []
  const deferToButler = config.questionDeferToButler !== false
  const questionOrigin = new AsyncLocalStorage()
  if (answerRules.length || deferToButler) ctx.effect(() => {
    let active = true
    const offExecute = ctx.on('tools/execute', async (exec, next) => {
      // Capture only the normal top-level tool. Clear inherited attribution
      // for any nested dispatch, including approval and plan tools.
      const origin = exec.name === 'ask_user_question' && !exec.parent && exec.agent && exec.callId
        ? { agent: exec.agent, callId: String(exec.callId), used: false } : undefined
      try { return await questionOrigin.run(origin, next) }
      finally { if (origin) origin.used = true }
    }, { global: true })
    const offRequest = ctx.on('user-questions/request', async (request, next) => {
      const origin = questionOrigin.getStore()
      if (!active || !origin || origin.used || request.agent !== origin.agent || !request.signal
        || request.wait?.timed || (request.wait && String(request.wait.callId) !== origin.callId)) return next()
      origin.used = true
      const session = origin.agent.session
      const actorSessionId = domain.global.get().butlerSessionId
      const butlerLive = !!actorSessionId && actorSessionId !== session.id && !!ctx.agents.get(actorSessionId)
      // Approval and plan-review intents grant authority; they always stay in the UI flow.
      const hasIntent = request.questions.some(question => question.intent !== undefined)
      const allowedAnswer = butlerLive && !hasIntent
        ? authorizedQuestionAnswer(answerRules, session.id, request.questions) : undefined
      const defer = allowedAnswer === undefined && deferToButler && butlerLive && !hasIntent
      if (allowedAnswer === undefined && !defer) return next()
      if (request.signal.aborted) return next()
      const key = questionKey(session.id, origin.callId)
      if (questionWaiters.has(key)) return next()
      const waiter = createQuestionWaiter({
        signal: request.signal,
        timeoutMs: config.questionAnswerTimeoutMs ?? 90000,
        onFinish: () => questionWaiters.delete(key),
      })
      questionWaiters.set(key, { ...waiter, allowedAnswer, actorSessionId, agent: origin.agent, questions: request.questions })
      if (allowedAnswer === undefined) {
        // The tool/call event usually alerted first; this call dedupes by the
        // same key and supplies the full question shape if that alert missed.
        await queueToButler(session.id, questionAlertText(session.id, origin.callId, request.questions), key)
      }
      let answer
      try {
        answer = await waiter.result
      } catch (error) {
        const auditId = randomUUID()
        await questionAudit.put(auditId, {
          targetSessionId: session.id,
          callId: origin.callId,
          at: Date.now(),
          outcome: 'delegated-cancel',
        }).catch(auditError => ctx.logger.warn('butler: failed to record canceled question %s: %o', auditId, auditError))
        throw error
      }
      if (answer === undefined) {
        const auditId = randomUUID()
        await questionAudit.put(auditId, {
          targetSessionId: session.id,
          callId: origin.callId,
          at: Date.now(),
          outcome: 'delegated-timeout',
        }).catch(error => ctx.logger.warn('butler: failed to record question delegation %s: %o', auditId, error))
        return next()
      }
      return answer
    }, { global: true, prepend: true })
    return () => {
      active = false
      offRequest()
      offExecute()
      for (const waiter of questionWaiters.values()) waiter.delegate()
    }
  })
  const scanAllLiveQuestions = () => {
    for (const agent of ctx.agents.list()) {
      try {
        scanPendingQuestionEvents(agent.session, agent.session.snapshotEvents())
      } catch (error) {
        ctx.logger.warn('butler: could not rescan questions for %s: %o', agent.session.id, error)
      }
    }
  }

  ctx.effect(() => {
    const offReport = ctx.tools.register(defineTool({
      name: 'butler_report',
      description: 'Aggregate a global progress report: live sessions '
        + 'with their status and health flags, a read-only cold sessions list (persisted sessions with no live Agent; '
        + 'archived sessions excluded, newest activity first), and the brief/alert outbox. Restricted to the registered '
        + 'butler session. Use it to answer the user\'s "how is everything going" and to find target session ids for butler_send.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { report: { type: 'string', required: true } },
        },
        render: (_args, value) => [{ type: 'text', text: value.report }],
      },
      isConcurrencySafe: () => true,
      async execute(_args, exec) {
        const lines = ['# Global progress report']
        if (exec.agent) lines.push(`This session: ${exec.agent.session.id}`)
        const registry = domain.global.get()
        lines.push(registry.butlerSessionId
          ? `Butler session: ${registry.butlerSessionId} (registered ${registry.registeredAt ? new Date(registry.registeredAt).toISOString() : 'unknown'})`
            + (registry.migratedFrom
              ? `\nNote: butler identity MIGRATED from ${registry.migratedFrom} at `
                + `${registry.migratedAt ? new Date(registry.migratedAt).toISOString() : 'unknown'} `
                + '(the previous session was replaced by a fork/rewind).'
              : '')
          : 'Butler: not registered yet (the user runs /butler in the intended session).')

        // Live sessions with health flags. Rows note when a workspace is shared by
        // several sessions, so parallel work is not mistaken for one project.
        const agents = ctx.agents.list()
        lines.push(`## Live sessions (${agents.length})`)
        const perWorkspace = new Map()
        for (const agent of agents) {
          const ws = cwdOf(agent.session)
          perWorkspace.set(ws, (perWorkspace.get(ws) || 0) + 1)
        }
        for (const agent of agents.slice(0, MAX_SESSIONS_IN_REPORT)) {
          const entry = health.get(agent.session.id)
          const flag = entry && entry.consecutiveErrors > 0 ? ` [!] ${entry.consecutiveErrors} consecutive model errors` : ''
          const seen = entry ? ` (last lifecycle event ${Math.max(0, Math.round((Date.now() - entry.lastSeen) / 1000))}s ago)` : ''
          const selection = agent.model.current()
          const route = selection
            ? ` ${selection.provider}/${selection.model}${selection.reasoningEffort ? `@${selection.reasoningEffort}` : ''}`
            : ''
          const shared = (perWorkspace.get(cwdOf(agent.session)) || 0) > 1
            ? ' (workspace shared with other sessions)' : ''
          lines.push(`- ${agent.session.id} [${agent.status}]${route} ${cwdOf(agent.session)}${shared}${flag}${seen}`)
        }
        if (agents.length > MAX_SESSIONS_IN_REPORT) lines.push(`…${agents.length - MAX_SESSIONS_IN_REPORT} more sessions omitted.`)

        // Cold sessions (read-only): helper reads the official index/summaries
        // and optional title fallbacks without activating any Session.
        try {
          const signal = exec.signal ?? new AbortController().signal
          const entries = await collectColdSessionEntries(signal)
          const cold = buildColdSessionRows(entries, { now: Date.now(), limit: MAX_COLD_SESSIONS_IN_REPORT })
          if (cold.total > 0) {
            lines.push(`## Cold sessions (${cold.total})`)
            for (const row of cold.rows) {
              lines.push(`- ${row.shortId}  ${row.workspace}  ${truncate(row.title, 80)}  ${row.age}`)
            }
            if (cold.omitted > 0) lines.push(`... and ${cold.omitted} more`)
          }
        } catch (error) {
          ctx.logger.warn('butler: could not build cold session list: %o', error)
        }

        // Recent health flags, including sessions no longer live.
        const now = Date.now()
        const flagged = [...health.entries()].filter(([, entry]) =>
          entry.consecutiveErrors > 0 || (entry.lastErrorAt > 0 && now - entry.lastErrorAt < 3600000))
        if (flagged.length > 0) {
          lines.push('## Health flags (last hour)')
          for (const [sessionId, entry] of flagged.slice(0, 15)) {
            const credential = credentialFailure(entry.lastErrorCode, entry.lastErrorStatus)
            lines.push(`- ${sessionId}: ${entry.consecutiveErrors} consecutive errors; `
              + `last: ${truncate(entry.lastError, 160)}`
              + (credential ? ' [credential issue]' : '')
              + (entry.lastErrorCode ? ` (code ${entry.lastErrorCode})` : ''))
          }
        }

        // Outbox state.
        const messages = [...outbox.keys()].map(key => outbox.get(key)).filter(Boolean)
        const pending = messages.filter(message => message.status === 'pending' || message.status === 'delivering')
        const delivered = messages.filter(message => message.status === 'delivered')
        const failed = messages.filter(message => message.status === 'failed')
        lines.push(`## Outbox: ${pending.length} pending, ${delivered.length} delivered, ${failed.length} failed (attempt cap)`)
        for (const message of pending.slice(0, 10)) {
          lines.push(`- pending ${message.kind} -> ${message.targetSessionId}: ${truncate(message.text, 100)}`)
        }
        if (pending.length > 10) lines.push(`…${pending.length - 10} more pending messages.`)
        for (const message of failed.slice(-10).reverse()) {
          const requested = message.targetInput && message.targetInput !== message.targetSessionId
            ? ` (requested ${message.targetInput})` : ''
          const reason = message.failureReason || 'delivery failed'
          const detail = message.failureDetail || message.text || ''
          lines.push(`- failed ${message.kind} -> ${message.targetSessionId}${requested}: ${reason} — ${truncate(String(detail), 120)}`)
        }
        if (failed.length > 10) lines.push(`…${failed.length - 10} older failed messages omitted.`)
        lines.push('delivered = queued into the target inbox, NOT consumed yet; it enters the target model context at its next step boundary '
          + 'and is marked consumed only when the target turn completes. Pending messages deliver when the target is live; '
          + 'the butler actively resumes cold targets (load only, no turn) to deliver them — no need for the user to open them first. '
          + 'A brief left unconsumed by an aborted/disposed turn returns to pending.')

        let report = lines.join('\n')
        if (report.length > REPORT_CHAR_BUDGET) {
          const cut = report.lastIndexOf('\n', REPORT_CHAR_BUDGET)
          report = `${report.slice(0, cut > 0 ? cut : REPORT_CHAR_BUDGET)}\n…[report truncated for length]`
        }
        return { report }
      },
    }))
    const offSend = ctx.tools.register(defineTool({
      name: 'butler_send',
      description: 'Queue a brief for ANOTHER session (any session of this Harness, live now or cold/persisted, including subagents). '
        + 'Restricted to the registered butler session. '
        + 'The durable outbox queues it within seconds; it enters the target\'s context at its next step boundary '
        + '(a long-running step delays this). For a cold ROOT or ordinary target the butler actively resumes it now (load only, no turn) and '
        + 'delivers the brief; no user action is needed. A cold SUBAGENT is never resumed on its own: the brief is delivered '
        + 'through its root\'s subagent tree so team membership (send_message/list_agents) keeps working; if the root is '
        + 'cold it is woken first. Write self-contained '
        + 'briefs: the target does not share this conversation. Get target session ids from butler_report. '
        + 'targetSessionId accepts a full id or a unique prefix (for example the 8-character short id); an unknown/ambiguous '
        + 'id is rejected immediately with candidates and is never queued. "delivered" means queued into the target inbox, NOT consumed.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Full session id or unique prefix (8-character short id is enough when unique). Resolved before queueing.',
        },
        text: {
          type: 'string',
          required: true,
          description: `The brief: context, requirement, and acceptance criteria, self-contained (max ${MAX_BRIEF} characters).`,
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            messageId: { type: 'string', required: true },
            targetSessionId: { type: 'string', required: true },
            requestedTargetSessionId: { type: 'string' },
            delivery: { type: 'string', required: true },
          },
        },
        render: (_args, value) => {
          const delivery = String(value.delivery ?? '')
          const resolvedInput = value.requestedTargetSessionId && value.requestedTargetSessionId !== value.targetSessionId
            ? value.requestedTargetSessionId : undefined
          const detail = delivery.startsWith('queued — ') ? delivery.slice('queued — '.length) : delivery
          const text = resolvedInput === undefined
            ? delivery
            : `queued for ${value.targetSessionId} (resolved from ${resolvedInput}) — ${detail}`
          return [{ type: 'text', text }]
        },
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const requestedTargetSessionId = String(args.targetSessionId ?? '').trim()
        const text = args.text.trim()
        if (!requestedTargetSessionId) throw new Error('invalid brief: `targetSessionId` must be a non-empty string')
        if (!text) throw new Error('invalid brief: `text` must be a non-empty string')
        if (text.length > MAX_BRIEF) throw new Error(`invalid brief: \`text\` exceeds ${MAX_BRIEF} characters`)
        const resolved = await resolveTargetSession(requestedTargetSessionId, { signal: exec.signal })
        const targetSessionId = resolved.sessionId
        const id = randomUUID()
        await outbox.put(id, {
          id,
          targetSessionId,
          targetInput: requestedTargetSessionId,
          fromSessionId: exec.agent ? exec.agent.session.id : '',
          text,
          kind: 'brief',
          createdAt: Date.now(),
          status: 'pending',
        })
        const live = resolved.liveAgent !== undefined
        const coldSubagent = !live && isSubagentSessionHeader(resolved.session?.header)
        return {
          messageId: id,
          targetSessionId,
          ...(requestedTargetSessionId === targetSessionId ? {} : { requestedTargetSessionId }),
          delivery: live
            ? 'queued — the brief enters the target\'s context at its next step boundary and is marked consumed only when that turn completes. NOT consumed yet.'
            : coldSubagent
              ? 'queued — this is a SUBAGENT session, so the brief will be delivered through its root\'s subagent tree (team membership preserved) instead of waking the child on its own; the brief enters the target\'s context at the next step boundary and is marked consumed only when that turn completes. NOT consumed yet.'
              : 'queued — butler is resuming the cold target now; the brief enters its context at the target\'s next step boundary and is marked consumed only when that turn completes. NOT consumed yet.',
        }
      },
    }))
    // Raw session logs are the only place an assistant's FINAL answer exists in
    // full: butler_report shows status only, and turn outlines are ~120-char
    // previews. This tool returns the real text, untruncated by default.
    const sessionLogRoot = () => {
      const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim().length > 0
        ? process.env.DSH_HOME.trim()
        : path.join(homedir(), '.dsh')
      return path.join(home, 'sessions')
    }
    const findSessionLog = async (sessionId) => {
      const root = sessionLogRoot()
      const bare = String(sessionId).replace(/^session-/, '')
      // Directory names are written both with and without the `session-` prefix
      // across DSH versions, so accept every spelling of the same id.
      const names = [...new Set([sessionId, bare, `session-${bare}`])]
      let workspaces
      try {
        workspaces = await readdir(root, { withFileTypes: true })
      } catch {
        return undefined
      }
      for (const workspace of workspaces) {
        if (!workspace.isDirectory()) continue
        for (const name of names) {
          const candidate = path.join(root, workspace.name, name, SESSION_LOG_FILE)
          try {
            const info = await stat(candidate)
            if (info.isFile()) return { path: candidate, size: info.size, workspace: workspace.name }
          } catch {
            // Try the next spelling; a missing log is reported by the caller.
          }
        }
      }
      return undefined
    }
    const offReadReply = ctx.tools.register(defineTool({
      name: 'butler_read_reply',
      description: 'Read the FINAL assistant reply text of ANOTHER session from its raw session log. '
        + 'Use this instead of turn outlines or a report summary when you need the actual answer body: '
        + 'butler_report only shows status, and a turn outline is a ~120-character preview. '
        + 'Returns the newest assistant message that contains TEXT; assistant messages that only call tools '
        + 'are skipped (the skip count is reported). The full text is returned UNTRUNCATED by default '
        + '(maxChars 0); pass a positive maxChars to cut it, and the value then says so explicitly. '
        + 'Restricted to the registered butler session. targetSessionId accepts a full id or a unique prefix; '
        + 'unknown/ambiguous ids are rejected with candidates. Reading never resumes or wakes the target.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Full session id or unique prefix (8-character short id is enough when unique).',
        },
        lastN: {
          type: 'integer',
          description: 'How many of the newest text replies to return, newest last. Default 1.',
        },
        maxChars: {
          type: 'integer',
          description: 'Character budget per reply. 0 (default) returns the complete text and never truncates; '
            + 'a positive value truncates with an explicit "已截断" marker naming the original length.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            targetSessionId: { type: 'string', required: true },
            title: { type: 'string' },
            logFile: { type: 'string', required: true },
            sizeBytes: { type: 'integer' },
            skippedNoText: { type: 'integer', required: true },
            count: { type: 'integer', required: true },
            turn: { type: 'integer' },
            time: { type: 'number' },
            iso: { type: 'string' },
            local: { type: 'string' },
            chars: { type: 'integer' },
            truncated: { type: 'boolean' },
            large: { type: 'boolean' },
            text: { type: 'string' },
            replies: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  turn: { type: 'integer' },
                  time: { type: 'number' },
                  iso: { type: 'string' },
                  local: { type: 'string' },
                  chars: { type: 'integer', required: true },
                  truncated: { type: 'boolean', required: true },
                  large: { type: 'boolean' },
                  text: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          const head = (reply) => `# ${value.title ? `${value.title} — ` : ''}${value.targetSessionId}\n`
            + `turn ${reply.turn ?? '?'} · ${reply.iso ?? '?'} (${reply.local ?? '?'}) · `
            + `${reply.chars} chars${reply.truncated ? ' · TRUNCATED' : ''}${reply.large ? ' · LARGE' : ''}`
          if (value.count <= 1) {
            const reply = value.replies?.[0] ?? value
            return [{
              type: 'text',
              text: `${head(reply)}\n`
                + (value.skippedNoText > 0 ? `(skipped ${value.skippedNoText} tool-only assistant message(s))\n` : '')
                + '\n' + String(reply.text ?? ''),
            }]
          }
          return [{
            type: 'text',
            text: value.replies.map(reply => `${head(reply)}\n\n${reply.text}`).join('\n\n---\n\n')
              + (value.skippedNoText > 0 ? `\n\n(skipped ${value.skippedNoText} tool-only assistant message(s))` : ''),
          }]
        },
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const requested = String(args.targetSessionId ?? '').trim()
        if (!requested) throw new Error('`targetSessionId` must be a non-empty string')
        const lastN = args.lastN === undefined ? 1 : Number(args.lastN)
        if (!Number.isInteger(lastN) || lastN <= 0 || lastN > 20) {
          throw new Error('`lastN` must be an integer between 1 and 20')
        }
        const maxChars = args.maxChars === undefined ? 0 : Number(args.maxChars)
        if (!Number.isFinite(maxChars) || maxChars < 0) {
          throw new Error('`maxChars` must be 0 (unlimited) or a positive integer')
        }
        const resolved = await resolveTargetSession(requested, { signal: exec.signal })
        const targetSessionId = resolved.sessionId
        const log = await findSessionLog(targetSessionId)
        if (log === undefined) {
          throw new Error(`no raw session log found for ${targetSessionId} `
            + `(looked under ${sessionLogRoot()} for ${SESSION_LOG_FILE}); `
            + 'the session may have been created by a different DSH_HOME')
        }
        let buffer
        try {
          buffer = await readFile(log.path)
        } catch (error) {
          throw new Error(`could not read the raw session log for ${targetSessionId}: ${error?.message ?? error}`)
        }
        const events = decodeSessionLogFrames(buffer)
        const selected = selectAssistantReplies(events, { lastN })
        if (selected.replies.length === 0) {
          throw new Error(`no assistant text reply found in ${targetSessionId}: the log has `
            + `${events.length} readable event(s), none with an assistant text message`)
        }
        const titleFromIndex = typeof resolved.session?.title === 'string' && resolved.session.title.trim().length > 0
          ? resolved.session.title.trim()
          : undefined
        // sessionTitleOf falls back to the raw id; never surface that as a title.
        const titleGuess = titleFromIndex === undefined ? sessionTitleOf(resolved.session) : undefined
        const title = titleFromIndex
          ?? (titleGuess && titleGuess !== targetSessionId ? titleGuess : undefined)
        const replies = selected.replies.map((reply) => {
          const clipped = clipReplyText(reply.text, maxChars)
          return {
            ...(reply.turn === undefined ? {} : { turn: reply.turn }),
            ...(reply.time === undefined ? {} : { time: reply.time }),
            ...(reply.time === undefined ? {} : {
              iso: new Date(reply.time).toISOString(),
              local: new Date(reply.time).toLocaleString(),
            }),
            chars: clipped.chars,
            truncated: clipped.truncated,
            ...(clipped.chars > LARGE_REPLY_CHARS ? { large: true } : {}),
            text: clipped.text,
          }
        })
        const value = {
          targetSessionId,
          ...(title === undefined ? {} : { title }),
          logFile: log.path,
          sizeBytes: log.size,
          skippedNoText: selected.skippedNoText,
          count: replies.length,
          replies,
        }
        if (replies.length === 1) Object.assign(value, replies[0])
        return value
      },
    }))
    const offModels = ctx.tools.register(defineTool({
      name: 'butler_models',
      description: 'List every live session with its agent name, status, workspace, and current model route '
        + '(provider/model and reasoning effort). Restricted to the registered butler session. '
        + 'Use it to answer "which model is each agent using" and to pick targets for butler_set_model. '
        + 'Discover available routes and effort ids with list_subagent_models.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessions: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  sessionId: { type: 'string', required: true },
                  name: { type: 'string', required: true },
                  status: { type: 'string', required: true },
                  workspace: { type: 'string', required: true },
                  provider: { type: 'string' },
                  model: { type: 'string' },
                  reasoningEffort: { type: 'string' },
                  credential: { type: 'string' },
                  credentialRefs: { type: 'string' },
                  oauth: { type: 'boolean' },
                },
              },
            },
            providers: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  name: { type: 'string', required: true },
                  credential: { type: 'string', required: true },
                  credentialRefs: { type: 'string' },
                  oauth: { type: 'boolean' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: (value.sessions.length === 0
            ? 'No live sessions.'
            : value.sessions.map(session =>
              `- ${session.name} [${session.status}] ${session.sessionId}\n`
              + `  workspace: ${session.workspace}\n`
              + `  model: ${session.provider ? `${session.provider}/${session.model}` : '(unset — adapter default)'}`
              + `${session.reasoningEffort ? ` effort: ${session.reasoningEffort}` : ''}`
              + (session.credential === 'missing'
                ? ` [no credential${session.credentialRefs ? `: ${session.credentialRefs}` : session.oauth ? ': OAuth sign-in required' : ''}]`
                : session.credential === 'unknown' ? ' [credential unverified]' : '')).join('\n'))
            + (value.providers?.length
              ? `\nAvailable provider routes:\n${value.providers.map(provider =>
                `- ${provider.id} (${provider.name})`
                + (provider.credential === 'missing'
                  ? ` [no credential${provider.credentialRefs ? `: ${provider.credentialRefs}` : provider.oauth ? ': OAuth sign-in required' : ''}]`
                  : provider.credential === 'unknown' ? ' [credential unverified]' : '')).join('\n')}`
              : ''),
        }],
      },
      isConcurrencySafe: () => true,
      async execute(_args, _exec) {
        const sessions = []
        const statusCache = new Map()
        const statusOf = async (provider) => {
          if (!statusCache.has(provider)) statusCache.set(provider, await providerCredentialStatus(provider))
          return statusCache.get(provider)
        }
        for (const agent of ctx.agents.list()) {
          let name = agent.session.id
          try {
            name = ctx.subagents.namesOf(agent).self
          } catch {
            // No runtime owner: fall back to the session id.
          }
          const selection = agent.model.current()
          let credential
          if (selection) {
            const availability = await statusOf(selection.provider)
            credential = {
              credential: availability.status,
              ...(availability.refs.length > 0 ? { credentialRefs: availability.refs.join(', ') } : {}),
              ...(availability.oauth ? { oauth: true } : {}),
            }
          }
          sessions.push({
            sessionId: agent.session.id,
            name,
            status: agent.status,
            workspace: cwdOf(agent.session),
            ...(selection
              ? {
                provider: selection.provider,
                model: selection.model,
                ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
              }
              : {}),
            ...credential,
          })
        }
        const llm = ctx.get('llm')
        const configured = new Map((llm?.listConfigurableProviders?.() ?? []).map(entry => [entry.provider, entry.displayName]))
        const providers = []
        for (const provider of llm?.listProviders?.() ?? []) {
          const availability = await statusOf(provider.id)
          providers.push({
            id: provider.id,
            name: configured.get(provider.id) || provider.name || provider.id,
            credential: availability.status,
            ...(availability.refs.length > 0 ? { credentialRefs: availability.refs.join(', ') } : {}),
            ...(availability.oauth ? { oauth: true } : {}),
          })
        }
        return { sessions, providers }
      },
    }))
    const offSetModel = ctx.tools.register(defineTool({
      name: 'butler_set_model',
      description: 'Switch the model route of ANOTHER live session (a project lead or worker) or this butler session. '
        + 'Restricted to the registered butler session. The switch is durable and applies from the target\'s next step; '
        + 'a running step keeps the model it started with. The route is validated against the live LLM catalog; '
        + 'discover authorized routes and effort ids with list_subagent_models first. '
        + 'For a subagent, the requested route must be in the session\'s subagent/model-selection-policy allowedModels; '
        + 'a route outside it (or a session whose descriptor route is already outside it) is REFUSED because the subagent '
        + 'would become NOT_RESUMABLE when it goes cold. That policy is first-wins and cannot be patched by appending; '
        + 'use an allowed route or create a replacement subagent. '
        + 'Omitting reasoningEffort follows the adapter default (it does not inherit the previous effort).',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Full session id or unique prefix of the target (from butler_models/butler_report). Must be live.',
        },
        provider: { type: 'string', required: true, description: 'Registered LLM provider id.' },
        model: { type: 'string', required: true, description: 'Exact model id advertised by that provider.' },
        reasoningEffort: {
          type: 'string',
          description: 'Explicit effort id advertised by the model. Omit for the adapter default.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', required: true },
            previous: {
              type: 'object',
              additionalProperties: false,
              properties: {
                provider: { type: 'string', required: true },
                model: { type: 'string', required: true },
                reasoningEffort: { type: 'string' },
              },
            },
            next: {
              type: 'object',
              additionalProperties: false,
              required: true,
              properties: {
                provider: { type: 'string', required: true },
                model: { type: 'string', required: true },
                reasoningEffort: { type: 'string' },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Model switched for ${value.sessionId}: `
            + (value.previous
              ? `${value.previous.provider}/${value.previous.model}${value.previous.reasoningEffort ? ` (${value.previous.reasoningEffort})` : ''}`
              : '(unset)')
            + ` -> ${value.next.provider}/${value.next.model}${value.next.reasoningEffort ? ` (${value.next.reasoningEffort})` : ''}. `
            + 'Applies from the target\'s next step; a running step keeps its model.',
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const requestedTargetSessionId = String(args.targetSessionId ?? '').trim()
        const provider = args.provider.trim()
        const model = args.model.trim()
        const effort = args.reasoningEffort === undefined ? undefined : args.reasoningEffort.trim()
        if (!requestedTargetSessionId || !provider || !model) {
          throw new Error('targetSessionId, provider, and model must be non-empty strings')
        }
        const resolved = await resolveTargetSession(requestedTargetSessionId, { signal: exec.signal })
        const targetSessionId = resolved.sessionId
        const target = resolved.liveAgent ?? ctx.agents.get(targetSessionId)
        if (!target) throw new Error(`target session ${targetSessionId} is not live; open it first, then switch`)
        const llm = ctx.get('llm')
        if (llm === undefined) throw new Error('the llm service is unavailable; cannot validate routes')
        const providers = llm.listProviders()
        if (!providers.some(candidate => candidate.id === provider)) {
          throw new Error(`LLM provider "${provider}" is not registered; available: ${providers.map(p => p.id).join(', ') || '(none)'}`)
        }
        // Callers own availability validation (Model.select contract): resolve
        // the exact route and check the advertised effort before recording.
        const info = await llm.resolveModelInfo(provider, model, exec.signal)
        if (effort) {
          const efforts = info.reasoning?.efforts || []
          if (!efforts.some(candidate => candidate.id === effort)) {
            throw new Error(`model ${provider}/${model} does not advertise effort "${effort}"; available: ${efforts.map(e => e.id).join(', ') || '(none)'}`)
          }
        }
        const availability = await providerCredentialStatus(provider)
        if (availability.status === 'missing') {
          const reason = availability.refs.length > 0
            ? ` (${availability.refs.join(', ')})`
            : availability.oauth ? ' (OAuth sign-in required)' : ''
          throw new Error(`provider "${provider}" has no stored credential${reason}; switching would leave the session unable to run`)
        }
        // Subagent guard: switching to a route outside the session's
        // subagent/model-selection-policy allowedModels (or touching a session
        // whose durable descriptor route is already outside it) makes cold
        // resume fail with NOT_RESUMABLE. Both the policy projection and the
        // descriptor are first-wins, so refuse instead of trying to patch them.
        if (target.session.header?.origin === 'subagent') {
          let policy
          try {
            policy = ctx.sessionProjections?.stateOf?.(target.session, 'subagentModelSelectionPolicy')
          } catch (error) {
            ctx.logger.warn('butler: could not read subagentModelSelectionPolicy for %s: %o', targetSessionId, error)
          }
          const descriptor = (() => {
            try {
              const events = typeof target.session.ownEvents === 'function'
                ? target.session.ownEvents()
                : (typeof target.session.snapshotEvents === 'function' ? target.session.snapshotEvents() : [])
              const first = events.find(event => event?.type === 'subagent/descriptor')
              const data = first?.data
              if (data && typeof data.agentProvider === 'string' && typeof data.agentModel === 'string') {
                return { provider: data.agentProvider, model: data.agentModel }
              }
            } catch (error) {
              ctx.logger.warn('butler: could not read subagent descriptor for %s: %o', targetSessionId, error)
            }
            return undefined
          })()
          const problem = subagentModelSwitchProblem({
            isSubagent: true,
            policy,
            route: { provider, model },
            descriptorRoute: descriptor,
          })
          if (problem !== undefined) throw new Error(problem)
        }
        const previous = target.model.current()
        target.model.select({ provider, model, ...(effort ? { reasoningEffort: effort } : {}) })
        return {
          sessionId: targetSessionId,
          ...(previous
            ? {
              previous: {
                provider: previous.provider,
                model: previous.model,
                ...(previous.reasoningEffort ? { reasoningEffort: previous.reasoningEffort } : {}),
              },
            }
            : {}),
          next: { provider, model, ...(effort ? { reasoningEffort: effort } : {}) },
        }
      },
    }))
    const offSetTeam = ctx.tools.register(defineTool({
      name: 'butler_set_team',
      description: 'Turn Agent Teams mode on or off for a ROOT session (a project lead or the user\'s session). '
        + 'Restricted to the registered butler session. Only root sessions accept this: subagent sessions are rejected '
        + 'by the Team service (TEAM_LEAD_REQUIRED) because Team mode belongs to the tree root. '
        + 'A live session is switched in place. A cold ROOT session is resumed from persistence, switched, and released '
        + 'immediately so it is not left awake or woken to perform work. A cold SUBAGENT session is REFUSED with a hint: '
        + 'waking it on its own would strip its team membership, and team mode belongs to the root anyway. '
        + 'The selection is durable and applies before the next step.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Full session id or unique prefix of the target root session (from butler_report/butler_models).',
        },
        enabled: { type: 'boolean', required: true, description: 'true to enable Agent Teams, false to disable.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', required: true },
            enabled: { type: 'boolean', required: true },
            previous: { type: 'boolean' },
            resumed: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Team mode ${value.enabled ? 'ENABLED' : 'DISABLED'} for ${value.sessionId}`
            + (value.previous === undefined ? '' : ` (was ${value.previous ? 'on' : 'off'})`)
            + `${value.resumed ? ' — session was cold, resumed then released.' : ' — live session switched in place.'}`,
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const requestedTargetSessionId = String(args.targetSessionId ?? '').trim()
        if (!requestedTargetSessionId) throw new Error('`targetSessionId` must be a non-empty string')
        const resolved = await resolveTargetSession(requestedTargetSessionId, { signal: exec.signal })
        const targetSessionId = resolved.sessionId
        const teams = ctx.get('agentTeams')
        if (teams === undefined) throw new Error('the Agent Teams service is unavailable; mount @deepseek-ai/dsh-agent-team')
        const enabled = args.enabled
        const live = resolved.liveAgent ?? ctx.agents.get(targetSessionId)
        if (live !== undefined) {
          const previous = teams.isEnabled(live)
          await teams.setEnabled(live, enabled, exec.signal)
          return { sessionId: targetSessionId, enabled, previous, resumed: false }
        }
        // Cold session: load it from persistence, switch, and release the
        // handle immediately so the resumed agent is never left awake.
        await refuseIndependentSubagentWake({
          sessionId: targetSessionId, operation: 'switch team mode for', signal: exec.signal, session: resolved.session,
        })
        const handle = await ctx.agents.resume({ resumeSessionId: targetSessionId, signal: exec.signal })
        try {
          const previous = teams.isEnabled(handle.agent)
          await teams.setEnabled(handle.agent, enabled, exec.signal)
          return { sessionId: targetSessionId, enabled, previous, resumed: true }
        } finally {
          await handle.dispose().catch(error =>
            ctx.logger.warn('butler: could not release resumed session %s: %o', targetSessionId, error))
        }
      },
    }))
    const offNewSession = ctx.tools.register(defineTool({
      name: 'butler_new_session',
      description: 'Create a NEW INDEPENDENT root session (a peer conversation, not a subagent). '
        + 'Restricted to the registered butler session. The new session appears in the sidebar session list under '
        + 'its own working directory, can be opened and chatted with like any ordinary session, and is NOT attached '
        + 'to this butler session as a child. Use this whenever the user asks for "a new session", "open a new '
        + 'conversation", or wants work done in parallel outside the current tree — NEVER use the subagent tool for '
        + 'that: subagents are children shown in the current session\'s subagent list, which is a different thing. '
        + 'The session is created empty: it receives no prompt unless you follow up with butler_send.',
      parameters: {
        cwd: {
          type: 'string',
          description: 'Absolute working directory for the new session (its workspace). Omit to use the default working directory.',
        },
        agentPreset: {
          type: 'string',
          description: 'Optional agent preset id for the new session. Omit to use the configured default.',
        },
        firstMessage: {
          type: 'string',
          description: 'Optional opening message text. It is NOT delivered automatically: the new session is created '
            + 'EMPTY and idle, because steering a brand-new session can raise a UI prompt the user must answer by hand. '
            + 'Send the text afterwards with butler_send once you are ready for that session to run, and tell the user '
            + 'what you left unsent.',
        },
        deliverFirstMessage: {
          type: 'boolean',
          description: 'Explicitly deliver firstMessage now via the outbox. Only set this when the user asked for the '
            + 'new session to start working immediately and accepts that it may require attention.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', required: true },
            cwd: { type: 'string', required: true },
            workspaceTitle: { type: 'string' },
            agentPreset: { type: 'string' },
            messageId: { type: 'string' },
            undelivered: { type: 'boolean' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Created independent session ${value.sessionId} in ${value.cwd}`
            + (value.workspaceTitle ? ` (workspace "${value.workspaceTitle}", attached so it shows in the sidebar)` : '')
            + (value.agentPreset ? ` (preset ${value.agentPreset})` : '')
            + (value.messageId
              ? `; opening message queued (#${value.messageId.slice(0, 8)}).`
              : value.undelivered
                ? '; session is EMPTY — the firstMessage was not delivered. Use butler_send when the session should run.'
                : '; session is empty.'),
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const controller = ctx.get('sessionController')
        if (controller === undefined) {
          throw new Error('sessionController is unavailable; cannot create an independent session in this deployment')
        }
        const cwd = args.cwd === undefined ? undefined : args.cwd.trim()
        if (cwd !== undefined && cwd.length === 0) throw new Error('`cwd` must be an absolute path when provided')
        // Creating the Session alone does NOT make it visible: the sidebar
        // groups sessions by the workspace registry, so the session must also
        // be attached to the workspace that owns its directory. Without this a
        // new session is invisible and unreachable (the reported defect).
        // Done through the official registry API — never by editing
        // workspace.json by hand.
        let workspace
        let workspaceTitle
        if (cwd !== undefined) {
          const registry = ctx.get('workspaceRegistry')
          if (registry === undefined) {
            throw new Error('workspaceRegistry is unavailable; cannot make the new session visible in the sidebar')
          }
          workspaceTitle = cwd.split(/[\\/]/).filter(Boolean).pop() || cwd
          // create() is idempotent: an existing project for this directory is
          // reused unchanged, a new one is prepended to the durable order.
          workspace = await registry.create(cwd, workspaceTitle)
        }
        const created = await controller.create({
          ...(cwd === undefined ? {} : { cwd }),
          ...(args.agentPreset === undefined ? {} : { agentPreset: args.agentPreset.trim() }),
        })
        // Attach AFTER creation so the session lands in the sidebar grouping.
        if (workspace !== undefined) await workspace.attachSession(created.sessionId)
        const sessionId = created.sessionId
        // Deliver the opening message ONLY when explicitly requested: steering
        // a brand-new session immediately can raise a UI prompt (the reported
        // defect: a dialog appeared on the user's desktop). Default is empty.
        let messageId
        if (args.deliverFirstMessage === true
          && args.firstMessage !== undefined && args.firstMessage.trim()) {
          messageId = randomUUID()
          await outbox.put(messageId, {
            id: messageId,
            targetSessionId: sessionId,
            fromSessionId: exec.agent ? exec.agent.session.id : '',
            text: args.firstMessage.trim(),
            kind: 'brief',
            createdAt: Date.now(),
            status: 'pending',
            attempts: 0,
          }).catch(error => ctx.logger.warn('butler: could not queue opening message: %o', error))
        }
        return {
          sessionId,
          cwd: cwd === undefined ? cwdOf(exec.agent.session) : cwd,
          ...(workspaceTitle === undefined ? {} : { workspaceTitle }),
          ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
          ...(messageId === undefined ? {} : { messageId }),
          ...(args.firstMessage !== undefined && args.firstMessage.trim() && messageId === undefined
            ? { undelivered: true } : {}),
        }
      },
    }))
    const offArchive = ctx.tools.register(defineTool({
      name: 'butler_archive_session',
      description: 'Archive a session so it disappears from the sidebar list without deleting its history. '
        + 'Restricted to the registered butler session. Uses the official workspace registry; never edits '
        + 'workspace.json. A session that is RUNNING or otherwise active is REFUSED with the reason — it is never '
        + 'silently interrupted. Use butler_restore_session to bring it back.',
      parameters: {
        sessionId: { type: 'string', required: true, description: 'Full session id or unique prefix to archive (from butler_report).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', required: true },
            archived: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.archived
            ? `Archived session ${value.sessionId}; it no longer appears in the sidebar. Restore it with butler_restore_session.`
            : `Session ${value.sessionId} was already archived.`,
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const registry = ctx.get('workspaceRegistry')
        if (registry === undefined) {
          throw new Error('workspaceRegistry is unavailable; cannot archive sessions in this deployment')
        }
        const requestedSessionId = String(args.sessionId ?? '').trim()
        if (!requestedSessionId) throw new Error('`sessionId` must be a non-empty string')
        const resolved = await resolveTargetSession(requestedSessionId, { signal: exec?.signal })
        const sessionId = resolved.sessionId
        const wasArchived = registry.archivedSessionIds.includes(sessionId)
        try {
          // stopActivity is deliberately NOT set: an active session must be
          // refused, not interrupted. The registry waterfall reports activity
          // and this throws WorkspaceActiveSessionError before writing.
          await registry.archiveSession(sessionId)
        } catch (error) {
          const message = String(error && error.message || error)
          if (/active/i.test(message)) {
            throw new Error(`refusing to archive ${sessionId}: the session is still active `
              + `(${message}). Wait for it to finish, or ask the user before stopping its work.`)
          }
          throw error
        }
        return { sessionId, archived: !wasArchived }
      },
    }))
    const offRestore = ctx.tools.register(defineTool({
      name: 'butler_restore_session',
      description: 'Restore an archived session so it reappears in the sidebar under its original workspace group. '
        + 'Restricted to the registered butler session. Uses the official workspace registry.',
      parameters: {
        sessionId: { type: 'string', required: true, description: 'Archived session id or unique prefix (see butler_list_archived).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', required: true },
            restored: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.restored
            ? `Restored session ${value.sessionId}; it is visible in the sidebar again.`
            : `Session ${value.sessionId} was not archived, so nothing changed.`,
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const registry = ctx.get('workspaceRegistry')
        if (registry === undefined) {
          throw new Error('workspaceRegistry is unavailable; cannot restore sessions in this deployment')
        }
        const requestedSessionId = String(args.sessionId ?? '').trim()
        if (!requestedSessionId) throw new Error('`sessionId` must be a non-empty string')
        const resolved = await resolveTargetSession(requestedSessionId, { signal: exec?.signal })
        const sessionId = resolved.sessionId
        const wasArchived = registry.archivedSessionIds.includes(sessionId)
        await registry.unarchiveSession(sessionId)
        return { sessionId, restored: wasArchived }
      },
    }))
    const offListArchived = ctx.tools.register(defineTool({
      name: 'butler_list_archived',
      description: 'List archived sessions with the workspace that owns each one. '
        + 'Restricted to the registered butler session.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            count: { type: 'number', required: true },
            sessions: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  sessionId: { type: 'string', required: true },
                  workspace: { type: 'string' },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.count === 0
            ? 'No archived sessions.'
            : `${value.count} archived session(s):\n` + value.sessions
              .map(s => `- ${s.sessionId}${s.workspace ? ` (workspace ${s.workspace})` : ' (no workspace)'}`)
              .join('\n'),
        }],
      },
      isConcurrencySafe: () => true,
      execute() {
        const registry = ctx.get('workspaceRegistry')
        if (registry === undefined) {
          throw new Error('workspaceRegistry is unavailable; cannot list archived sessions in this deployment')
        }
        const workspaces = registry.list()
        const sessions = registry.archivedSessionIds.map((sessionId) => {
          const owner = workspaces.find(workspace => workspace.sessionIds.includes(sessionId))
          return {
            sessionId,
            ...(owner === undefined ? {} : { workspace: `${owner.title} (${owner.path})` }),
          }
        })
        return { count: sessions.length, sessions }
      },
    }))
    const offDeleteWorkspace = ctx.tools.register(defineTool({
      name: 'butler_delete_workspace',
      description: 'Delete a Host WORKSPACE REGISTRATION only. The directory itself and EVERY session log are retained — '
        + 'this is exactly what the sidebar\'s own delete action does. Restricted to the registered butler session. '
        + 'Refuses a workspace that still holds non-archived sessions (archive or move them first) unless force is true. '
        + 'Refuses the workspace the current session is running in. Uses the official registry; never edits workspace.json.',
      parameters: {
        workspaceId: {
          type: 'string',
          required: true,
          description: 'Workspace id from butler_report (the registry id, not the directory path).',
        },
        force: {
          type: 'boolean',
          description: 'Delete even when the workspace still lists non-archived sessions. Their logs are kept but they '
            + 'lose their sidebar group until re-added.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            workspaceId: { type: 'string', required: true },
            title: { type: 'string' },
            path: { type: 'string', required: true },
            deleted: { type: 'boolean', required: true },
            retainedSessions: { type: 'number', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.deleted
            ? `Deleted workspace registration "${value.title || value.workspaceId}" (${value.path}). `
              + `Directory and ${value.retainedSessions} session log(s) retained.`
            : `Workspace ${value.workspaceId} was unknown; nothing was deleted.`,
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const registry = ctx.get('workspaceRegistry')
        if (registry === undefined) {
          throw new Error('workspaceRegistry is unavailable; cannot delete workspaces in this deployment')
        }
        const workspaceId = args.workspaceId.trim()
        if (!workspaceId) throw new Error('`workspaceId` must be a non-empty string')
        const workspace = registry.get(workspaceId)
        if (workspace === undefined) {
          return { workspaceId, path: '', deleted: false, retainedSessions: 0 }
        }
        // (b) Never delete the workspace this very session runs in.
        const ownCwd = exec.agent === undefined ? undefined : cwdOf(exec.agent.session)
        if (ownCwd !== undefined && ownCwd === workspace.path) {
          throw new Error(`refusing to delete workspace "${workspace.title}" (${workspace.path}): `
            + 'the current session is running in it. Switch to another workspace first.')
        }
        // (a) An archived session keeps its slot, so count only visible ones.
        const archived = new Set(registry.archivedSessionIds)
        const liveSessions = workspace.sessionIds.filter(id => !archived.has(id))
        if (liveSessions.length > 0 && args.force !== true) {
          throw new Error(`refusing to delete workspace "${workspace.title}" (${workspace.path}): `
            + `it still has ${liveSessions.length} session(s) that are not archived `
            + `(${liveSessions.slice(0, 5).join(', ')}${liveSessions.length > 5 ? ', …' : ''}). `
            + 'Archive or move them first, or pass force:true to delete anyway (logs are kept either way).')
        }
        const deleted = await registry.delete(workspaceId)
        return {
          workspaceId,
          title: workspace.title,
          path: workspace.path,
          deleted,
          // Logs are always retained by the registry contract.
          retainedSessions: workspace.sessionIds.length,
        }
      },
    }))
    const offAnswerQuestion = ctx.tools.register(defineTool({
      name: 'butler_answer_question',
      description: 'Answer a pending ask_user_question card that a dispatched session is waiting on, so automation does '
        + 'not stall on a manual click. Restricted to the registered butler session. Uses the official userQuestions '
        + 'service or a live waterfall delegated under the local owner\'s question-answer override. Call butler_answer_question WITHOUT `answer` first to LIST the pending '
        + 'questions (their callId, question ids, and option labels), then call it again with `answer` to settle them. '
        + 'The answer must name EVERY question of that call exactly once. Only ORDINARY questions that were delegated to '
        + 'the butler can be answered: approval and plan-review intents always stay in the UI and are refused here. '
        + 'Answering consumes a user-authority action on '
        + 'the caller\'s behalf, so tell the user what you answered.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Full session id or unique prefix whose pending question should be answered (from butler_report).',
        },
        answer: {
          type: 'string',
          description: 'Omit to list pending questions. When answering, provide one selected option label or free text '
            + 'per question, separated by "; " in the same order the listing returned them. For a single question, '
            + 'just give the label or text.',
        },
        callId: {
          type: 'string',
          description: 'Optional: answer this specific call when several are pending (from the listing).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', required: true },
            mode: { type: 'string', required: true },
            answered: { type: 'boolean' },
            queued: { type: 'boolean' },
            via: { type: 'string' },
            answer: { type: 'string' },

            pending: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  callId: { type: 'string', required: true },
                  questions: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.mode === 'list'
            ? (value.pending && value.pending.length > 0
              ? `${value.pending.length} pending question call(s) on ${value.sessionId}:\n`
                + value.pending.map(p => `- callId ${p.callId}: ${p.questions}`).join('\n')
              : `No pending questions on ${value.sessionId}.`)
            : (value.queued
              ? `Queued the answer for ${value.sessionId}; the continued question is not confirmed resolved until the target admits the reply.`
              : value.answered
                ? (value.via === 'waterfall'
                  ? `Committed answer ${JSON.stringify(value.answer)} to the live waterfall on ${value.sessionId}; verify the target tool result separately.`
                  : `Answered the pending question on ${value.sessionId}.`)
                : `No pending question matched on ${value.sessionId}.`),
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const requestedSessionId = String(args.targetSessionId ?? '').trim()
        if (!requestedSessionId) throw new Error('`targetSessionId` must be a non-empty string')
        const resolved = await resolveTargetSession(requestedSessionId, { signal: exec?.signal })
        const sessionId = resolved.sessionId
        const service = ctx.get('userQuestions')
        const agent = resolved.liveAgent ?? ctx.agents.get(sessionId)
        if (agent === undefined) throw new Error(`session ${sessionId} is not live; wake it first with butler_send`)
        // Pending questions are read from TWO sources, because neither alone is
// complete:
        //
        //     // 1. The live session log — the PRIMARY source. It is the only one that
        //    sees a card created under the legacy blocking schema, which is most
        //    of them (`projection.ts:248` drops every tool/call while
        //    `fold.timed` is false, and that schema carries no timed parameter).
        // 2. The userQuestions projection — a supplement for `timed` cards that
        //    were already answered and are answerable as 'continued'. Only
        //    'continued' entries are actionable here; a waiting legacy card
        //    never appears in it at all.
        const byCall = new Map()
        try {
          const state = ctx.sessionProjections?.stateOf?.(agent.session, 'userQuestions')
          const buckets = state !== undefined && state.questions !== undefined ? state.questions : state
          for (const item of (buckets?.active || [])) {
            if (item.state !== 'continued') continue
            byCall.set(String(item.callId), item)
          }
        } catch (error) {
          ctx.logger.warn('butler: could not read userQuestions projection for %s: %o', sessionId, error)
        }
        try {
          const answered = new Set()
          const asked = new Map()
          // `Session` has NO `events` property: it exposes `snapshotEvents()`,
          // `ownEvents()`, and `eventAt(seq)` only, with `log` private
          // (dsh-session/src/index.ts:558,761,778). The earlier
          // `agent.session.events || []` therefore iterated an EMPTY array on
          // every session, so this source could never find a card — the exact
          // bug behind "No pending questions" on a visible card.
          const events = typeof agent.session.snapshotEvents === 'function'
            ? agent.session.snapshotEvents()
            : []
          for (const event of events) {
            const data = event.data
            if (event.type === 'tool/call' && data?.name === 'ask_user_question') {
              asked.set(String(data.callId), data.arguments)
            } else if (event.type === 'tool/result') {
              // The logged shape nests it under `message.toolCallId`
              // (verified on session-cd76755e); accept a top-level `callId`
              // too so a shape change cannot silently resurrect this bug.
              const callId = data?.message?.toolCallId ?? data?.callId
              if (callId !== undefined) answered.add(String(callId))
            } else if (event.type === 'user/message' && data?.source?.kind === 'user-question-reply') {
              // Late replies settle only a continued card; do not hide a
              // blocking card whose tool never returned.
              if (byCall.get(String(data.source.callId))?.state === 'continued') answered.add(String(data.source.callId))
            }
          }
          for (const [callId, rawArgs] of asked) {
            if (answered.has(callId) || byCall.has(callId)) continue
            let parsed
            try {
              parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs
            } catch {
              continue
            }
            const questions = Array.isArray(parsed?.questions) ? parsed.questions : []
            if (questions.length === 0) continue
            byCall.set(callId, { callId, questions, state: 'awaiting-human' })
          }
        } catch (error) {
          ctx.logger.warn('butler: could not scan session log for pending questions %s: %o', sessionId, error)
        }
        for (const [key, waiter] of questionWaiters) {
          if (waiter.agent !== agent) continue
          const callId = key.slice(questionKey(sessionId, '').length)
          byCall.set(callId, { callId, questions: waiter.questions, state: 'waterfall', allowedAnswer: waiter.allowedAnswer })
        }
        const listed = [...byCall.values()].map(item => ({
          callId: String(item.callId),
          questions: (item.questions || []).map(q => `${String(q.id)}: ${String(q.header || q.question || '')}`
            + (q.question !== undefined && q.header !== undefined ? ` — ${String(q.question)}` : '')
            + (q.detail !== undefined ? ` (detail: ${String(q.detail)})` : '')
            + (q.options?.length ? ` [${q.options.map(o => `${o.label}${o.description !== undefined ? ': ' + String(o.description) : ''}`).join(' / ')}]` : ''))
            .join(' | ')
            + (item.state === 'waterfall'
              ? (item.allowedAnswer !== undefined
                ? ` (owner rule active; exact answer: ${JSON.stringify(item.allowedAnswer)})`
                : ' (delegated to butler; answerable by butler_answer_question)')
              : item.state === 'awaiting-human' ? ' (UI only)' : ''),
          raw: item,
        }))
        if (args.answer === undefined) {
          return {
            sessionId,
            mode: 'list',
            pending: listed.map(item => ({ callId: item.callId, questions: item.questions })),
          }
        }
        const chosen = args.callId !== undefined
          ? listed.filter(item => item.callId === args.callId.trim())
          : listed.slice(0, 1)
        if (chosen.length === 0) {
          throw new Error(`no pending question on ${sessionId}`
            + (args.callId !== undefined ? ` with callId ${args.callId}` : '')
            + '; call butler_answer_question without `answer` to list them')
        }
        if (args.callId === undefined && listed.length !== 1) throw new Error('Specify callId when more than one question is pending.')
        const target = chosen[0]
        if (target.raw.state === 'waterfall') {
          const key = questionKey(sessionId, target.callId)
          const waiter = questionWaiters.get(key)
          const actorSessionId = exec.agent?.session.id
          const stillAuthorized = () => !!actorSessionId && actorSessionId === waiter?.actorSessionId
            && domain.global.get().butlerSessionId === actorSessionId && ctx.agents.get(actorSessionId) === exec.agent
            && ctx.agents.get(sessionId) === agent && !exec.signal.aborted
          if (!args.callId || !stillAuthorized()) {
            throw new Error('Waterfall answers require the exact callId from the registered butler.')
          }
          let answerValue
          if (waiter.allowedAnswer !== undefined) {
            if (waiter.allowedAnswer !== args.answer) {
              throw new Error('This question has an owner rule; the answer must match its configured option.')
            }
            answerValue = { answers: [{ id: waiter.questions[0].id, selected: [waiter.allowedAnswer] }] }
          } else {
            const parts = args.answer.split(';').map(part => part.trim()).filter(Boolean)
            answerValue = butlerQuestionAnswer(waiter.questions, parts)
            if (answerValue === undefined) {
              throw new Error(`the waterfall question has ${waiter.questions.length} item(s); provide one answer per item `
                + `(separate with "; "), and approval/plan-review intents cannot be answered by the butler. Pending: ${target.questions}`)
            }
          }
          const auditId = randomUUID()
          await questionAudit.put(auditId, { targetSessionId: sessionId, callId: target.callId,
            actorSessionId, actorCallId: String(exec.callId), at: Date.now(), outcome: 'attempted', answer: args.answer })
          const answered = stillAuthorized() && questionWaiters.get(key) === waiter && waiter.answer(answerValue)
          await questionAudit.update(auditId, row => ({ ...row, outcome: answered ? 'waterfall-resolved' : 'not-resolved' }))
            .catch(error => ctx.logger.warn('butler: failed to finalize question audit %s: %o', auditId, error))
          if (!answered) throw new Error(`Question ${target.callId} expired, was canceled, or no longer belongs to this butler; no answer was submitted.`)
          return { sessionId, mode: 'answer', answered: true, via: 'waterfall', answer: args.answer }
        }
        if (target.raw.state !== 'continued') {
          throw new Error(`Question ${target.callId} must be answered in the UI; no reply was queued.`)
        }
        if (service === undefined) throw new Error('The continued-question API is unavailable.')
        const parts = args.answer.split(';').map(part => part.trim()).filter(Boolean)
        const items = target.raw.questions || []
        if (parts.length !== items.length) {
          throw new Error(`this question call has ${items.length} item(s); the answer must name each exactly once `
            + `(separate them with "; "). Pending: ${target.questions}`)
        }
        // Official shape (dsh-user-questions/src/types.ts:73-86):
//   AskUserQuestionAnswerItem = { id: string; selected: string[]; custom?: string }
// The earlier `{ id, value }` was NOT legal: `selected` is the field the tool
// reads, so the reply carried no choice and the card never settled even though
// the message was delivered (cd76755e seq=62).
        const answers = items.map((item, index) => {
          const chosen = parts[index]
          const labels = Array.isArray(item.options) ? item.options.map(option => String(option.label)) : []
          // A listed option label is a SELECTION; anything else is the free-text
          // "Other" channel the schema calls `custom`.
          return labels.includes(chosen)
            ? { id: String(item.id), selected: [chosen] }
            : { id: String(item.id), selected: [], custom: chosen }
        })
        // The official service only accepts continued cards. A foreground
        // blocking card awaits the UI answerer, not an agent inbox message.
        // Let service errors propagate; never synthesize a reply as a fallback.
        if (service.answer(agent, target.callId, { answers }) !== true) {
          throw new Error(`Question ${target.callId} is not answerable through the continued-question API; no reply was queued.`)
        }
        return { sessionId, mode: 'answer', answered: false, queued: true }
      },
    }))
    const offCompact = ctx.tools.register(defineTool({
      name: 'butler_compact',
      description: 'Compact the conversation history of ANOTHER session through the official compaction service '
        + '(ctx.compaction.compactNow — the same entry the human /compact command uses). Restricted to the registered '
        + 'butler session. Nothing is deleted: the selected older span is replaced by ONE summary node, so the session '
        + 'keeps a durable summary of that work and the next request is smaller. '
        + 'Refused while the target is RUNNING (compaction needs an idle agent; interrupting a turn is never silent) and '
        + 'refused for the calling session itself. A cold ordinary or ROOT session is resumed (load only) for the operation '
        + 'and released afterwards; a cold SUBAGENT is REFUSED (waking it on its own would strip its team membership). '
        + 'Returns the measured token count BEFORE and AFTER, the tokens saved, '
        + 'and how many history items were shadowed — report those numbers to the user instead of guessing.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Full session id or unique prefix to compact (from butler_report). Must be idle, not the calling session.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', required: true },
            compacted: { type: 'boolean', required: true },
            resumed: { type: 'boolean', required: true },
            beforeTokens: { type: 'number' },
            afterTokens: { type: 'number' },
            savedTokens: { type: 'number' },
            reduced: { type: 'boolean' },
            ratio: { type: 'number' },
            shadowedTokens: { type: 'number' },
            shadowedItems: { type: 'number' },
            summarySeq: { type: 'number' },
            reason: { type: 'string' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.compacted
            ? `Compacted ${value.sessionId}`
              + `${value.resumed ? ' (session was cold, resumed for the operation)' : ''}: `
              + `${value.beforeTokens} → ${value.afterTokens} tokens `
              + `(${value.savedTokens >= 0 ? '-' : '+'}${Math.abs(value.savedTokens)}, `
              + `${Math.round((value.ratio || 0) * 1000) / 10}% smaller), `
              + `${value.shadowedItems} history item(s) (~${value.shadowedTokens} tokens) replaced by one summary node.`
              + (value.reduced ? '' : ' NOTE: the measured request pressure did not shrink — tell the user that.')
            : `Nothing compacted on ${value.sessionId}: ${value.reason || 'no safe compactable range'}`
              + (value.beforeTokens === undefined ? '' : ` (${value.beforeTokens} tokens).`),
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const requestedTargetSessionId = String(args.targetSessionId || '').trim()
        if (!requestedTargetSessionId) throw new Error('`targetSessionId` must be a non-empty string')
        const resolved = await resolveTargetSession(requestedTargetSessionId, { signal: exec.signal })
        const targetSessionId = resolved.sessionId
        const compaction = ctx.get('compaction')
        const ownSessionId = exec.agent === undefined ? undefined : exec.agent.session.id
        // Resolve the target: prefer a live agent, otherwise resume (load only —
        // no turn, no model call) and release it afterwards unless something else
        // already held it.
        let agent = ctx.agents.get(targetSessionId)
        let resumedHandle
        let resumed = false
        if (agent === undefined) {
          if (compaction === undefined) {
            const refusal = compactRefusal({ sessionId: targetSessionId, ownSessionId, hasCompactionService: false })
            throw new Error(refusal)
          }
          // Compacting a cold subagent would wake it outside its root and strip
          // its team membership; refuse instead of breaking the tree.
          await refuseIndependentSubagentWake({
            sessionId: targetSessionId, operation: 'compact', signal: exec.signal, session: resolved.session,
          })
          resumedHandle = await ctx.agents.resume({ resumeSessionId: targetSessionId, signal: exec.signal })
          agent = resumedHandle.agent
          resumed = true
        }
        try {
          const routed = agent.session.requestHeader()?.config
          const refusal = compactRefusal({
            sessionId: targetSessionId,
            ownSessionId,
            // A resumed handle is idle by construction; a live one reports its own status.
            status: resumed ? 'idle' : agent.status,
            hasRoute: routed !== undefined && routed.provider !== undefined && routed.model !== undefined
              && String(routed.provider).length > 0 && String(routed.model).length > 0,
            hasCompactionService: compaction !== undefined,
          })
          if (refusal !== undefined) throw new Error(refusal)
          const meter = ctx.get('tokenMeter')
          const measureNow = () => {
            try {
              return meter === undefined ? undefined : Number(meter.measure(agent.session).totalTokens)
            } catch (error) {
              ctx.logger.warn('butler: could not measure tokens for %s: %o', targetSessionId, error)
              return undefined
            }
          }
          const beforeTokens = measureNow()
          // The official manual entry: it starts an idle maintenance task, writes
          // a durable compaction/start lock, appends ONE summary node in place of
          // the selected span, and flushes the session. It returns null when no
          // safe useful range exists — that is a no-op, not a failure.
          let result
          try {
            result = await compaction.compactNow(agent, exec.signal)
          } catch (error) {
            const code = error && error.code !== undefined ? String(error.code) : ''
            const message = String(error && error.message || error)
            if (code === 'busy' || /requires an idle agent|active compaction/i.test(message)) {
              throw new Error(`refusing to compact ${targetSessionId}: the session is not idle `
                + `(${message}). Let it finish, then retry.`)
            }
            if (code === 'cancelled' || exec.signal.aborted) {
              throw new Error(`compaction of ${targetSessionId} was cancelled; nothing was left half-written.`)
            }
            throw new Error(`compaction of ${targetSessionId} failed (${code || 'error'}): ${message}`)
          }
          if (result === null || result === undefined) {
            return {
              sessionId: targetSessionId,
              compacted: false,
              resumed,
              reason: 'no safe compactable range yet (history is too short for a useful summary)',
              ...(beforeTokens === undefined ? {} : { beforeTokens }),
            }
          }
          const afterTokens = measureNow()
          const delta = compactTokenDelta({
            beforeTokens: beforeTokens === undefined ? 0 : beforeTokens,
            afterTokens: afterTokens === undefined ? 0 : afterTokens,
            shadowedTokens: result.shadowedTokenCount,
          })
          return {
            sessionId: targetSessionId,
            compacted: true,
            resumed,
            ...(beforeTokens === undefined ? {} : { beforeTokens: delta.beforeTokens }),
            ...(afterTokens === undefined ? {} : { afterTokens: delta.afterTokens }),
            ...(beforeTokens === undefined || afterTokens === undefined ? {} : {
              savedTokens: delta.savedTokens,
              reduced: delta.reduced,
              ratio: delta.ratio,
            }),
            shadowedTokens: delta.shadowedTokens,
            shadowedItems: Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0,
            ...(typeof result.summarySeq === 'number' ? { summarySeq: result.summarySeq } : {}),
          }
        } finally {
          // Only release a handle this tool opened. A session the butler warmed
          // earlier (or the user has open) must stay live and visible.
          if (resumedHandle !== undefined && ctx.agents.get(targetSessionId) === agent) {
            await resumedHandle.dispose().catch(error =>
              ctx.logger.warn('butler: could not release resumed session %s: %o', targetSessionId, error))
          }
        }
      },
    }))
    // Repair a session whose preset subtree never activated: dispose the live
    // agent so the next resume re-runs mountPreset. This is the ONLY programmatic
    // path (see .butler/evidence/tool-recovery.md §2): select() refuses started
    // sessions, recompose() is a no-op for the current generation, and
    // agents.resume() rejects a registered id.
    const offRepairTools = ctx.tools.register(defineTool({
      name: 'butler_repair_tools',
      description: 'Force a degraded session to re-mount its agent-preset plugin tree, which restores missing '
        + 'core tools (pwsh/read/write/edit/glob/grep) WITHOUT changing its history. Restricted to the registered '
        + 'butler session. '
        + 'Background: a session can end up with a tool set that has every dsh-tool-* plugin missing (butler_*, '
        + 'MCP and working_directory survive). That defect persists across ordinary messages — sending another '
        + 'message does NOT fix it — because the preset binding for that live agent is stale. '
        + 'This tool disposes the live agent and resumes it from the SAME persisted log, which re-runs the preset '
        + 'mount. The full conversation is preserved; only an in-progress turn would be lost, so a RUNNING session '
        + 'is refused unless `force: true` is passed. A cold SUBAGENT is REFUSED (waking it on its own would strip its '
        + 'team membership) — repair its root or ask the lead to re-dispatch instead. '
        + 'Use butler_report or a tool-set health alert to find degraded sessions.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Full session id or unique prefix to repair (from butler_report or a tool-set health alert).',
        },
        force: {
          type: 'boolean',
          description: 'Repair even when the session is RUNNING. The current turn is cancelled; history is kept.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', required: true },
            repaired: { type: 'boolean', required: true },
            missingBefore: { type: 'array', items: { type: 'string' } },
            missingAfter: { type: 'array', items: { type: 'string' } },
            reason: { type: 'string' },
            wasRunning: { type: 'boolean' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: formatToolRepairResult({
            sessionId: value.sessionId,
            before: value.missingBefore || [],
            after: value.missingAfter || [],
            repaired: value.repaired,
            reason: value.reason,
          }),
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const requestedTargetSessionId = String(args.targetSessionId || '').trim()
        if (!requestedTargetSessionId) throw new Error('`targetSessionId` must be a non-empty string')
        const resolved = await resolveTargetSession(requestedTargetSessionId, { signal: exec.signal })
        const targetSessionId = resolved.sessionId
        const force = args.force === true
        const ownSessionId = exec.agent === undefined ? undefined : exec.agent.session.id
        const live = resolved.liveAgent ?? ctx.agents.get(targetSessionId)
        const wasRunning = live !== undefined && live.status === 'running'
        // What is missing right now, measured the same way the health sentinel does.
        const missingOf = (agent) => {
          try {
            const names = ctx.tools.definitions(agent).map(definition => definition.name)
            return toolSetHealth(names).missing
          } catch (error) {
            ctx.logger.warn('butler: could not read tools for %s: %o', targetSessionId, error)
            return undefined
          }
        }
        const missingBefore = live === undefined ? [] : (missingOf(live) ?? [])
        const refusal = toolRepairRefusal({
          sessionId: targetSessionId,
          ownSessionId,
          status: live === undefined ? 'idle' : live.status,
          hasPersistence: ctx.get('sessionPersistence') !== undefined,
          currentlyMissing: live === undefined ? undefined : missingBefore,
          force,
        })
        if (refusal !== undefined) throw new Error(refusal)
        // A live agent the butler did not create cannot be disposed: `ctx.agents`
        // exposes Agent (cancel/whenIdle) and no handle, and `detach` is a private
        // single-shot capability returned only by `enter()`. So a live agent must
        // be RELEASED first (the GUI closes it, or a fresh butler-owned resume
        // takes over once it is gone). Report that instead of faking a repair.
        if (live !== undefined) {
          throw new Error(`cannot repair ${targetSessionId} in place: it is a LIVE agent that this butler did `
            + 'not create, and ctx.agents exposes no dispose handle for it (only the owner of the create/resume '
            + 'call can release it). '
            + 'Options, cheapest first: (1) close the session tab in the GUI, then call butler_repair_tools again — '
            + 'the butler can then resume it and the preset tree re-mounts; (2) use butler_tool_diagnose to read what '
            + 'the preset tree is waiting for before deciding.');
        }
        // Resume from the persisted log: this re-runs composeAgent → mountPreset.
        await refuseIndependentSubagentWake({
          sessionId: targetSessionId, operation: 'repair', signal: exec.signal, session: resolved.session,
        })
        const handle = await ctx.agents.resume({ resumeSessionId: targetSessionId, signal: exec.signal })
        const agent = handle.agent
        const missingAfter = missingOf(agent) ?? []
        // Keep the repaired agent live only when tools actually came back; a still
        // broken agent is released so it does not pin memory pointlessly.
        const repaired = missingAfter.length === 0
        if (!repaired) {
          await handle.dispose().catch(error =>
            ctx.logger.warn('butler: could not release unrepaired session %s: %o', targetSessionId, error))
        }
        if (repaired) {
          const entry = healthOf(targetSessionId)
          entry.toolSetState = 'ok'
          entry.toolSetAlertedAt = 0
          persistHealth(targetSessionId)
        }
        return {
          sessionId: targetSessionId,
          repaired,
          missingBefore,
          missingAfter,
          wasRunning,
          ...(repaired ? {} : { reason: 'the preset subtree still did not mount after a fresh resume; '
            + 'this session is not repairable by dispose→resume — start a replacement session' }),
        }
      },
    }))
    // Diagnose WHY a preset subtree is incomplete. The registry's own
    // `diagnostic()` re-audits the mounted tree and reports rows shaped
    // "<id> (<name>): waiting for <services>"; `list()` is the public reader.
    const offToolDiagnose = ctx.tools.register(defineTool({
      name: 'butler_tool_diagnose',
      description: 'Report agent-preset activation diagnostics plus the live tool-set health of every session. '
        + 'Restricted to the registered butler session. '
        + 'A preset whose rows never all activated reports the exact Host services still missing '
        + '(for example "tool-pwsh (@deepseek-ai/dsh-tool-pwsh): waiting for shell, shellEnv"). '
        + 'Use this to explain WHY a session lost its core tools before repairing it, and to confirm the preset '
        + 'used by a healthy session is intact.',
      parameters: {
        sessionId: {
          type: 'string',
          description: 'Optional: limit the per-session rows to this session id.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            presets: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  broken: { type: 'string' },
                },
              },
            },
            sessions: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  sessionId: { type: 'string', required: true },
                  preset: { type: 'string' },
                  status: { type: 'string' },
                  toolCount: { type: 'number' },
                  missingCore: { type: 'array', items: { type: 'string' } },
                  healthy: { type: 'boolean' },
                },
              },
            },
            presetRegistry: { type: 'boolean' },
            note: { type: 'string' },
          },
        },
        render: (_args, value) => {
          const lines = []
          lines.push(value.presetRegistry === false
            ? 'agentPresets service is NOT mounted here — no preset diagnostics available.'
            : 'Preset activation diagnostics:')
          if (value.presetRegistry !== false) {
            if (value.presets.length === 0) lines.push('  (no presets declared)')
            for (const preset of value.presets) {
              lines.push(`  ${preset.id}: ${preset.broken === undefined ? 'OK (every row activated)' : 'UNFINISHED'}`)
              if (preset.broken !== undefined) {
                for (const line of preset.broken.split('\n')) lines.push(`      ${line}`)
              }
            }
          }
          lines.push('')
          lines.push('Live session tool sets (core = pwsh/read/write/edit/glob/grep):')
          if (value.sessions.length === 0) lines.push('  (no live sessions)')
          for (const row of value.sessions) {
            lines.push(`  ${row.healthy ? 'OK      ' : 'DEGRADED'} ${row.sessionId}`
              + `${row.preset === undefined ? '' : ` preset=${row.preset}`}`
              + `${row.status === undefined ? '' : ` ${row.status}`}`
              + ` tools=${row.toolCount}`
              + `${row.missingCore.length === 0 ? '' : ` missing=${row.missingCore.join(',')}`}`)
          }
          if (value.note !== undefined) { lines.push(''); lines.push(value.note) }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      isConcurrencySafe: () => true,
      async execute(args) {
        const wanted = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
        const presets = ctx.get('agentPresets')
        let presetRows = []
        let registryMounted = presets !== undefined
        if (presets !== undefined) {
          try {
            // `list()` runs diagnostic() per definition: a mounted tree is
            // re-audited (waiting once for the Host loader), and a tree with
            // unfinished rows reports the services those rows are missing.
            presetRows = (await presets.list()).map(row => ({
              id: row.id,
              ...(typeof row.broken === 'string' && row.broken.length > 0 ? { broken: row.broken } : {}),
            }))
          } catch (error) {
            registryMounted = false
            ctx.logger.warn('butler: preset diagnostic read failed: %o', error)
          }
        }
        const sessionRows = []
        for (const agent of ctx.agents.list()) {
          const id = agent.session.id
          if (wanted.length > 0 && id !== wanted) continue
          let toolCount = 0
          let missingCore = []
          try {
            const names = ctx.tools.definitions(agent).map(definition => definition.name)
            const health = toolSetHealth(names)
            toolCount = health.total
            missingCore = health.missing
          } catch (error) {
            ctx.logger.warn('butler: tool read failed for %s: %o', id, error)
            continue
          }
          let preset
          if (presets !== undefined) {
            const recorded = presets.presetForSession(agent.session)
            if (recorded !== null && recorded !== undefined) preset = String(recorded)
          }
          sessionRows.push({
            sessionId: id,
            ...(preset === undefined ? {} : { preset }),
            status: String(agent.status),
            toolCount,
            missingCore,
            healthy: missingCore.length === 0,
          })
        }
        sessionRows.sort((left, right) => (Number(left.healthy) - Number(right.healthy))
          || left.sessionId.localeCompare(right.sessionId))
        const brokenCount = presetRows.filter(row => row.broken !== undefined).length
        const anyDegraded = sessionRows.some(row => !row.healthy)
        return {
          presets: presetRows,
          sessions: sessionRows,
          presetRegistry: registryMounted,
          ...(brokenCount === 0 && !anyDegraded ? {} : {
            note: brokenCount > 0
              ? `${brokenCount} preset(s) have unfinished rows — the text above names the Host services they wait `
                + 'for. A degraded session bound to such a preset cannot be healed by resuming it; the preset must '
                + 'activate first (which happens once those services finish starting).'
              : 'Every preset is intact, so a degraded session is a stale per-agent binding: butler_repair_tools can '
                + 'rebuild it, but only once the session is not live (close its tab first).',
          }),
        }
      },
    }))
    const summarizeGoal = (goal) => ({
      id: String(goal.id),
      revision: goal.revision,
      objective: goal.objective,
      phase: goal.phase,
      roundsStarted: goal.roundsStarted,
      maxGoalRounds: goal.maxGoalRounds,
      ...(goal.blockedReason === undefined ? {} : {
        blockedReason: { code: goal.blockedReason.code, message: goal.blockedReason.message },
      }),
      activation: goal.activation,
      createdAt: goal.createdAt,
      updatedAt: goal.updatedAt,
    })
    const offGoal = ctx.tools.register(defineTool({
      name: 'butler_goal',
      description: 'Control the persisted GOAL MODE of ANY live session (get, create, edit, pause, resume, complete, block). '
        + 'Restricted to the registered butler session. This is external control only: use get to read the current goal id and '
        + 'revision, then pass that exact id internally (ref revision is always the current live revision, never guessed). '
        + 'A missing goal on get returns exists:false; create on an existing non-complete goal propagates GOAL_ALREADY_EXISTS; '
        + 'actions on a session without a goal propagate GOAL_NOT_FOUND. A cold target is refused — call butler_send to wake '
        + 'it first; this tool never auto-resumes a session. In goal mode an automatic failure stop is recovered by '
        + 'action "resume" on the live target — that IS the recovery path; do not send another "继续" instead. '
        + 'For a subagent target, control its ROOT\'s goal instead (a subagent cold-wake on its own loses team membership). '
        + 'For block, blockedReason defaults to '
        + '{ code: "blocked-by-butler", message: "Blocked by the registered butler" }; a caller-provided code must be lower-kebab-case.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Full session id or unique prefix whose goal is controlled (from butler_report/butler_models). Must be live.',
        },
        action: {
          type: 'string',
          required: true,
          enum: ['get', 'create', 'edit', 'pause', 'resume', 'complete', 'block'],
          description: 'Goal operation to perform on the target session.',
        },
        objective: {
          type: 'string',
          description: 'New objective for create/edit. Required for create; optional for edit.',
        },
        maxGoalRounds: {
          type: 'number',
          description: 'Positive safe-integer cap on automatic continuation rounds for create/edit.',
        },
        blockedReason: {
          type: 'object',
          additionalProperties: false,
          description: 'Reason for block: { code, message }. Both are optional here; missing parts use the butler defaults.',
          properties: {
            code: {
              type: 'string',
              description: 'Lower-kebab-case classification, e.g. "waiting-for-user". Defaults to "blocked-by-butler".',
            },
            message: {
              type: 'string',
              description: 'Human-readable blocker explanation. Defaults to "Blocked by the registered butler".',
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', required: true },
            exists: { type: 'boolean', required: true },
            goal: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                revision: { type: 'number', required: true },
                objective: { type: 'string', required: true },
                phase: { type: 'string', required: true, enum: ['active', 'paused', 'blocked', 'complete'] },
                roundsStarted: { type: 'number', required: true },
                maxGoalRounds: { type: 'number', required: true },
                blockedReason: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    code: { type: 'string', required: true },
                    message: { type: 'string', required: true },
                  },
                },
                activation: { type: 'string', required: true, enum: ['armed', 'disarmed'] },
                createdAt: { type: 'number', required: true },
                updatedAt: { type: 'number', required: true },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const requestedTargetSessionId = String(args.targetSessionId ?? '').trim()
        if (!requestedTargetSessionId) throw new Error('`targetSessionId` must be a non-empty string')
        const action = String(args.action ?? '')
        if (!['get', 'create', 'edit', 'pause', 'resume', 'complete', 'block'].includes(action)) {
          throw new Error('`action` must be one of get, create, edit, pause, resume, complete, block')
        }
        const goals = ctx.get('goals')
        if (goals === undefined) throw new Error('the goals service is unavailable; cannot control goal mode in this deployment')
        const resolved = await resolveTargetSession(requestedTargetSessionId, { signal: exec.signal })
        const targetSessionId = resolved.sessionId
        const target = resolved.liveAgent ?? ctx.agents.get(targetSessionId)
        if (target === undefined) {
          const subagentHint = isSubagentSessionHeader(resolved.session?.header)
            ? ' This is a SUBAGENT session: warm its ROOT instead and control the root\'s goal (a subagent cold-wake on its own loses team membership).'
            : ''
          throw new Error(`target session ${targetSessionId} is not live; wake it first with butler_send (butler_goal never resumes a cold session).${subagentHint}`)
        }
        const actorSessionId = exec.agent?.session.id ?? 'unknown'
        const prefixCode = (error) => {
          if (error && typeof error === 'object' && typeof error.code === 'string' && error.code.length > 0) {
            const message = String(error.message ?? '')
            if (!message.includes(error.code)) {
              try { error.message = `${error.code}: ${message}` } catch { /* keep original message */ }
            }
          }
          return error
        }
        const audit = async (name, before, after) => {
          try {
            await goalAudit.put(randomUUID(), {
              targetSessionId,
              action: name,
              ...(before === undefined ? {} : { beforePhase: before.phase, beforeRevision: before.revision }),
              afterPhase: after.phase,
              goalId: String(after.id),
              afterRevision: after.revision,
              actorSessionId,
              at: Date.now(),
            })
          } catch (error) {
            ctx.logger.warn('butler: failed to persist goal audit %s/%s: %o', targetSessionId, name, error)
          }
        }
        try {
          const before = goals.get(target)
          if (action === 'get') {
            return before === undefined
              ? { sessionId: targetSessionId, exists: false }
              : { sessionId: targetSessionId, exists: true, goal: summarizeGoal(before) }
          }
          if (action === 'create') {
            const request = {}
            if (args.objective !== undefined) request.objective = args.objective
            if (args.maxGoalRounds !== undefined) request.maxGoalRounds = args.maxGoalRounds
            const view = goals.create(target, request)
            await audit('create', before, view)
            return { sessionId: targetSessionId, exists: true, goal: summarizeGoal(view) }
          }
          if (before === undefined) {
            const error = new Error(`GOAL_NOT_FOUND: session ${targetSessionId} has no current goal`)
            error.code = 'GOAL_NOT_FOUND'
            throw error
          }
          const ref = { id: before.id, revision: before.revision }
          let view
          if (action === 'edit') {
            const request = {}
            if (args.objective !== undefined) request.objective = args.objective
            if (args.maxGoalRounds !== undefined) request.maxGoalRounds = args.maxGoalRounds
            view = goals.edit(target, ref, request)
          } else if (action === 'pause') {
            view = goals.pause(target, ref)
          } else if (action === 'resume') {
            view = goals.resume(target, ref)
          } else if (action === 'complete') {
            view = goals.complete(target, ref)
          } else {
            const reason = args.blockedReason
            const code = typeof reason?.code === 'string' && reason.code.trim().length > 0
              ? reason.code.trim() : 'blocked-by-butler'
            const message = typeof reason?.message === 'string' && reason.message.trim().length > 0
              ? reason.message.trim() : 'Blocked by the registered butler'
            view = goals.block(target, ref, { code, message })
          }
          await audit(action, before, view)
          return { sessionId: targetSessionId, exists: true, goal: summarizeGoal(view) }
        } catch (error) {
          throw prefixCode(error)
        }
      },
    }))
    return () => {
      offReport()
      offSend()
      offReadReply()
      offModels()
      offSetModel()
      offSetTeam()
      offNewSession()
      offArchive()
      offRestore()
      offListArchived()
      offDeleteWorkspace()
      offAnswerQuestion()
      offCompact()
      offRepairTools()
      offToolDiagnose()
      offGoal()
    }
  })

  // ---- Tool visibility: non-butler agents must not even see butler_* ----
  // Tools are registered context-globally, so without this every session's
  // request header carries all 15 butler tool schemas even though the guard
  // denies them. Each non-butler agent gets an agent-scoped
  // tools.restrict({ deny }) owned by its own context; it is lifted when the
  // user registers that session (or a verified fork takes over the role) and
  // re-applied when it loses the role. The deny list is intersected with the
  // tools actually registered, so a partial registration or ordering
  // difference never throws; the guard stays as the enforcement backstop.
  const hiddenToolDisposers = new Map()
  const butlerToolNamesFor = (agent) => {
    try {
      const visible = ctx.tools.definitions(agent)
      if (Array.isArray(visible)) {
        const names = new Set(visible.map(definition => definition?.name))
        return BUTLER_TOOL_NAMES.filter(name => names.has(name))
      }
    } catch { /* fall back to the full list */ }
    return [...BUTLER_TOOL_NAMES]
  }
  const hideButlerTools = (agent) => {
    if (hiddenToolDisposers.has(agent)) return
    const deny = butlerToolNamesFor(agent)
    if (deny.length === 0) return
    try {
      const dispose = agent.ctx.effect(() => agent.ctx.tools.restrict({ deny }))
      hiddenToolDisposers.set(agent, dispose)
    } catch (error) {
      ctx.logger.warn('butler: could not hide butler tools from %s: %o', agent?.session?.id, error)
    }
  }
  const showButlerTools = (agent) => {
    const dispose = hiddenToolDisposers.get(agent)
    if (dispose === undefined) return
    hiddenToolDisposers.delete(agent)
    try { dispose() } catch (error) {
      ctx.logger.warn('butler: could not restore butler tools for %s: %o', agent?.session?.id, error)
    }
  }
  /** Tools stay visible to the session that may hold/claim the role (same rule as the guard). */
  const butlerToolAllowed = (agent, registry) => {
    if (!registry.butlerSessionId) return false
    if (agent.session.id === registry.butlerSessionId) return true
    const registeredAgent = ctx.agents.get(registry.butlerSessionId)
    try {
      return butlerIdentityDecision({
        callerSessionId: agent.session.id,
        callerCwd: cwdOf(agent.session),
        callerCreatedAt: agent.session.header?.createdAt,
        callerIsRoot: ctx.subagents.rootOf(agent) === agent,
        registeredSessionId: registry.butlerSessionId,
        registeredCwd: registeredAgent === undefined ? undefined : cwdOf(registeredAgent.session),
        registeredAt: registry.registeredAt,
        registeredStillLive: registeredAgent !== undefined,
        callerIsForkOfRegistered: registeredAgent === undefined
          ? false
          : isVerifiedForkOf(agent.session, registeredAgent.session),
      }).action !== 'deny'
    } catch {
      return false
    }
  }
  const syncButlerToolVisibility = () => {
    const registry = domain.global.get()
    for (const agent of ctx.agents.list()) {
      try {
        // Tools and the role section travel together: a non-butler must not
        // keep receiving the butler role prompt after /butler moves the role.
        if (butlerToolAllowed(agent, registry)) {
          showButlerTools(agent)
          registerRole(agent)
        } else {
          hideButlerTools(agent)
          unregisterRole(agent)
        }
      } catch (error) {
        ctx.logger.warn('butler: tool visibility sync failed for %s: %o', agent?.session?.id, error)
      }
    }
  }

  // Monotonic authority guard: global coordination tools belong to the
  // registered butler session only. Registration itself is user-authority
  // (/butler command); the tool cannot seize an existing registration.
  // Identity follows a session fork: an edit/rewind creates a NEW session id
  // with no parentSession lineage, so a strict equality check would disable
  // the butler forever. The migration is narrow (same cwd, created after
  // registration, root session only) and is persisted immediately.
  const migratedNote = new Map()
  ctx.effect(() => ctx.tools.guard((exec) => {
    // 2026-12-14 incident: agent-initiated plugin_manager mutations can hang and
    // leave include:butler disabled on disk. Block mutations for all agents;
    // only the user (Plugins page / DSH restart) may reload plugins.
    if (exec.name === 'plugin_manager' && exec.agent) {
      const reason = pluginManagerGuardReason(exec.arguments?.action)
      if (reason !== undefined) return reason
    }
    if (!BUTLER_TOOL_NAMES.includes(exec.name)) return undefined
    if (!exec.agent) return 'butler tools require an owning agent session'
    const registry = domain.global.get()
    const caller = exec.agent
    const registeredAgent = registry.butlerSessionId ? ctx.agents.get(registry.butlerSessionId) : undefined
    // Official fork() creates a seeded child (isSeeded + inheritedEventCount)
    // while the source session may remain live (commands.ts:230-311). Prove the
    // caller is a fork OF THIS butler's log by fingerprinting the inherited
    // prefix; an unrelated same-workspace session cannot pass this check.
    const callerIsForkOfRegistered = registeredAgent === undefined
      ? false
      : isVerifiedForkOf(caller.session, registeredAgent.session)
    const decision = butlerIdentityDecision({
      callerSessionId: caller.session.id,
      callerCwd: cwdOf(caller.session),
      callerCreatedAt: caller.session.header.createdAt,
      callerIsRoot: ctx.subagents.rootOf(caller) === caller,
      registeredSessionId: registry.butlerSessionId,
      registeredCwd: registeredAgent === undefined ? undefined : cwdOf(registeredAgent.session),
      registeredAt: registry.registeredAt,
      // A live butler keeps the role unless the caller is a verified seeded
      // fork of its own log (the official fork keeps the source live).
      registeredStillLive: registeredAgent !== undefined,
      callerIsForkOfRegistered,
    })
    if (decision.action === 'migrate') {
      const previousId = registry.butlerSessionId
      const now = Date.now()
      // Migration bounce: if the role was taken FROM this caller very recently,
      // the previous migration was a misfire. Roll it back instead of
      // widening the churn into a bidding war between two sessions.
      const bounced = registry.migratedFrom === caller.session.id
        && typeof registry.migratedAt === 'number'
        && now - registry.migratedAt < IDENTITY_BOUNCE_MS
      if (bounced) {
        void domain.global.set({
          butlerSessionId: previousId,
          registeredAt: registry.registeredAt,
          migratedFrom: registry.migratedFrom,
          migratedAt: registry.migratedAt,
        }).then(() => syncButlerToolVisibility())
          .catch(error => ctx.logger.warn('butler: identity rollback failed to persist: %o', error))
        return `butler identity restored to ${previousId}: this session took it ${Math.round((now - registry.migratedAt) / 1000)}s ago `
          + 'and is handing it back, which means the earlier migration was a misfire. '
          + `Use /butler in the intended session to choose the butler explicitly.`
      }
      // Persist the new identity so it survives a restart, and remember to
      // tell the user on this session's next butler tool result.
      void domain.global.set({
        butlerSessionId: caller.session.id,
        registeredAt: registry.registeredAt,
        migratedFrom: previousId,
        migratedAt: now,
      }).then(() => syncButlerToolVisibility())
        .catch(error => ctx.logger.warn('butler: identity migration failed to persist: %o', error))
      migratedNote.set(caller.session.id, previousId)
      // An identity move silently redirects every future alert, so announce it
      // to BOTH sessions instead of leaving a quiet `Note:` in one report.
      const notice = `[butler 身份迁移] 管家身份已从 ${previousId} 自动迁移到 ${caller.session.id}`
        + `\n原因：${decision.reason}`
        + `\n时间：${new Date(now).toISOString()}`
        + '\n此前投递给旧管家的告警不会自动补发。若这是误判，请在预期会话执行 /butler 重新指定。'
      queueToButler(caller.session.id, notice)
      ctx.logger.warn('butler: identity migrated %s -> %s (%s)', previousId, caller.session.id, decision.reason)
      return undefined
    }
    if (decision.action === 'deny') return decision.reason
    return undefined
  }))

  // In-flight model requests, keyed by session id. Set on an assistant-stream
  // `start` frame (published BEFORE the first chunk) and cleared on any chunk
  // or at turn end. A request that produced a chunk is SLOW, never stuck.
  const inflight = new Map()
  // Stuck alerts already raised for a session's current turn. This map lives
  // OUTSIDE the per-request `inflight` window: every step opens its own window
  // (and every host retry re-opens one), so a per-window flag let a single turn
  // with 10 slow steps alert 10+ times. Cleared when that session is disposed.
  const stuckAlertedTurns = new Map()

  /**
   * Observe durable model-error evidence that does not pass through
   * `agent/request-error`: an `assistant/attempt` finish error and the
   * authoritative `turn/end` reason. Attempt errors only record (a retry may
   * recover them); a failed `turn/end` alerts once per turn. Successful
   * `assistant/message` events clear attempt markers so a recovered retry is
   * not reported as an interrupted turn.
   */
  const inspectModelErrorEvent = (session, event) => {
    try {
      // A completed/aborted turn is clean: clear any in-turn marker so the next
      // turn cannot inherit it (covers drivers that never emit idle→running).
      const cleanTurnEnd = event?.type === 'turn/end' && event.data?.reason?.kind !== 'error'
      const observed = cleanTurnEnd ? undefined : modelErrorFromEvent(event)
      if (!cleanTurnEnd && !observed) return
      const entry = healthOf(session.id)
      if (cleanTurnEnd || observed.kind === 'assistant-message') {
        if (entry.turnErrorAt !== undefined || entry.attemptErrorAt !== undefined) {
          entry.turnErrorAt = undefined
          entry.attemptErrorAt = undefined
          persistHealth(session.id)
        }
        return
      }
      const now = Date.now()
      const failure = observed.failure ?? {}
      const code = String(failure.code ?? 'UNKNOWN')
      const message = String(failure.message ?? '')
      const recordFacts = () => {
        entry.lastError = `${code}: ${message}`.slice(0, 300)
        entry.lastErrorAt = now
        entry.lastSeen = now
        entry.lastErrorCode = code
        if (typeof failure.status === 'number') entry.lastErrorStatus = failure.status
        if (failure.requestId !== undefined) entry.lastErrorRequestId = String(failure.requestId)
      }
      if (observed.kind === 'attempt') {
        entry.turnFailureCount = (Number(entry.turnFailureCount) || 0) + 1
        entry.attemptErrorAt = now
        entry.turnErrorAt = now
        recordFacts()
        persistHealth(session.id)
        return
      }
      // turn/end: the authoritative end of a failed turn. `agent/turn-stopping`
      // already ran BEFORE this event, so fall back to alerting directly here
      // when it did not see the error.
      recordFacts()
      entry.turnFailureCount = Math.max(Number(entry.turnFailureCount) || 0, 1)
      entry.turnErrorAt = undefined
      entry.attemptErrorAt = undefined
      const turn = observed.turn
      if (turn !== undefined && entry.interruptedTurnAlertedTurn === turn) {
        persistHealth(session.id)
        return
      }
      if (turn !== undefined) entry.interruptedTurnAlertedTurn = turn
      entry.errorEpisodeAlertedAt = now
      // A failed turn also arms the existing recovery notice: the next
      // successful stream chunk reports that model responses are back.
      entry.alertedAt = now
      persistHealth(session.id)
      const agent = ctx.agents.get(session.id)
      const route = entry.lastRoute || (agent ? formatRoute(agent.options) : '')
      const failures = Number(entry.turnFailureCount) > 0
        ? Number(entry.turnFailureCount)
        : Math.max(1, Number(entry.consecutiveErrors) || 0)
      queueToButler(session.id, formatInterruptedTurnAlert({
        sessionId: session.id,
        code,
        status: failure.status,
        message,
        requestId: failure.requestId,
        route,
        consecutiveErrors: failures,
        turn,
        now,
      }) + `\n工作区：${cwdOf(session) || 'unknown'}`)
    } catch (error) {
      ctx.logger.warn('butler: model error event handling failed for %s: %o', session.id, error)
    }
  }

  // Health sentinel: observe only; the request-error waterfall decision stays
  // with its owner. Every mutation persists so restarts keep the baseline.
  ctx.effect(() => {
    const offs = []
    // Session events are the durable source of truth for question calls and
    // replies. The global mode is required because sessions are not children of
    // this plugin's context. A snapshot on mount covers cards that were already
    // waiting when the listener was installed.
    offs.push(ctx.on('session/event', (session, event) => {
      inspectQuestionEvent(session, event)
      inspectModelErrorEvent(session, event)
      inspectBriefTurnEvent(session, event)
    }, { global: true }))
    offs.push(ctx.on('session/disposed', (session) => {
      stuckAlertedTurns.delete(session.id)
      void requeueDelivered(session.id, 'session was disposed while delivered briefs were unconsumed')
        .catch(error => ctx.logger.warn('butler: could not requeue briefs after session dispose %s: %o', session.id, error))
    }, { global: true }))
    for (const agent of ctx.agents.list()) {
      try {
        scanPendingQuestionEvents(agent.session, agent.session.snapshotEvents())
      } catch (error) {
        ctx.logger.warn('butler: could not scan existing question calls for %s: %o', agent.session.id, error)
      }
    }
    offs.push(ctx.on('agent/created', ({ agent }) => {
      try { scanPendingQuestionEvents(agent.session, agent.session.snapshotEvents()) }
      catch (error) { ctx.logger.warn('butler: could not scan resumed questions for %s: %o', agent.session.id, error) }
    }, { global: true }))
    offs.push(ctx.on('agent/request-error', (payload, next) => {
      const entry = healthOf(payload.agent.session.id)
      entry.consecutiveErrors += 1
      entry.lastError = `${payload.failure.code}: ${payload.failure.message}`.slice(0, 300)
      entry.lastErrorAt = Date.now()
      entry.lastSeen = Date.now()
      // Structured facts for the interrupted-turn alert, which must name the
      // code/status/requestId even when the threshold alert never fires.
      entry.turnErrorAt = entry.lastErrorAt
      entry.lastErrorCode = String(payload.failure.code ?? 'UNKNOWN')
      if (typeof payload.failure.status === 'number') entry.lastErrorStatus = payload.failure.status
      if (payload.failure.requestId !== undefined) entry.lastErrorRequestId = String(payload.failure.requestId)
      // Attribute the failure to the route actually used for THIS request.
      const route = entry.lastRoute || formatRoute(payload.agent.options)
      persistHealth(payload.agent.session.id)
      // The host retries a failed attempt internally; consecutive errors reaching
      // the threshold means it keeps failing, so this one is worth the user's time.
      // This threshold alarm stays as the "still failing mid-turn" backstop;
      // the interrupted-turn alarm in `agent/turn-stopping` covers the single
      // error that already ended a turn.
      if (entry.consecutiveErrors === config.errorAlertThreshold) {
        entry.alertedAt = entry.lastErrorAt
        persistHealth(payload.agent.session.id)
        queueToButler(payload.agent.session.id, formatFailureAlert({
          sessionId: payload.agent.session.id,
          code: payload.failure.code,
          status: payload.failure.status,
          message: payload.failure.message,
          requestId: payload.failure.requestId,
          route,
          consecutiveErrors: entry.consecutiveErrors,
          now: entry.lastErrorAt,
        }) + `\n工作区：${cwdOf(payload.agent.session) || 'unknown'}`
          + '\n（这是自动告警。请转告用户，不要自行中断该会话。）')
      }
      return next()
    }))
    // Live token flow: `start` opens the window, any `chunk` proves liveness.
    offs.push(ctx.on('agent/assistant-stream', (payload) => {
      const sessionId = payload.agent.session.id
      const frame = payload.frame
      if (frame.type === 'start') {
        // One stuck alert per TURN, not per attempt: the host retries a failed
        // request up to 5 times and each retry opens a fresh `start` window, so
        // a per-attempt flag would let one bad turn alert five times.
        const previous = inflight.get(sessionId)
        const alertedThisTurn = (previous !== undefined && previous.turn === frame.turn && previous.alerted)
          || stuckAlertAlreadyRaised(stuckAlertedTurns, sessionId, frame.turn)
        inflight.set(sessionId, {
          startedAt: Date.now(), alerted: Boolean(alertedThisTurn), chunked: false, turn: frame.turn, step: frame.step,
        })
        return
      }
      if (frame.type === 'chunk') {
        const current = inflight.get(sessionId)
        if (current) current.chunked = true
        // A token arrived: any earlier failure episode has recovered.
        const entry = health.get(sessionId)
        if (entry && entry.alertedAt) {
          queueToButler(sessionId, formatRecoveryNotice({ sessionId, kind: entry.lastError, since: entry.alertedAt }))
          entry.alertedAt = undefined
          persistHealth(sessionId)
        }
        return
      }
      if (frame.type === 'end') inflight.delete(sessionId)
    }))
    offs.push(ctx.on('agent/error', (payload) => {
      const entry = healthOf(payload.agent.session.id)
      entry.lastError = String(payload.error && payload.error.message || payload.error).slice(0, 300)
      entry.lastErrorAt = Date.now()
      entry.lastSeen = Date.now()
      // The machine reports a failure here even when it has no in-turn position
      // for a durable record. It still ends the turn, so the interrupted-turn
      // alarm must see it; without this marker a non-request error would finish
      // a turn silently.
      entry.turnErrorAt = entry.lastErrorAt
      if (entry.consecutiveErrors === 0) entry.consecutiveErrors = 1
      persistHealth(payload.agent.session.id)
    }))
    offs.push(ctx.on('agent/pre-step', (payload, next) => {
      // Record the route this step will use, so a later failure can name it.
      const entry = healthOf(payload.agent.session.id)
      const route = formatRoute(payload.modelSelection)
      if (route) {
        entry.lastRoute = route
        persistHealth(payload.agent.session.id)
      }
      // Tool-set health: `preStep` calls tools.resolve() BEFORE this waterfall,
      // so the definitions visible to this agent right now are exactly what the
      // coming request will offer the model. A degraded set here explains every
      // `unknown tool` the model is about to hit, and the advice differs from a
      // permission denial (see toolSetAlertDue / tool-recovery.md).
      // `definitions()` is the synchronous, side-effect-free view: it does not
      // evaluate conditional `when` predicates or need the step signal.
      try {
        const definitions = ctx.tools.definitions(payload.agent)
        const health = toolSetHealth(definitions.map(definition => definition.name))
        const state = health.ok ? 'ok' : 'degraded'
        if (toolSetAlertDue(health, entry.toolSetState)) {
          entry.toolSetState = state
          entry.toolSetAlertedAt = Date.now()
          persistHealth(payload.agent.session.id)
          queueToButler(payload.agent.session.id, formatToolSetAlert({
            sessionId: payload.agent.session.id,
            missing: health.missing,
            severity: health.severity,
            total: health.total,
            now: Date.now(),
          }) + `\n工作区：${cwdOf(payload.agent.session) || 'unknown'}`)
        } else if (health.ok && entry.toolSetState === 'degraded') {
          // Healthy again: clear the episode so the NEXT degradation alerts.
          entry.toolSetState = 'ok'
          entry.toolSetAlertedAt = 0
          persistHealth(payload.agent.session.id)
        }
      } catch (error) {
        // Introspection must never break the step waterfall.
        ctx.logger.warn('butler: tool-set health probe failed for %s: %o', payload.agent.session.id, error)
      }
      return next()
    }))
    offs.push(ctx.on('agent/status', (payload) => {
      // A turn starts when a session goes idle→running: observeStatus resets
      // the CURRENT-turn baseline there. Without this, idle time before the
      // turn counted as running time and produced false stall alerts.
      health.set(payload.agent.session.id, observeStatus(healthOf(payload.agent.session.id), payload.status, Date.now()))
      persistHealth(payload.agent.session.id)
    }))
    offs.push(ctx.on('agent/turn-stopping', (payload) => {
      // Turn end promotes the session to idle explicitly (see observeTurnStopping).
      const stoppingId = payload.agent.session.id
      inflight.delete(stoppingId)
      // Read the error facts BEFORE observeTurnStopping: that helper resets
      // `consecutiveErrors` to 0 as part of promoting the session to idle, so
      // reading it afterwards would always look clean.
      const beforeStop = healthOf(stoppingId)
      const errorsAtStop = Number(beforeStop.consecutiveErrors) || 0
      const errorAtStop = beforeStop.turnErrorAt
      // Only a marker from THIS turn counts. `consecutiveErrors` can carry a
      // previous turn's re-seated count and must never make a clean turn look
      // interrupted.
      const turnHadError = errorAtStop !== undefined && errorAtStop > 0
      const failureCount = Number(beforeStop.turnFailureCount) > 0
        ? Number(beforeStop.turnFailureCount)
        : Math.max(errorsAtStop, turnHadError ? 1 : 0)
      health.set(stoppingId, observeTurnStopping(healthOf(stoppingId), Date.now()))
      const stoppingEntry = healthOf(stoppingId)
      // Re-seat the error facts observeTurnStopping just cleared, so the alert
      // below and the episode dedupe both see the real state.
      stoppingEntry.turnErrorAt = errorAtStop
      stoppingEntry.attemptErrorAt = undefined
      if (turnHadError) stoppingEntry.consecutiveErrors = errorsAtStop
      persistHealth(stoppingId)
      // A turn that ENDED while the session still carried model errors means the
      // host's own retries did not recover it: the user lost this turn's work.
      // Report that even for a SINGLE error (the threshold alert only fires at
      // `errorAlertThreshold` consecutive failures, which silently missed
      // session-a1824596: one error, turn ended, no alert).
      if (errorInterruptDue(stoppingEntry, turnHadError, payload.turn)) {
        const alertedAt = Date.now()
        stoppingEntry.interruptedTurnAlertedTurn = payload.turn
        stoppingEntry.errorEpisodeAlertedAt = alertedAt
        stoppingEntry.alertedAt = alertedAt
        persistHealth(stoppingId)
        const route = stoppingEntry.lastRoute || formatRoute(payload.agent.options)
        const rawLastError = String(stoppingEntry.lastError || '')
        const codePrefix = stoppingEntry.lastErrorCode ? `${stoppingEntry.lastErrorCode}: ` : ''
        const alertMessage = codePrefix && rawLastError.startsWith(codePrefix)
          ? rawLastError.slice(codePrefix.length) : rawLastError
        queueToButler(stoppingId, formatInterruptedTurnAlert({
          sessionId: stoppingId,
          code: stoppingEntry.lastErrorCode,
          status: stoppingEntry.lastErrorStatus,
          message: alertMessage,
          requestId: stoppingEntry.lastErrorRequestId,
          route,
          consecutiveErrors: failureCount,
          turn: payload.turn,
          now: alertedAt,
        }) + `\n工作区：${cwdOf(payload.agent.session) || 'unknown'}`)
      }
      // A clean turn re-arms the episode so the NEXT interrupted turn reports.
      if (!turnHadError) {
        stoppingEntry.errorEpisodeAlertedAt = undefined
        stoppingEntry.turnErrorAt = undefined
        stoppingEntry.attemptErrorAt = undefined
        stoppingEntry.turnFailureCount = 0
        persistHealth(stoppingId)
      }
      // A dispatched session finished a turn: wake the butler so it can report
      // to the user proactively instead of waiting to be asked. ALL briefs this
      // turn consumed are reported in ONE alert: briefs sent while the target
      // was already running are steered into the SAME turn, so one turn end
      // completes them together. Emitting one alert per brief produced a burst
      // of near-identical notifications (the 12:39 four-alert incident), each
      // carrying the original brief text. Ids replace that text; detail lives
      // in the outbox. Different turns still alert independently.
      const targetId = stoppingId
      const pendingKeys = watchKeysOf(targetId)
      if (pendingKeys.length > 0) {
        const messageIds = []
        for (const key of pendingKeys) {
          if (!watches.get(key)) continue
          messageIds.push(key)
          void disarmWatch(key)
        }
        if (messageIds.length > 0) {
          queueToButler(targetId, formatCompletionAlert({
            targetSessionId: targetId,
            turn: payload.turn,
            workspace: cwdOf(payload.agent.session) || 'unknown',
            messageIds,
            now: Date.now(),
          }))
        }
      }
    }))
    offs.push(ctx.on('agent/disposed', (payload) => {
      health.delete(payload.agent.session.id)
      void requeueDelivered(payload.agent.session.id, 'session was disposed while delivered briefs were unconsumed')
        .catch(error => ctx.logger.warn('butler: could not requeue briefs after agent dispose %s: %o', payload.agent.session.id, error))
    }))
    return () => {
      for (const off of offs) off()
    }
  })

  // Durable outbox delivery: two-phase (persist intent, steer, persist outcome)
  // with an attempt cap; delivered records kept 7 days. Also detects stalled
  // running sessions and prunes stale health records.
  const RETENTION_MS = 7 * 24 * 3600 * 1000
  // A pass that outlives the timer interval must not overlap the next one:
  // two concurrent passes could both read the same pending record and steer
  // it twice (the short-id prefix lets receivers dedupe, but we avoid it).
  let deliveryPassRunning = false
  const deliverPass = async () => {
    if (deliveryPassRunning) return
    deliveryPassRunning = true
    try {
      await deliverPassOnce()
    } finally {
      deliveryPassRunning = false
    }
  }
  const deliverPassOnce = async () => {
    const now = Date.now()
    const keys = [...outbox.keys()].sort((left, right) => {
      const a = outbox.get(left)
      const b = outbox.get(right)
      return (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0)
        || (left < right ? -1 : left > right ? 1 : 0)
    })
    for (const key of keys) {
      const message = outbox.get(key)
      if (!message) continue
      if (message.status === 'delivered') {
        if (message.deliveredAt && now - message.deliveredAt > RETENTION_MS) {
          await outbox.delete(key).catch(() => {})
        }
        continue
      }
      if (message.status === 'canceled') {
        if (message.archivedAt && now - message.archivedAt > RETENTION_MS) {
          await outbox.delete(key).catch(() => {})
        }
        continue
      }
      if (message.status !== 'pending') continue
      // Preserve send order per target: a later brief waits until every earlier
      // pending message for the same target has been steered. Without this, a
      // cold target resumed for brief #1 makes brief #2 look "live" in the same
      // pass, so #2 was steered before #1 (and could be the only one consumed).
      const earlierPending = keys.some(otherKey => {
        if (otherKey === key) return false
        const other = outbox.get(otherKey)
        if (!other || other.status !== 'pending' || other.targetSessionId !== message.targetSessionId) return false
        const otherAt = Number(other.createdAt) || 0
        const messageAt = Number(message.createdAt) || 0
        return otherAt < messageAt || (otherAt === messageAt && otherKey < key)
      })
      if (earlierPending) continue
      if ((message.attempts || 0) >= MAX_ATTEMPTS) {
        await outbox.update(key, current => current.status === 'pending' ? {
          ...current,
          status: 'failed',
          failureReason: current.failureReason || 'delivery attempts exhausted',
          failureDetail: current.failureDetail || `target ${current.targetSessionId} could not be delivered after ${MAX_ATTEMPTS} attempts`,
        } : current).catch(() => {})
        continue
      }
      const target = ctx.agents.get(message.targetSessionId)
      if (!target) {
        // Cold target: resuming only LOADS the session (no turn starts, no
        // model call), so the brief can be delivered without the user first
        // opening the session by hand. The handle is retained so the session
        // stays live and visible in the sidebar until the plugin unloads.
        let handle
        try {
          await outbox.update(key, current => current.status === 'pending'
            ? { ...current, attempts: (current.attempts || 0) + 1 } : current)
          if (outbox.get(key)?.status !== 'pending') continue
          // A cold SUBAGENT must never be resumed on its own: without its root
          // it has no resident activation, so team tools fail with "agent has
          // no active runtime owner" and the lead cannot address it. Deliver
          // through the root's subagent tree instead (restores membership).
          const deliveryLabel = message.kind === 'alert' ? 'Butler alert' : 'Butler brief'
          const deliveryPrefix = `[${deliveryLabel} #${message.id.slice(0, 8)}] `
          const deliveryWatch = message.kind === 'brief'
            && message.fromSessionId === domain.global.get().butlerSessionId
          const deliverySignal = new AbortController().signal
          const picture = await coldWakePicture(message.targetSessionId, deliverySignal)
          if (picture.isSubagent) {
            if (deliveryWatch) await armWatch(message)
            try {
              const routed = await deliverColdSubagentBrief(message, { prefix: deliveryPrefix, signal: deliverySignal })
              await outbox.update(key, current => ({
                ...current,
                status: 'delivered',
                deliveredAt: Date.now(),
                attempts: 0,
              }))
              if (routed?.goalHint !== undefined) {
                void queueToButler(message.targetSessionId,
                  `[butler route note] brief ${message.id.slice(0, 8)} was delivered to subagent ${message.targetSessionId} `
                  + `through its root ${routed.rootSessionId}`
                  + `${routed.rootWasCold ? ' (the root was cold and was woken for this)' : ''}. `
                  + routed.goalHint)
              }
            } catch (error) {
              if (deliveryWatch) await disarmWatch(message.id)
              const refused = error?.code === 'SUBAGENT_COLD_WAKE_REFUSED'
              const attempts = Number(outbox.get(key)?.attempts) || 0
              if (refused || attempts >= MAX_ATTEMPTS) {
                await outbox.update(key, row => row.status === 'pending' ? {
                  ...row,
                  status: 'failed',
                  failureReason: refused ? 'subagent cold wake refused' : 'subagent brief delivery failed',
                  failureDetail: String(error?.message ?? error).slice(0, 600),
                } : row).catch(() => {})
                void queueToButler(message.targetSessionId,
                  `[butler delivery failed] brief ${message.id.slice(0, 8)} to ${message.targetSessionId}: `
                  + String(error?.message ?? error).slice(0, 600))
              }
              // Otherwise leave it pending: the next pass retries.
            }
            continue
          }
          const presets = ctx.get('agentPresets')
          handle = await ctx.agents.resume({
            resumeSessionId: message.targetSessionId,
            setup: async (agentCtx, agent) => {
              if (presets) await presets.mount(agentCtx, presets.presetForSession(agent.session) ?? undefined)
            },
          })
          const agent = handle.agent
          const presetId = presets?.presetForSession(agent.session)
          const health = toolSetHealth(ctx.tools.definitions(agent).map(definition => definition.name))
          // Restrictive presets can intentionally omit core tools. Only enforce
          // this invariant for standard; leave other presets in their recorded mode.
          if (presetId === 'standard' && !health.ok) {
            throw new Error(`standard preset missing core tools: ${health.missing.join(', ')}`)
          }
          const staleWarm = warmed.get(message.targetSessionId)
          if (staleWarm !== undefined) {
            warmed.delete(message.targetSessionId)
            await staleWarm.dispose().catch(disposeError =>
              ctx.logger.warn('butler: could not release stale warmed session %s: %o', message.targetSessionId, disposeError))
          }
          warmed.set(message.targetSessionId, handle)
          handle = undefined // ownership transferred to warmed
          await outbox.update(key, current => current.status === 'pending'
            ? { ...current, attempts: 0 } : current)
        } catch (error) {
          ctx.logger.warn('butler: could not resume/verify cold target %s: %o', message.targetSessionId, error)
          if (handle) await handle.dispose().catch(disposeError =>
            ctx.logger.warn('butler: could not release failed resume %s: %o', message.targetSessionId, disposeError))
          const current = outbox.get(key)
          const errorName = error?.name ?? ''
          const errorText = String(error?.message ?? error)
          const unknownSession = errorName === 'SessionPersistenceNotFoundError'
            || /SessionPersistenceNotFoundError|session ["'][^"']+["'] not found/i.test(errorText)
          const attempts = Number(current?.attempts) || 0
          const failed = unknownSession || (current?.status === 'pending' && attempts >= MAX_ATTEMPTS)
          if (failed && current?.status === 'pending') {
            const failureReason = unknownSession ? 'unknown session id' : 'cold target resume failed'
            const requested = message.targetInput ?? message.targetSessionId
            await outbox.update(key, row => row.status === 'pending' ? {
              ...row,
              status: 'failed',
              failureReason,
              failureDetail: errorText.slice(0, 300),
              ...(row.targetInput === undefined ? { targetInput: requested } : {}),
            } : row)
            void queueToButler(message.targetSessionId, unknownSession
              ? `[butler delivery failed] brief ${message.id.slice(0, 8)} to ${message.targetSessionId}`
                + (requested !== message.targetSessionId ? ` (requested "${requested}")` : '')
                + ': unknown session id — the message was NOT delivered and is now failed in the outbox.'
              : `[butler resume blocked] ${message.targetSessionId}: ${errorText.slice(0, 300)}`)
          }
        }
        continue
      }
      const label = message.kind === 'alert' ? 'Butler alert' : 'Butler brief'
      const prefix = `[${label} #${message.id.slice(0, 8)}] `
      // Arm the watch BEFORE steering: a fast target can finish its turn and
      // emit turn-stopping before the post-steer bookkeeping runs, which would
      // silently drop the completion notice. Only briefs the butler authored
      // arm it. Watches are keyed by messageId, so several briefs to the same
      // target queue up; a failed steer disarms exactly this message's watch
      // and leaves every other watch intact.
      const shouldWatch = message.kind === 'brief'
        && message.fromSessionId === domain.global.get().butlerSessionId
      if (shouldWatch) await armWatch(message)
      try {
        // Persist the delivery intent BEFORE steering: a crash in between
        // recovers to pending on activation (at-least-once, attempt-capped).
        await outbox.update(key, current => current.status === 'pending'
          ? { ...current, status: 'delivering', attempts: (current.attempts || 0) + 1 } : current)
        const resolutionKey = message.dedupeKey ?? key
        if (resolvedQuestionAlerts.has(resolutionKey)) await cancelQuestionAlert(key)
        if (resolvedQuestionAlerts.has(resolutionKey) || outbox.get(key)?.status !== 'delivering') {
          if (shouldWatch) await disarmWatch(message.id)
          continue
        }
        // steer delivers at the target's NEXT STEP BOUNDARY while running
        // (seconds), and starts a turn when idle.
        target.steer(createUserMessage({
          content: [{ type: 'text', text: prefix + message.text }],
          source: { kind: 'user' },
        }))
        await outbox.update(key, current => ({ ...current, status: 'delivered', deliveredAt: Date.now() }))
      } catch (error) {
        ctx.logger.warn('butler: delivery failed for %s: %o', key, error)
        // Disarm only THIS message's watch; other queued briefs stay watched.
        if (shouldWatch) await disarmWatch(message.id)
        // Never leave a message parked in 'delivering': return it to pending
        // so the next pass retries it; the attempt cap converts it to failed.
        await outbox.update(key, current => (
          current.status === 'delivering' ? { ...current, status: 'pending' } : current
        )).catch(updateError => ctx.logger.warn('butler: could not requeue %s: %o', key, updateError))
      }
    }

    // Stuck request scan: a model request that opened (assistant-stream `start`)
    // and still has produced NO token beyond the threshold. Any chunk clears the
    // window, so a long thinking phase can never be mistaken for a hang.
    // ONE alert per (session, turn): the turn-keyed map survives step boundaries
    // and host retries, and the entry is written only after the alert is queued.
    for (const [sessionId, stuck] of inflight) {
      if (!firstTokenStuckDue(stuck, now, config.firstTokenTimeoutMs)) continue
      const turn = stuck.turn
      if (stuckAlertAlreadyRaised(stuckAlertedTurns, sessionId, turn)) {
        stuck.alerted = true
        continue
      }
      if (!domain.global.get().butlerSessionId) break
      stuck.alerted = true
      const agent = ctx.agents.get(sessionId)
      await queueToButler(sessionId, formatStuckAlert({
        sessionId,
        route: health.get(sessionId)?.lastRoute || (agent ? formatRoute(agent.options) : ''),
        turn,
        step: stuck.step,
        startedAt: stuck.startedAt,
        now,
        thresholdMs: config.firstTokenTimeoutMs,
      }) + (agent ? `\n工作区：${cwdOf(agent.session) || 'unknown'}` : ''))
      if (turn !== undefined) stuckAlertedTurns.set(sessionId, turn)
    }

    // Stall REMINDER (not an order): a running session whose CURRENT turn has
    // exceeded stallMinutes gets one informational notice per turn. The
    // baseline is turnStartedAt (reset on each idle→running edge), never the
    // previous turn's end, so idle time is never counted as running time.
    const liveIds = new Set(ctx.agents.list().map(agent => agent.session.id))
    for (const agent of ctx.agents.list()) {
      if (agent.status !== 'running') continue
      const entry = health.get(agent.session.id)
      // Only mark the episode alerted when a butler exists to receive it;
      // otherwise the notice would be lost forever before a butler is set up.
      const registryNow = domain.global.get()
      if (!stallNoticeDue(entry, registryNow.butlerSessionId, now, config.stallMinutes)) continue
      entry.stallAlerted = true
      persistHealth(agent.session.id)
      const runningMinutes = Math.round((runningTimeOf(entry, now) || 0) / 60000)
      queueToButler(agent.session.id,
        `Long-turn notice (not an order): session ${agent.session.id} `
        + `(workspace ${cwdOf(agent.session) || 'unknown'}) has been in its current turn for `
        + `${runningMinutes} minutes without finishing a turn. Long turns are often legitimate. `
        + 'Check for progress indicators before reacting: recent tool calls, new events, or advancing work. '
        + 'Only if you see repeated failures or no progress at all should you consider a corrective brief — '
        + 'and state plainly to the user what evidence you saw. '
        + 'Do NOT ask the target session to stop working or end its turn merely because time passed.')
    }

    // Prune persisted health of DEAD sessions unseen beyond the retention
    // window. Live sessions keep their rows regardless of age; the in-memory
    // Map is not a guard here (startup loads every persisted row into it).
    for (const key of [...healthTable.keys()]) {
      const record = healthTable.get(key)
      if (shouldPruneHealth(record, now, RETENTION_MS, liveIds.has(key))) {
        health.delete(key)
        await healthTable.delete(key).catch(() => {})
      }
    }
  }
  ctx.effect(() => ctx.timer.interval(() => {
    deliverPass().catch((error) => {
      ctx.logger.warn('butler: delivery pass failed: %o', error)
    })
  }, config.deliveryIntervalMs))

  // ---- System memory sentinel ----
  // The 2026-12-18 renderer OOM was caused by an EXTERNAL process holding
  // 28.2 GB of commit (Windows event 2004: python.exe), not by this app's heap;
  // the renderer was killed for lack of system resources. The host plugin
  // cannot read the renderer heap or the commit charge, so this watches free
  // physical memory — the cheapest host-side proxy — and warns the butler
  // before the next crash instead of after it.
  let memoryAlertState
  const memoryAlertText = (problem) => [
    '⚠️ 系统内存告急（DSH 渲染进程可能被 OOM 杀掉）',
    `可用物理内存 ${problem.freeMb} MB，低于阈值 ${problem.thresholdMb} MB`
      + (problem.totalGb === undefined ? '' : `（共 ${problem.totalGb} GB）`),
    '先不要重启 DSH：运行 `.butler/tools/mem-watch.ps1` 找出私用内存最大的进程',
    '（常见是父进程已退出的 python.exe 等孤儿任务），结束泄漏进程即可恢复。',
    '历史：2026-12-18 13:56 崩溃即由外部 python.exe 占用 28.2 GB 提交内存引起。',
  ].join('\n')
  const checkMemoryPressure = async () => {
    const now = Date.now()
    const problem = memoryPressureProblem({
      freePhysicalBytes: freemem(),
      totalBytes: totalmem(),
      thresholdMb: config.memoryWatchFreeMb,
    })
    if (problem === undefined) {
      // Healthy again: a later episode may alert immediately.
      if (memoryAlertState?.alerted === true) {
        memoryAlertState = { alerted: false, at: now }
        ctx.logger.warn('butler: memory pressure cleared (free %d MB)', Math.round(freemem() / (1024 * 1024)))
      }
      return
    }
    if (!memoryAlertDue(memoryAlertState, now)) return
    ctx.logger.warn('butler: low system memory: free %d MB (threshold %d MB)', problem.freeMb, problem.thresholdMb)
    await queueToButler('butler:memory-watch', memoryAlertText(problem))
    // Record only after the attempt, so a missing-butler episode is retried.
    memoryAlertState = { alerted: true, at: now }
  }
  if (config.memoryWatch) {
    ctx.effect(() => ctx.timer.interval(() => {
      void checkMemoryPressure().catch(error =>
        ctx.logger.warn('butler: memory check failed: %o', error))
    }, config.memoryWatchIntervalMs))
  }

  // ---- Desktop crash-report watcher ----
  // DSH Desktop writes crash-<time>-<source>.log when the renderer/host dies
  // (lib/main.js). This plugin runs in the Host and cannot see renderer memory
  // or exit codes, but it can surface each new report to the butler with the
  // host-side context a post-mortem needs. One report is queued per file.
  const desktopCrashLogDir = () => {
    if (typeof process.env.DSH_DESKTOP_LOGS_DIR === 'string' && process.env.DSH_DESKTOP_LOGS_DIR.trim().length > 0) {
      return process.env.DSH_DESKTOP_LOGS_DIR.trim()
    }
    if (process.platform === 'win32') {
      const base = process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming')
      return path.join(base, '@deepseek-ai', 'dsh-desktop', 'logs')
    }
    if (process.platform === 'darwin') {
      return path.join(homedir(), 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop', 'logs')
    }
    const base = process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config')
    return path.join(base, '@deepseek-ai', 'dsh-desktop', 'logs')
  }
  const crashReportName = /^crash-\d{4}-\d{2}-\d{2}T[\d-]+Z-(?:host|web-boot|renderer|main)\.log$/
  const crashReportsSeen = new Set()
  const largestSessionLogs = async (limit = 5) => {
    const root = path.join(
      typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim().length > 0
        ? process.env.DSH_HOME.trim()
        : path.join(homedir(), '.dsh'),
      'sessions',
    )
    const found = []
    let workspaces
    try { workspaces = await readdir(root, { withFileTypes: true }) } catch { return found }
    for (const workspace of workspaces) {
      if (!workspace.isDirectory()) continue
      let sessions
      try { sessions = await readdir(path.join(root, workspace.name), { withFileTypes: true }) } catch { continue }
      for (const session of sessions) {
        if (!session.isDirectory()) continue
        try {
          const info = await stat(path.join(root, workspace.name, session.name, SESSION_LOG_FILE))
          if (info.isFile()) found.push({ id: session.name, bytes: info.size })
        } catch { /* no log for this session */ }
      }
    }
    found.sort((a, b) => b.bytes - a.bytes)
    return found.slice(0, limit).map(item => ({ id: item.id, mb: Number((item.bytes / (1024 * 1024)).toFixed(1)) }))
  }
  const scanDesktopCrashReports = async () => {
    const dir = desktopCrashLogDir()
    let names
    try { names = await readdir(dir) } catch { return }
    const now = Date.now()
    const fresh = []
    for (const name of names) {
      if (!crashReportName.test(name) || crashReportsSeen.has(name)) continue
      crashReportsSeen.add(name)
      try {
        const info = await stat(path.join(dir, name))
        if (info.isFile() && info.mtimeMs >= now - config.crashWatchLookbackMs) fresh.push({ name, mtimeMs: info.mtimeMs })
      } catch { /* vanished; ignore */ }
    }
    if (fresh.length === 0) return
    fresh.sort((a, b) => a.mtimeMs - b.mtimeMs)
    const sessions = await largestSessionLogs()
    const host = {
      freeMb: Math.round(freemem() / (1024 * 1024)),
      totalGb: Number((totalmem() / (1024 * 1024 * 1024)).toFixed(1)),
    }
    for (const item of fresh) {
      let report
      try { report = parseCrashReport(await readFile(path.join(dir, item.name), 'utf8')) } catch { continue }
      if (report === undefined) continue
      ctx.logger.warn('butler: desktop crash report detected: %s (%s)', item.name, report.errorLine ?? 'unparsed')
      await queueToButler('butler:crash-watch',
        formatCrashReportNotice({ report, fileName: item.name, host, sessions }))
    }
  }
  if (config.crashWatch) {
    ctx.effect(() => ctx.timer.interval(() => {
      void scanDesktopCrashReports().catch(error =>
        ctx.logger.warn('butler: crash-report scan failed: %o', error))
    }, config.crashWatchIntervalMs))
    // First scan immediately: after a restart this catches the crash that
    // happened just before this host started (within crashWatchLookbackMs).
    void scanDesktopCrashReports().catch(error =>
      ctx.logger.warn('butler: crash-report scan failed: %o', error))
  }

  // Warmed-session lifecycle: the handles are retained so those sessions stay
  // live and visible in the sidebar. Release them when this plugin unloads so
  // the agents are not orphaned.
  ctx.effect(() => () => {
    for (const [sessionId, handle] of warmed) {
      warmed.delete(sessionId)
      void handle.dispose().catch(error =>
        ctx.logger.warn('butler: could not release warmed session %s: %o', sessionId, error))
    }
  })

  // Butler role section lifecycle + tool-visibility sync.
  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      if (domain.global.get().butlerSessionId === agent.session.id) registerRole(agent)
      syncButlerToolVisibility()
    })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      const disposer = roleDisposers.get(agent)
      if (disposer !== undefined) {
        disposer()
        roleDisposers.delete(agent)
      }
      // The agent-scoped restriction is owned by the agent context; drop the
      // stale map entry and keep the remaining agents in sync.
      hiddenToolDisposers.delete(agent)
      syncButlerToolVisibility()
    })
    const registry = domain.global.get()
    if (registry.butlerSessionId) {
      const agent = ctx.agents.get(registry.butlerSessionId)
      if (agent) registerRole(agent)
    }
    // Cover agents already live at activation, then hide from all non-butlers.
    syncButlerToolVisibility()
    return () => {
      offCreated()
      offDisposed()
      for (const disposer of roleDisposers.values()) disposer()
      roleDisposers.clear()
      for (const dispose of hiddenToolDisposers.values()) {
        try { dispose() } catch { /* agent context may already be disposed */ }
      }
      hiddenToolDisposers.clear()
    }
  })

  // Human-facing /butler command. The command plane is USER authority: typing
  // /butler registers (or re-takes) the butler directly, which the model-facing
  // tool cannot do once a butler exists.
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: '@local/dsh-butler',
      name: 'butler',
      description: 'Become the Super Butler (user-authorized), broadcast a notice, or get a global progress report',
      input: { hint: '[report|notice <sessionId> <text>]' },
      handler: async ({ agent, rawInput }) => {
        const input = rawInput.trim()
        if (input === 'report') {
          agent.steer(createUserMessage({
            content: [{ type: 'text', text: 'Call butler_report and summarize the current global progress for me in my language.' }],
            source: { kind: 'user' },
          }))
          return { kind: 'success', text: 'Global report requested (butler session only; other sessions are denied by the guard).' }
        }
        // User-authority broadcast: the user may correct ANY session directly,
        // including one that is not the butler. This mirrors /butler's authority
        // over the registration and gives an audit-safe correction channel.
        if (input.startsWith('notice ')) {
          const rest = input.slice('notice '.length)
          const spaceAt = rest.indexOf(' ')
          if (spaceAt < 0) {
            return { kind: 'error', text: 'Usage: /butler notice <sessionId> <text>' }
          }
          const requestedTargetSessionId = rest.slice(0, spaceAt).trim()
          const text = rest.slice(spaceAt + 1).trim()
          if (!requestedTargetSessionId || !text) {
            return { kind: 'error', text: 'Usage: /butler notice <sessionId> <text>' }
          }
          let resolvedTarget
          try {
            resolvedTarget = await resolveTargetSession(requestedTargetSessionId)
          } catch (error) {
            return { kind: 'error', text: String(error && error.message || error) }
          }
          const targetSessionId = resolvedTarget.sessionId
          const id = randomUUID()
          await outbox.put(id, {
            id,
            targetSessionId,
            targetInput: requestedTargetSessionId,
            fromSessionId: agent.session.id,
            text: `[User notice] ${text}`,
            kind: 'brief',
            createdAt: Date.now(),
            status: 'pending',
            attempts: 0,
          })
          const live = resolvedTarget.liveAgent !== undefined
          const coldSubagent = !live && isSubagentSessionHeader(resolvedTarget.session?.header)
          return {
            kind: 'success',
            text: `Notice ${id.slice(0, 8)} queued for ${targetSessionId}`
              + (requestedTargetSessionId === targetSessionId ? '' : ` (resolved from ${requestedTargetSessionId})`)
              + ` — NOT consumed yet (${live
                ? 'live: enters its context at its next step boundary'
                : coldSubagent
                  ? 'cold subagent: delivered through its root\'s subagent tree (team membership preserved)'
                  : 'cold: butler is resuming the target now'}).`,
          }
        }
        const now = Date.now()
        await domain.global.set({ butlerSessionId: agent.session.id, registeredAt: now })
         // Cards can predate the /butler registration. Reconcile all live logs
         // now that a recipient exists; durable dedupe prevents repeats.
         scanAllLiveQuestions()
        registerRole(agent)
        syncButlerToolVisibility()
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: 'The user has registered this session as the Super Butler via /butler. '
            + 'Call butler_report and greet me with a concise global progress summary in my language. '
            + 'As the Super Butler you are my single entry point: I only talk to you. Dispatch leads directly with '
            + 'the subagent tool or butler_send, track and verify progress against evidence, correct drift, and alert '
            + 'me when projects stall or models fail. Never ask me to run commands or manage sessions myself.' }],
          source: { kind: 'user' },
        }))
        return {
          kind: 'success',
          text: 'This session is now the Super Butler (user-authorized registration).',
        }
      },
    })
  })
}
