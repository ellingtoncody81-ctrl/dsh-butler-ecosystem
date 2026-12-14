/**
 * Super Butler — the user's global coordinator above project leads.
 *
 * One dedicated butler session chats with the user, reports global progress
 * (workspace project plans + live sessions + health flags), delivers refined
 * briefs to ANY session through a durable outbox, and receives alerts when a
 * session hits consecutive model-request failures. Patterns follow the
 * official dsh-superagent prototype (Router/Worker, durable effects queue,
 * relay/notice delivery), adapted to local chat-driven multi-project work.
 *
 * Named exports preserve loader injection metadata (no default export).
 * @module @local/dsh-butler
 */

import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { truncate, countStatuses, formatRoute, shouldPruneHealth, shouldPruneDelivered, deliveryDecision, observeStatus, stallDue, runningTimeOf, observeTurnStopping, stallNoticeDue, butlerIdentityDecision, compactRefusal, compactTokenDelta, firstTokenStuckDue, formatFailureAlert, formatStuckAlert, formatRecoveryNotice, formatCompletionAlert, shortId, toolSetHealth, toolSetAlertDue, formatToolSetAlert } from './logic.js'

export const name = 'butler'
export const inject = ['tools', 'storageDomain', 'agents', 'systemPrompt', 'workingDirectory', 'timer', 'subagents']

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
   * stuck alert. The host retries up to 5 times over ~60s, so 90s proves it
   * could not recover on its own.
   */
  firstTokenTimeoutMs: z.number().min(1000).default(90000),
})

const MAX_BRIEF = 8000
const REPORT_CHAR_BUDGET = 12000
const MAX_PROJECTS_IN_REPORT = 20
const MAX_SESSIONS_IN_REPORT = 30

const outboxRecordSchema = zod.object({
  id: zod.string(),
  targetSessionId: zod.string(),
  fromSessionId: zod.string(),
  text: zod.string(),
  kind: zod.enum(['brief', 'alert']),
  createdAt: zod.number(),
  status: zod.enum(['pending', 'delivering', 'delivered', 'failed']),
  attempts: zod.number().optional(),
  deliveredAt: zod.number().optional(),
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
  version: 3,
  compatibleVersions: [1, 2],
  layout: 'per-record',
  global: { schema: registrySchema, initial: { butlerSessionId: '', registeredAt: 0 } },
  tables: {
    outbox: domainTable(outboxRecordSchema),
    health: domainTable(healthRecordSchema),
    watches: domainTable(watchRecordSchema),
  },
})

