/**
 * Plan Keeper — persistent workspace project plans that survive context
 * compaction, with enforced write authority and CAS concurrency.
 *
 * Project plans (project_plan_write/read/update) are shared by every session
 * in the same workspace: whole-list writes are CAS-guarded and restricted by a
 * monotonic tool guard to the project lead session or the registered butler;
 * step updates are CAS per revision. The plan re-renders into the system
 * prompt before every model step. Pure rules live in logic.js and are covered
 * by the shipped node:test suite.
 *
 * Session plans (plan_write/plan_read) were removed; legacy records in the
 * `plans` table are left untouched and are never read or written.
 *
 * Named exports preserve loader injection metadata (no default export).
 * @module @local/plan-keeper
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import {
  STATUSES, MAX_STEPS, PROMPT_COMPLETED_LIMIT,
  workspaceKey, applyProjectWrite, applyProjectUpdate, ownerMatches, claimCreation,
  projectOutputProperties, projectValue,
  renderProjectFull, renderProjectForPrompt,
} from './logic.js'

export const name = 'plan-keeper'
export const inject = ['tools', 'systemPrompt', 'storageDomain', 'agents', 'workingDirectory', 'subagents']

/** Plugin configuration. */
export const Config = z.object({
  /** Deprecated no-op kept so older saved profiles still validate (session plans were removed). */
  injectPrompt: z.boolean().default(false),
  /** Re-inject the workspace's shared project plan into the system prompt before every model step. */
  injectProjectPrompt: z.boolean().default(true),
  /** Newest completed project steps kept expanded in the prompt; older ones collapse to a counted marker. */
  promptCompletedLimit: z.number().min(0).default(PROMPT_COMPLETED_LIMIT),
})

/** Legacy session-plan shape: the table is kept so old records stay readable on disk. */
const stepRecordSchema = zod.object({
  id: zod.string(),
  title: zod.string(),
  status: zod.enum(STATUSES),
  notes: zod.string().optional(),
})

const planRecordSchema = zod.object({
  goal: zod.string(),
  steps: zod.array(stepRecordSchema),
  updatedAt: zod.number(),
})

const projectStepRecordSchema = zod.object({
  id: zod.string(),
  title: zod.string(),
  status: zod.enum(STATUSES),
  owner: zod.string().optional(),
  notes: zod.string().optional(),
  tried: zod.string().optional(),
  evidence: zod.string().optional(),
})

const projectPlanRecordSchema = zod.object({
  workspace: zod.string(),
  goal: zod.string(),
  steps: zod.array(projectStepRecordSchema),
  revision: zod.number().int(),
  updatedAt: zod.number(),
  updatedBy: zod.string(),
  leadSessionId: zod.string().optional(),
})

const claimsRecordSchema = zod.object({
  claims: zod.record(zod.string(), zod.object({ by: zod.string(), at: zod.number() })),
})

/**
 * Version 4 adds the creation-claims gate; older records stay readable.
 * The single 'claims' record serializes first-wins creation on the domain
 * write chain (the KV seam has no put-if-absent primitive).
 */
const planDomain = defineDomain({
  name: 'plan_keeper',
  version: 4,
  compatibleVersions: [1, 2, 3],
  layout: 'per-record',
  tables: {
    plans: domainTable(planRecordSchema),
    project_plans: domainTable(projectPlanRecordSchema),
    creations: domainTable(claimsRecordSchema),
  },
})

const PROJECT_WRITE_DESCRIPTION = 'Create or replace the SHARED project plan for this workspace (the current working directory). '
  + 'Restricted to the project lead session (the creator) and the registered butler; other sessions are denied '
  + 'and must use project_plan_update for their steps. Compare-and-set: pass the current revision as '
  + 'expectedRevision (0 to create); a stale revision is rejected, so concurrent writes never overwrite each other. '
  + 'Every session in the workspace sees the plan re-injected before every step; it survives compaction and restarts. '
  + 'Assign owner labels matching the workers who will do each step; record decisions in notes and failed approaches in tried.'

const PROJECT_READ_DESCRIPTION = 'Read the shared project plan of this workspace, including its revision, lead session, '
  + 'and untruncated step notes and tried routes. Use it after context compaction, before any write (to get the current '
  + 'revision), or to pick up another session\'s recorded decisions. Pass stepId to read one step\'s full record.'

const PROJECT_UPDATE_DESCRIPTION = 'Compare-and-set update of ONE step in the shared project plan of this workspace. '
  + 'Pass the latest revision (from project_plan_read or the previous write/update result) as expectedRevision; '
  + 'a stale revision is rejected so concurrent workers never overwrite each other. '
  + 'Owned steps may only be updated by their owner (worker label or session id), the project lead, or the registered '
  + 'butler; unowned steps are claimable by anyone. '
  + 'Use it to mark your step in_progress, record decisions in notes, record failed approaches in tried '
  + '(so nobody retries them after compaction), or set its owner. '
  + 'Marking a step completed REQUIRES `evidence` (what was verified and the result); a bare claim is rejected. '
  + 'At least one of status, notes, owner, title, tried, evidence is required.'

/**
 * Register the plan tools, the write-authority guard, the /keep command, and
 * the per-agent prompt sections.
 * @param ctx - plugin context.
 * @param config - validated plugin configuration.
 */
export async function apply(ctx, config) {
  const domain = await ctx.storageDomain.open(planDomain)
  ctx.effect(() => () => domain.close())
  const projectPlans = domain.table('project_plans')
  const creations = domain.table('creations')
  // Bootstrap the single claims record once per activation (never per call:
  // a per-call put could reset a concurrent creator's claim).
  if (!creations.get('claims')) {
    await creations.put('claims', { claims: {} })
  }

  const cwdOf = (session) => ctx.workingDirectory.get(session)

  ctx.effect(() => {
    const offProjectWrite = ctx.tools.register(defineTool({
      name: 'project_plan_write',
      description: PROJECT_WRITE_DESCRIPTION,
      parameters: {
        expectedRevision: {
          type: 'integer',
          required: true,
          description: 'The plan\'s current revision from project_plan_read; pass 0 to create the first plan. Stale values are rejected.',
        },
        goal: {
          type: 'string',
          required: true,
          description: 'What the project achieves — one or two sentences.',
        },
        steps: {
          type: 'array',
          required: true,
          description: `The COMPLETE ordered step list (1-${MAX_STEPS} items), replacing any previous project plan.`,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true, description: 'Short stable step id, unique within the plan. Keep ids unchanged across updates.' },
              title: { type: 'string', required: true, description: 'What the step does — a short imperative line.' },
              status: { type: 'string', required: true, enum: [...STATUSES], description: 'pending (not started) | in_progress (being worked on now) | completed (done and verified).' },
              owner: { type: 'string', description: 'Worker label responsible for this step (e.g. the subagent name). Optional.' },
              notes: { type: 'string', description: 'Decisions, files touched, and intermediate results other sessions need. Optional.' },
              tried: { type: 'string', description: 'Approaches already tried and failed, or ruled out — recorded so nobody retries them after compaction. Optional.' },
              evidence: { type: 'string', description: 'REQUIRED when status is completed: what was verified and the result (command + outcome, file path, or test result).' },
            },
          },
        },
        leadSessionId: {
          type: 'string',
          description: 'Transfer lead ownership to this session id (lead/butler only). Omit to keep the current lead; the creator becomes lead on creation.',
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: projectOutputProperties },
        render: (_args, value) => [{
          type: 'text',
          text: `Project plan saved (revision ${value.revision}): ${value.steps.length} steps `
            + `(${value.counts.pending} pending, ${value.counts.inProgress} in progress, ${value.counts.completed} completed). `
            + (value.next ? `Next: ${value.next.id} — ${value.next.title}` : 'All steps completed.'),
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if (!exec.agent) throw new Error('project_plan_write requires an owning agent session')
        const cwd = cwdOf(exec.agent.session)
        const key = workspaceKey(cwd)
        const sessionId = exec.agent.session.id
        const current = projectPlans.get(key)
        if (current) {
          // Atomic CAS on the domain write chain: a stale expectedRevision
          // rejects inside the transform, before any durable write.
          const next = await projectPlans.update(key, stored => applyProjectWrite(stored, args, cwd, sessionId))
          return projectValue(next)
        }
        // First-wins creation: the claims transform runs inside the domain
        // write chain, so concurrent creators serialize on one record and the
        // loser is rejected before any plan write. TTL recovers a claim whose
        // creator crashed before putting the plan.
        await creations.update('claims', record =>
          claimCreation(record, key, sessionId, projectPlans.get(key) !== undefined, Date.now()))
        const plan = applyProjectWrite(null, args, cwd, sessionId)
        await projectPlans.put(key, plan)
        // Defense in depth: detect a clobber that slipped past the gate.
        const stored = projectPlans.get(key)
        if (!stored || stored.updatedBy !== sessionId || stored.revision !== plan.revision) {
          throw new Error('concurrent creation detected: another session created the plan first; call project_plan_read and continue with project_plan_update or a fresh expectedRevision')
        }
        return projectValue(plan)
      },
    }))
    const offProjectRead = ctx.tools.register(defineTool({
      name: 'project_plan_read',
      description: PROJECT_READ_DESCRIPTION,
      parameters: {
        stepId: {
          type: 'string',
          description: 'Return only this step\'s full record instead of the whole project plan. Use an id from the plan.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            exists: { type: 'boolean', required: true },
            plan: { type: 'object', additionalProperties: false, properties: projectOutputProperties },
            step: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string', required: true },
                status: { type: 'string', required: true, enum: [...STATUSES] },
                owner: { type: 'string' },
                notes: { type: 'string' },
                tried: { type: 'string' },
                evidence: { type: 'string' },
              },
            },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: !value.exists
            ? 'No project plan saved for this workspace yet. The project lead can create one with project_plan_write (expectedRevision 0).'
            : value.step
              ? `- [${value.step.status}] ${value.step.id}: ${value.step.title}${value.step.owner ? ` (owner: ${value.step.owner})` : ''}`
                + (value.step.notes ? `\n  notes: ${value.step.notes}` : '')
                + (value.step.tried ? `\n  tried: ${value.step.tried}` : '')
                + (value.step.evidence ? `\n  evidence: ${value.step.evidence}` : '')
              : renderProjectFull(value.plan),
        }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        if (!exec.agent) throw new Error('project_plan_read requires an owning agent session')
        const plan = projectPlans.get(workspaceKey(cwdOf(exec.agent.session)))
        if (!plan) return { exists: false }
        if (args.stepId !== undefined) {
          const id = args.stepId.trim()
          const step = plan.steps.find(candidate => candidate.id === id)
          if (!step) throw new Error(`unknown step id ${JSON.stringify(id)}; call project_plan_read without stepId to list the plan`)
          return { exists: true, step }
        }
        return { exists: true, plan: projectValue(plan) }
      },
    }))
    const offProjectUpdate = ctx.tools.register(defineTool({
      name: 'project_plan_update',
      description: PROJECT_UPDATE_DESCRIPTION,
      parameters: {
        expectedRevision: {
          type: 'integer',
          required: true,
          description: 'The plan\'s current revision. Re-read with project_plan_read if rejected as stale.',
        },
        stepId: { type: 'string', required: true, description: 'Id of the step to update.' },
        status: { type: 'string', enum: [...STATUSES], description: 'New status for the step.' },
        notes: { type: 'string', description: 'Replacement notes: decisions, files touched, results others need. Empty string clears them.' },
        owner: { type: 'string', description: 'Replacement owner label. Empty string clears it.' },
        title: { type: 'string', description: 'Replacement title for the step.' },
        tried: { type: 'string', description: 'Replacement failed-approaches record. Empty string clears it.' },
        evidence: {
          type: 'string',
          description: 'REQUIRED when setting status to completed: what was verified and the result (command + outcome, file path, or test result). A bare claim is rejected.',
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: projectOutputProperties },
        render: (_args, value) => [{
          type: 'text',
          text: `Project plan updated (revision ${value.revision}): ${value.counts.completed}/${value.steps.length} completed. `
            + (value.next ? `Next: ${value.next.id} — ${value.next.title}` : 'All steps completed.'),
        }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if (!exec.agent) throw new Error('project_plan_update requires an owning agent session')
        const key = workspaceKey(cwdOf(exec.agent.session))
        if (!projectPlans.get(key)) {
          throw new Error('no project plan saved for this workspace; the lead can create one with project_plan_write')
        }
        const next = await projectPlans.update(key, current => applyProjectUpdate(current, args, exec.agent.session.id))
        return projectValue(next)
      },
    }))
    return () => {
      offProjectWrite()
      offProjectRead()
      offProjectUpdate()
    }
  })

  // Monotonic authority guards: whole-list project writes belong to the lead
  // session recorded on the plan or the registered butler; owned steps only
  // their owner, the lead, or the butler may update. Denials cannot be turned
  // back into permission by any later listener.
  const butlerSessionIdOf = () => {
    try {
      const butlerDomain = ctx.storageDomain.get('butler')
      if (butlerDomain !== undefined) return butlerDomain.global.get().butlerSessionId
    } catch {
      // Butler domain absent or unreadable: no butler exemption.
    }
    return ''
  }
  ctx.effect(() => ctx.tools.guard((exec) => {
    if (exec.name === 'project_plan_write') {
      if (!exec.agent) return 'project_plan_write requires an owning agent session'
      const plan = projectPlans.get(workspaceKey(cwdOf(exec.agent.session)))
      if (!plan || !plan.leadSessionId) return undefined
      const sessionId = exec.agent.session.id
      if (sessionId === plan.leadSessionId) return undefined
      const butlerSessionId = butlerSessionIdOf()
      if (butlerSessionId && sessionId === butlerSessionId) return undefined
      return 'project_plan_write is restricted to the project lead session or the registered butler. '
        + 'Use project_plan_update with the current revision to update your own steps.'
    }
    if (exec.name === 'project_plan_update') {
      if (!exec.agent) return 'project_plan_update requires an owning agent session'
      const plan = projectPlans.get(workspaceKey(cwdOf(exec.agent.session)))
      if (!plan) return undefined
      const args = exec.arguments || {}
      const stepId = typeof args.stepId === 'string' ? args.stepId.trim() : ''
      const step = plan.steps.find(candidate => candidate.id === stepId)
      if (!step || !step.owner) return undefined
      const sessionId = exec.agent.session.id
      if (plan.leadSessionId && sessionId === plan.leadSessionId) return undefined
      const butlerSessionId = butlerSessionIdOf()
      if (butlerSessionId && sessionId === butlerSessionId) return undefined
      // Exact session-id ownership is unique by construction.
      if (step.owner === sessionId) return undefined
      // Name-based ownership must be unambiguous among live agents: two
      // same-named workers in different branches both suffix-match a bare
      // label, so a bare label matching several sessions is refused until the
      // lead disambiguates with a full path name or session id.
      let selfName = ''
      try {
        selfName = ctx.subagents.namesOf(exec.agent).self
      } catch {
        // No runtime owner: fall back to session-id matching only.
      }
      if (!ownerMatches(step.owner, sessionId, selfName)) {
        return `step ${step.id} is owned by ${step.owner}; only its owner, the project lead, or the registered butler may update it`
      }
      let matches = 0
      for (const agent of ctx.agents.list()) {
        let name = ''
        try {
          name = ctx.subagents.namesOf(agent).self
        } catch {
          // Unnameable live agent: session-id matching still applies.
        }
        if (ownerMatches(step.owner, agent.session.id, name)) matches++
      }
      if (matches > 1) {
        return `owner label "${step.owner}" is ambiguous: it matches ${matches} live sessions. The lead must set owner to a full path name or a session id before this step can be updated.`
      }
      return undefined
    }
    return undefined
  }))

  // Human-facing /keep command (workspace project plan only; session plans
  // were removed). Read variants only ask for a read-back; the project check
  // dispatches work.
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: '@local/plan-keeper',
      name: 'keep',
      description: 'Read the shared workspace project plan, or dispatch a project-plan check',
      input: { hint: '[read|project|project read]' },
      handler: ({ agent, rawInput }) => {
        const input = rawInput.trim()
        if (input !== '' && input !== 'project' && input !== 'read' && input !== 'project read') {
          return {
            kind: 'error',
            text: 'plan-keeper manages only the workspace project plan now (session plans were removed); use /keep read, /keep project, or /keep project read.',
          }
        }
        const readOnly = input === 'read' || input === 'project read'
        const text = readOnly
          ? 'Call project_plan_read and show me the full shared project plan for this workspace, including its revision, lead, owners, and step notes. Read only — do not execute or change anything.'
          : 'Project-plan check: call project_plan_read first. If a shared project plan exists for this workspace, '
            + 'continue from its next uncompleted step without redoing completed work or retrying recorded failed approaches. '
            + 'Otherwise the lead creates it with project_plan_write (expectedRevision 0, goal + ordered steps with owner labels), '
            + 'then proceed. Keep your step statuses, notes, and tried routes updated via project_plan_update as you work.'
        agent.steer(createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        }))
        return {
          kind: 'success',
          text: readOnly
            ? 'Read-only request sent: the agent will show the project plan without executing.'
            : 'EXECUTION instruction sent: the agent will continue/create the project plan and proceed with work.',
        }
      },
    })
  })

  if (!config.injectProjectPrompt) return

  // One project-plan prompt section per agent, owned by the agent's context so
  // disposal unwinds it; the plugin keeps each disposer too.
  ctx.effect(() => {
    const disposers = new Map()
    const registerFor = (agent) => {
      if (disposers.has(agent)) return
      const disposer = agent.ctx.effect(() => agent.ctx.systemPrompt.section({
        name: 'plan-keeper:project',
        order: 9400,
        interpolate: false,
        text: () => renderProjectForPrompt(
          projectPlans.get(workspaceKey(cwdOf(agent.session))),
          config.promptCompletedLimit,
        ),
      }))
      disposers.set(agent, disposer)
    }
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      registerFor(agent)
    })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      const disposer = disposers.get(agent)
      if (disposer !== undefined) {
        disposer()
        disposers.delete(agent)
      }
    })
    // Cover agents already live when this plugin activates (e.g. HMR install).
    for (const agent of ctx.agents.list()) registerFor(agent)
    return () => {
      offCreated()
      offDisposed()
      for (const disposer of disposers.values()) disposer()
      disposers.clear()
    }
  })
}