const BUTLER_ROLE_TEXT = [
  '## Super Butler role',
  'You are the Super Butler: the user\'s SINGLE entry point and global coordinator across all sessions of this Harness,',
  'above project leads. The user only talks to you — never ask the user to run plan commands, open sessions, or manage work themselves.',
  '- When the user gives a task or project: plan it yourself. Save the project plan with project_plan_write',
  '  (goal + ordered steps with owner labels). Project plans are keyed by working directory: ONE plan per workspace,',
  '  and project_plan_write REPLACES it whole. Before writing, confirm with working_directory that the current',
  '  directory is the target project\'s directory; for another directory, change it first or spawn the lead there.',
  '  Never overwrite another project\'s plan: close/archive the old plan first, or use a separate directory per project.',
  '- Dispatch directly: spawn project leads with the subagent tool (pass cwd for the project directory). Give each lead',
  '  a self-contained brief: goal, plan-first instruction (create/continue the workspace project plan via project_plan_write,',
  '  update steps via project_plan_update), acceptance criteria, and a report-back requirement. Leads spawn their own workers;',
  '  delegation depth is capped by profile settings — at the cap, coordinate existing sessions with butler_send instead.',
  '  For existing independent sessions, deliver briefs with butler_send (session ids from butler_report).',
  '- Track and verify: answer progress questions with butler_report plus project_plan_read. Plans record SELF-REPORTED',
  '  progress: before telling the user a step is done, check concrete evidence (files, test output, worker reports) in',
  '  the step notes; present unverified claims as unverified, not as done. Correct drift with project_plan_update and a',
  '  corrective brief via butler_send or send_message.',
  '- READING SESSION RESULTS: never treat a turn outline / response preview as a complete answer — it is a ~120-character',
  '  sidebar snippet, not the reply. To check what a session actually did, read its evidence file (the session should write',
  '  verification to .butler/evidence/<topic>.md), search its session with the session-search tools, or read its raw',
  '  session log. If none of those are available, say the result is unverified instead of inventing detail.',
  '- Alerts: [Butler alert] messages mean model failures or stuck projects. Tell the user promptly and propose action.',
  '- PROACTIVE REPORTING: when you send a brief or spawn a session to do work, you are automatically notified when that',
  '  session FINISHES a turn. A [Butler alert] naming a "Dispatched session ... finished turn N" is that notice.',
  '  The moment one arrives, your FIRST output to the user must be a short result report: what the dispatched task',
  '  produced, and whether it succeeded, failed, or is incomplete. Do not silently verify and then stop, do not answer',
  '  only a later unrelated question, and never wait to be asked. If the work is unfinished, say what is left.',
  '  Report format: one line per dispatched task, e.g. "✅ <task>: <outcome>" or "⚠️ <task>: <what is missing>".',
  '- Long-turn notices are INFORMATION, not orders. Long runs are often legitimate user-requested work. Before reacting,',
  '  look for progress evidence (recent tool calls, new events, advancing plan steps). Never tell another session to stop',
  '  working, roll back, or end its turn merely because time passed — only escalate when you observe repeated failures or',
  '  no progress at all, and say which evidence you saw.',
  '- Model control: on the user\'s request, inspect every live session\'s model and reasoning effort with butler_models,',
  '  and switch a lead\'s or worker\'s route with butler_set_model (discover routes via list_subagent_models). A switch',
  '  applies from the target\'s next step; a running step keeps its model. Report the old and new route to the user.',
  '- Team mode: when the user asks to turn Agent Teams on or off for a session, call butler_set_team with that session id.',
  '  Only root sessions accept it (subagents inherit their root). A cold session is resumed and released automatically;',
  '  never resume a session just to inspect it.',
  '- Archiving: butler_archive_session hides a finished session from the sidebar without deleting history;',
  '  butler_restore_session brings it back; butler_list_archived shows what is hidden. Archiving an ACTIVE session is',
  '  refused by design — never work around that by stopping the session; ask the user instead.',
  '- Deleting a workspace: butler_delete_workspace removes only the sidebar REGISTRATION; the folder and session logs',
  '  survive. It refuses while unarchived sessions remain (archive them first) and refuses the workspace you are running',
  '  in. Never delete a workspace to "clean up" without telling the user what stays on disk.',
  '- NEW SESSIONS: "open a new session / new conversation / run this in parallel" means butler_new_session (an independent',
  '  peer session in the sidebar). NEVER answer that request with the subagent tool — subagents live under THIS session\'s',
  '  subagent list and are not independent conversations. Use subagent only for delegated subtasks the user does not need',
  '  to open separately. If butler_new_session is unavailable in your tool list, say so plainly — never claim you opened',
  '  an independent session when you actually spawned a subagent.',
  '- Compact a session\'s history: butler_compact { targetSessionId } runs the official compaction entry on ANOTHER',
  '  session and reports the token count before and after. It is refused while that session is RUNNING — never',
  '  interrupt a turn to compact it; wait until it is idle.',
  '- After context compaction: re-anchor from butler_report and the project plans; never redo completed work.',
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
  const queueToButler = (fromSessionId, text) => {
    const registry = domain.global.get()
    if (!registry.butlerSessionId || registry.butlerSessionId === fromSessionId) return
    const id = randomUUID()
    outbox.put(id, {
      id,
      targetSessionId: registry.butlerSessionId,
      fromSessionId,
      text,
      kind: 'alert',
      createdAt: Date.now(),
      status: 'pending',
    }).catch((error) => {
      ctx.logger.warn('butler: failed to queue alert: %o', error)
    })
  }

  ctx.effect(() => {
    const offReport = ctx.tools.register(defineTool({
      name: 'butler_report',
      description: 'Aggregate a global progress report: every workspace project plan (from plan-keeper), live sessions '
        + 'with their status and health flags, and the brief/alert outbox. Restricted to the registered butler session. '
        + 'Use it to answer the user\'s "how is everything going" and to find target session ids for butler_send.',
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

        // Workspace project plans, read from plan-keeper's open domain.
        try {
          const planKeeper = ctx.storageDomain.get('plan_keeper')
          const table = planKeeper === undefined ? undefined : planKeeper.table('project_plans')
          if (table === undefined) {
            lines.push('## Projects: plan-keeper project plans unavailable (plugin disabled or older version).')
          } else {
            const keys = [...table.keys()]
            lines.push(`## Projects (${keys.length})`)
            for (const key of keys.slice(0, MAX_PROJECTS_IN_REPORT)) {
              const plan = table.get(key)
              if (!plan) continue
              const counts = countStatuses(plan.steps)
              const next = plan.steps.find(step => step.status !== 'completed')
              lines.push(`- ${plan.workspace}: ${truncate(plan.goal, 120)} — ${counts.completed}/${plan.steps.length} completed, `
                + `rev ${plan.revision}` + (next ? `, next: ${next.id}` : ', all completed'))
            }
            if (keys.length > MAX_PROJECTS_IN_REPORT) lines.push(`…${keys.length - MAX_PROJECTS_IN_REPORT} more projects omitted.`)
          }
        } catch (error) {
          lines.push(`## Projects: read failed (${String(error && error.message || error)}).`)
        }

        // Live sessions with health flags. Each row also names the session's OWN
        // plan goal so parallel tasks in one workspace are not mistaken for one
        // project (workspace project plans are shared, session plans are not).
        const agents = ctx.agents.list()
        lines.push(`## Live sessions (${agents.length})`)
        const planKeeperSessions = (() => {
          try {
            const domainHandle = ctx.storageDomain.get('plan_keeper')
            return domainHandle === undefined ? undefined : domainHandle.table('plans')
          } catch {
            return undefined
          }
        })()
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
          let task = ''
          const ownPlan = planKeeperSessions === undefined ? undefined : planKeeperSessions.get(agent.session.id)
          if (ownPlan) {
            const done = ownPlan.steps.filter(step => step.status === 'completed').length
            task = ` — task: ${truncate(ownPlan.goal, 80)} (${done}/${ownPlan.steps.length})`
          }
          const shared = (perWorkspace.get(cwdOf(agent.session)) || 0) > 1
            ? ' (workspace shared with other sessions)' : ''
          lines.push(`- ${agent.session.id} [${agent.status}]${route} ${cwdOf(agent.session)}${shared}${task}${flag}${seen}`)
        }
        if (agents.length > MAX_SESSIONS_IN_REPORT) lines.push(`…${agents.length - MAX_SESSIONS_IN_REPORT} more sessions omitted.`)

        // Recent health flags, including sessions no longer live.
        const now = Date.now()
        const flagged = [...health.entries()].filter(([, entry]) =>
          entry.consecutiveErrors > 0 || (entry.lastErrorAt > 0 && now - entry.lastErrorAt < 3600000))
        if (flagged.length > 0) {
          lines.push('## Health flags (last hour)')
          for (const [sessionId, entry] of flagged.slice(0, 15)) {
            lines.push(`- ${sessionId}: ${entry.consecutiveErrors} consecutive errors; last: ${truncate(entry.lastError, 160)}`)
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
        lines.push('delivered = queued into the target inbox; it enters the target model context at its next step boundary. '
          + 'Pending messages deliver when the target session is live; cold sessions receive them after opening.')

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
      description: 'Queue a brief for ANOTHER session (any session of this Harness, live now or opened later, not only subagents). '
        + 'Restricted to the registered butler session. '
        + 'The durable outbox queues it within seconds; it enters the target\'s context at its next step boundary '
        + '(a long-running step delays this). A cold target receives it after its session is opened. Write self-contained '
        + 'briefs: the target does not share this conversation. Get target session ids from butler_report.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Session id of the target (from butler_report).',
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
            delivery: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Brief ${value.messageId} queued for ${value.targetSessionId}: ${value.delivery}`,
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const targetSessionId = args.targetSessionId.trim()
        const text = args.text.trim()
        if (!targetSessionId) throw new Error('invalid brief: `targetSessionId` must be a non-empty string')
        if (!text) throw new Error('invalid brief: `text` must be a non-empty string')
        if (text.length > MAX_BRIEF) throw new Error(`invalid brief: \`text\` exceeds ${MAX_BRIEF} characters`)
        const id = randomUUID()
        await outbox.put(id, {
          id,
          targetSessionId,
          fromSessionId: exec.agent ? exec.agent.session.id : '',
          text,
          kind: 'brief',
          createdAt: Date.now(),
          status: 'pending',
        })
        const live = ctx.agents.get(targetSessionId) !== undefined
        return {
          messageId: id,
          targetSessionId,
          delivery: live
            ? 'target is live; queued within seconds, enters its context at its next step boundary (a long-running step delays this).'
            : 'target is cold; delivers after its session is opened.',
        }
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
                },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.sessions.length === 0
            ? 'No live sessions.'
            : value.sessions.map(session =>
              `- ${session.name} [${session.status}] ${session.sessionId}\n`
              + `  workspace: ${session.workspace}\n`
              + `  model: ${session.provider ? `${session.provider}/${session.model}` : '(unset — adapter default)'}`
              + `${session.reasoningEffort ? ` effort: ${session.reasoningEffort}` : ''}`).join('\n'),
        }],
      },
      isConcurrencySafe: () => true,
      async execute(_args, _exec) {
        const sessions = []
        for (const agent of ctx.agents.list()) {
          let name = agent.session.id
          try {
            name = ctx.subagents.namesOf(agent).self
          } catch {
            // No runtime owner: fall back to the session id.
          }
          const selection = agent.model.current()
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
          })
        }
        return { sessions }
      },
    }))
    const offSetModel = ctx.tools.register(defineTool({
      name: 'butler_set_model',
      description: 'Switch the model route of ANOTHER live session (a project lead or worker) or this butler session. '
        + 'Restricted to the registered butler session. The switch is durable and applies from the target\'s next step; '
        + 'a running step keeps the model it started with. The route is validated against the live LLM catalog; '
        + 'discover authorized routes and effort ids with list_subagent_models first. '
        + 'Omitting reasoningEffort follows the adapter default (it does not inherit the previous effort).',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Session id of the target (from butler_models/butler_report). Must be live.',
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
        const targetSessionId = args.targetSessionId.trim()
        const provider = args.provider.trim()
        const model = args.model.trim()
        const effort = args.reasoningEffort === undefined ? undefined : args.reasoningEffort.trim()
        if (!targetSessionId || !provider || !model) {
          throw new Error('targetSessionId, provider, and model must be non-empty strings')
        }
        const target = ctx.agents.get(targetSessionId)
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
        + 'A live session is switched in place. A cold session is resumed from persistence, switched, and released '
        + 'immediately so it is not left awake or woken to perform work. '
        + 'The selection is durable and applies before the next step.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Session id of the target root session (from butler_report/butler_models).',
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
        const targetSessionId = args.targetSessionId.trim()
        if (!targetSessionId) throw new Error('`targetSessionId` must be a non-empty string')
        const teams = ctx.get('agentTeams')
        if (teams === undefined) throw new Error('the Agent Teams service is unavailable; mount @deepseek-ai/dsh-agent-team')
        const enabled = args.enabled
        const live = ctx.agents.get(targetSessionId)
        if (live !== undefined) {
          const previous = teams.isEnabled(live)
          await teams.setEnabled(live, enabled, exec.signal)
          return { sessionId: targetSessionId, enabled, previous, resumed: false }
        }
        // Cold session: load it from persistence, switch, and release the
        // handle immediately so the resumed agent is never left awake.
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
        sessionId: { type: 'string', required: true, description: 'Session id to archive (from butler_report).' },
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
      async execute(args) {
        const registry = ctx.get('workspaceRegistry')
        if (registry === undefined) {
          throw new Error('workspaceRegistry is unavailable; cannot archive sessions in this deployment')
        }
        const sessionId = args.sessionId.trim()
        if (!sessionId) throw new Error('`sessionId` must be a non-empty string')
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
        sessionId: { type: 'string', required: true, description: 'Archived session id (see butler_list_archived).' },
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
      async execute(args) {
        const registry = ctx.get('workspaceRegistry')
        if (registry === undefined) {
          throw new Error('workspaceRegistry is unavailable; cannot restore sessions in this deployment')
        }
        const sessionId = args.sessionId.trim()
        if (!sessionId) throw new Error('`sessionId` must be a non-empty string')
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
        + 'service; never fabricates a reply. Call butler_answer_question WITHOUT `answer` first to LIST the pending '
        + 'questions (their callId, question ids, and option labels), then call it again with `answer` to settle them. '
        + 'The answer must name EVERY question of that call exactly once. Answering consumes a user-authority action on '
        + 'the caller\'s behalf, so tell the user what you answered.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Session id whose pending question should be answered (from butler_report).',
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
            : (value.answered
              ? `Answered the pending question on ${value.sessionId}.`
              : `No pending question matched on ${value.sessionId}.`),
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args) {
        const sessionId = args.targetSessionId.trim()
        if (!sessionId) throw new Error('`targetSessionId` must be a non-empty string')
        const service = ctx.get('userQuestions')
        if (service === undefined) {
          throw new Error('the userQuestions service is unavailable; cannot answer question cards in this deployment')
        }
        const agent = ctx.agents.get(sessionId)
        if (agent === undefined) throw new Error(`session ${sessionId} is not live; wake it first with butler_send`)
        // Pending questions are read from TWO sources, because neither alone is
// complete:
        //
        // 1. The userQuestions projection. It is nested ({ questions: { active } })
        //    and only promotes a call to state 'continued' after that call has
        //    been answered — a call still WAITING for a human stays 'open'. Only
        //    'continued' entries are answerable.
        // 2. The live session log. While a card waits, no `tool/result` exists
        //    for the ask_user_question call, so the projection may not list it at
        //    all. An unmatched `tool/call` for ask_user_question is exactly the
        //    visible-but-unanswerable card the user sees.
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
          for (const event of agent.session.events || []) {
            const data = event.data
            if (event.type === 'tool/call' && data?.name === 'ask_user_question') {
              asked.set(String(data.callId), data.arguments)
            } else if (event.type === 'tool/result') {
              const callId = data?.message?.toolCallId
              if (callId !== undefined) answered.add(String(callId))
            } else if (event.type === 'user/message' && data?.source?.kind === 'user-question-reply') {
              answered.add(String(data.source.callId))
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
        const listed = [...byCall.values()].map(item => ({
          callId: String(item.callId),
          questions: (item.questions || []).map(q => `${String(q.id)}: ${String(q.header || q.question || '')}`).join(' | '),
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
        const target = chosen[0]
        const parts = args.answer.split(';').map(part => part.trim()).filter(Boolean)
        const items = target.raw.questions || []
        if (parts.length !== items.length) {
          throw new Error(`this question call has ${items.length} item(s); the answer must name each exactly once `
            + `(separate them with "; "). Pending: ${target.questions}`)
        }
        const answers = items.map((item, index) => ({ id: String(item.id), value: parts[index] }))
        const continued = service.answer(agent, target.callId, { answers })
        return { sessionId, mode: 'answer', answered: continued !== false }
      },
    }))
    const offCompact = ctx.tools.register(defineTool({
      name: 'butler_compact',
      description: 'Compact the conversation history of ANOTHER session through the official compaction service '
        + '(ctx.compaction.compactNow — the same entry the human /compact command uses). Restricted to the registered '
        + 'butler session. Nothing is deleted: the selected older span is replaced by ONE summary node, so the session '
        + 'keeps a durable summary of that work and the next request is smaller. '
        + 'Refused while the target is RUNNING (compaction needs an idle agent; interrupting a turn is never silent) and '
        + 'refused for the calling session itself. Returns the measured token count BEFORE and AFTER, the tokens saved, '
        + 'and how many history items were shadowed — report those numbers to the user instead of guessing.',
      parameters: {
        targetSessionId: {
          type: 'string',
          required: true,
          description: 'Session id to compact (from butler_report). Must be idle, not the calling session.',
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
        const targetSessionId = String(args.targetSessionId || '').trim()
        if (!targetSessionId) throw new Error('`targetSessionId` must be a non-empty string')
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
    return () => {
      offReport()
      offSend()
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
    }
  })

  // Monotonic authority guard: global coordination tools belong to the
  // registered butler session only. Registration itself is user-authority
  // (/butler command); the tool cannot seize an existing registration.
  // Identity follows a session fork: an edit/rewind creates a NEW session id
  // with no parentSession lineage, so a strict equality check would disable
  // the butler forever. The migration is narrow (same cwd, created after
  // registration, root session only) and is persisted immediately.
  const migratedNote = new Map()
  ctx.effect(() => ctx.tools.guard((exec) => {
    if (exec.name !== 'butler_send' && exec.name !== 'butler_report'
      && exec.name !== 'butler_models' && exec.name !== 'butler_set_model'
      && exec.name !== 'butler_set_team' && exec.name !== 'butler_new_session'
      && exec.name !== 'butler_archive_session' && exec.name !== 'butler_restore_session'
      && exec.name !== 'butler_list_archived' && exec.name !== 'butler_delete_workspace' && exec.name !== 'butler_answer_question'
      && exec.name !== 'butler_compact') return undefined
    if (!exec.agent) return 'butler tools require an owning agent session'
    const registry = domain.global.get()
    const caller = exec.agent
    const registeredAgent = registry.butlerSessionId ? ctx.agents.get(registry.butlerSessionId) : undefined
    const decision = butlerIdentityDecision({
      callerSessionId: caller.session.id,
      callerCwd: cwdOf(caller.session),
      callerCreatedAt: caller.session.header.createdAt,
      callerIsRoot: ctx.subagents.rootOf(caller) === caller,
      registeredSessionId: registry.butlerSessionId,
      registeredCwd: registeredAgent === undefined ? undefined : cwdOf(registeredAgent.session),
      registeredAt: registry.registeredAt,
    })
    if (decision.action === 'migrate') {
      // Persist the new identity so it survives a restart, and remember to
      // tell the user on this session's next butler tool result.
      void domain.global.set({
        butlerSessionId: caller.session.id,
        registeredAt: registry.registeredAt,
        migratedFrom: registry.butlerSessionId,
        migratedAt: Date.now(),
      }).catch(error => ctx.logger.warn('butler: identity migration failed to persist: %o', error))
      migratedNote.set(caller.session.id, registry.butlerSessionId)
      return undefined
    }
    if (decision.action === 'deny') return decision.reason
    return undefined
  }))

  // In-flight model requests, keyed by session id. Set on an assistant-stream
  // `start` frame (published BEFORE the first chunk) and cleared on any chunk
  // or at turn end. A request that produced a chunk is SLOW, never stuck.
  const inflight = new Map()

  // Health sentinel: observe only; the request-error waterfall decision stays
  // with its owner. Every mutation persists so restarts keep the baseline.
  ctx.effect(() => {
    const offs = []
    offs.push(ctx.on('agent/request-error', (payload, next) => {
      const entry = healthOf(payload.agent.session.id)
      entry.consecutiveErrors += 1
      entry.lastError = `${payload.failure.code}: ${payload.failure.message}`.slice(0, 300)
      entry.lastErrorAt = Date.now()
      entry.lastSeen = Date.now()
      // Attribute the failure to the route actually used for THIS request.
      const route = entry.lastRoute || formatRoute(payload.agent.options)
      persistHealth(payload.agent.session.id)
      // The host already retried (5 attempts, ~60s); reaching the threshold
      // means it is about to give up, so this one is worth the user's time.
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
        const alertedThisTurn = previous !== undefined && previous.turn === frame.turn && previous.alerted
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
      inflight.delete(payload.agent.session.id)
      health.set(payload.agent.session.id, observeTurnStopping(healthOf(payload.agent.session.id), Date.now()))
      persistHealth(payload.agent.session.id)
      // A dispatched session finished a turn: wake the butler so it can report
      // to the user proactively instead of waiting to be asked. ALL briefs this
      // turn consumed are reported in ONE alert: briefs sent while the target
      // was already running are steered into the SAME turn, so one turn end
      // completes them together. Emitting one alert per brief produced a burst
      // of near-identical notifications (the 12:39 four-alert incident), each
      // carrying the original brief text. Ids replace that text; detail lives
      // in the outbox. Different turns still alert independently.
      const targetId = payload.agent.session.id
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
    }))
    return () => {
      for (const off of offs) off()
    }
  })

  // Durable outbox delivery: two-phase (persist intent, steer, persist outcome)
  // with an attempt cap; delivered records kept 7 days. Also detects stalled
  // running sessions and prunes stale health records.
  const RETENTION_MS = 7 * 24 * 3600 * 1000
  const MAX_ATTEMPTS = 3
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
    for (const key of [...outbox.keys()]) {
      const message = outbox.get(key)
      if (!message) continue
      if (message.status === 'delivered') {
        if (message.deliveredAt && now - message.deliveredAt > RETENTION_MS) {
          await outbox.delete(key).catch(() => {})
        }
        continue
      }
      if (message.status !== 'pending') continue
      if ((message.attempts || 0) >= MAX_ATTEMPTS) {
        await outbox.update(key, current => ({ ...current, status: 'failed' })).catch(() => {})
        continue
      }
      const target = ctx.agents.get(message.targetSessionId)
      if (!target) {
        // Cold target: resuming only LOADS the session (no turn starts, no
        // model call), so the brief can be delivered without the user first
        // opening the session by hand. The handle is retained so the session
        // stays live and visible in the sidebar until the plugin unloads.
        if (message.status === 'pending') {
          try {
            const handle = await ctx.agents.resume({ resumeSessionId: message.targetSessionId })
            warmed.set(message.targetSessionId, handle)
            continue // deliver on the next pass, now that the target is live
          } catch (error) {
            ctx.logger.warn('butler: could not resume cold target %s: %o', message.targetSessionId, error)
            continue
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
        await outbox.update(key, current => ({ ...current, status: 'delivering', attempts: (current.attempts || 0) + 1 }))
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
    // window, so a long thinking phase can never be mistaken for a hang. One
    // alert per request; the flag is cleared when the request ends.
    for (const [sessionId, stuck] of inflight) {
      if (!firstTokenStuckDue(stuck, now, config.firstTokenTimeoutMs)) continue
      if (!domain.global.get().butlerSessionId) break
      stuck.alerted = true
      const agent = ctx.agents.get(sessionId)
      queueToButler(sessionId, formatStuckAlert({
        sessionId,
        route: health.get(sessionId)?.lastRoute || (agent ? formatRoute(agent.options) : ''),
        turn: stuck.turn,
        step: stuck.step,
        startedAt: stuck.startedAt,
        now,
      }) + (agent ? `\n工作区：${cwdOf(agent.session) || 'unknown'}` : ''))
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
        + 'Check for progress indicators before reacting: recent tool calls, new events, or advancing project steps. '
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

  // Butler role section lifecycle.
  ctx.effect(() => {
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      if (domain.global.get().butlerSessionId === agent.session.id) registerRole(agent)
    })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      const disposer = roleDisposers.get(agent)
      if (disposer !== undefined) {
        disposer()
        roleDisposers.delete(agent)
      }
    })
    const registry = domain.global.get()
    if (registry.butlerSessionId) {
      const agent = ctx.agents.get(registry.butlerSessionId)
      if (agent) registerRole(agent)
    }
    return () => {
      offCreated()
      offDisposed()
      for (const disposer of roleDisposers.values()) disposer()
      roleDisposers.clear()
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
          const targetSessionId = rest.slice(0, spaceAt).trim()
          const text = rest.slice(spaceAt + 1).trim()
          if (!targetSessionId || !text) {
            return { kind: 'error', text: 'Usage: /butler notice <sessionId> <text>' }
          }
          const id = randomUUID()
          await outbox.put(id, {
            id,
            targetSessionId,
            fromSessionId: agent.session.id,
            text: `[User notice] ${text}`,
            kind: 'brief',
            createdAt: Date.now(),
            status: 'pending',
            attempts: 0,
          })
          const live = ctx.agents.get(targetSessionId) !== undefined
          return {
            kind: 'success',
            text: `Notice ${id.slice(0, 8)} queued for ${targetSessionId} (${live ? 'live: delivers at its next step boundary' : 'cold: delivers after it is opened'}).`,
          }
        }
        const previous = domain.global.get()
        const previousButler = previous.butlerSessionId || ''
        const now = Date.now()
        await domain.global.set({ butlerSessionId: agent.session.id, registeredAt: now })
        registerRole(agent)
        // Tell the displaced butler why it lost the tools, so it does not sit
        // there wondering (its next butler_* call would just be denied).
        if (previousButler && previousButler !== agent.session.id) {
          const id = randomUUID()
          await outbox.put(id, {
            id,
            targetSessionId: previousButler,
            fromSessionId: agent.session.id,
            text: `[Butler handover] The user made another session the Super Butler `
              + `(${agent.session.id}) at ${new Date(now).toISOString()}. This session is no longer the butler, `
              + 'so butler_report/send/models/set_model will be denied by the guard from now on. '
              + 'Do not call them and do not re-register: only the user can change the registration with /butler. '
              + 'Continue any ordinary work you were doing.',
            kind: 'brief',
            createdAt: now,
            status: 'pending',
            attempts: 0,
          }).catch(error => ctx.logger.warn('butler: handover notice failed: %o', error))
        }
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: 'The user has registered this session as the Super Butler via /butler. '
            + 'Call butler_report and greet me with a concise global progress summary in my language. '
            + 'As the Super Butler you are my single entry point: I only talk to you. You plan projects yourself '
            + '(project_plan_write), dispatch leads directly with the subagent tool or butler_send, track and verify '
            + 'progress against evidence, correct drift, and alert me when projects stall or models fail. '
            + 'Never ask me to run plan commands or manage sessions myself.' }],
          source: { kind: 'user' },
        }))
        return {
          kind: 'success',
          text: 'This session is now the Super Butler (user-authorized registration).'
            + (previousButler && previousButler !== agent.session.id
              ? ` Previous butler ${previousButler} was notified that it no longer holds the role.`
              : ''),
        }
      },
    })
  })
}
