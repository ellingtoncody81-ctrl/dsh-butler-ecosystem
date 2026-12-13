/**
 * Plan Keeper pure logic: validation, CAS transforms, and rendering.
 * No Harness imports — only node:crypto and node:path — so the shipped
 * test suite can exercise every rule with plain Node.
 * @module @local/plan-keeper/logic
 */

import { createHash } from 'node:crypto'
import path from 'node:path'

export const STATUSES = ['pending', 'in_progress', 'completed']
export const MAX_STEPS = 200
export const MAX_GOAL = 2000
export const MAX_ID = 64
export const MAX_TITLE = 500
export const MAX_NOTES = 4000
export const MAX_OWNER = 64
export const MAX_TRIED = 4000
export const MAX_EVIDENCE = 2000
export const MIN_EVIDENCE = 12
export const PROMPT_NOTE_LIMIT = 200
export const PROMPT_CHAR_BUDGET = 8000
export const READ_CHAR_BUDGET = 24000
export const PROMPT_COMPLETED_LIMIT = 8
export const CREATION_CLAIM_TTL_MS = 60000

/** Truncate text for bounded renderings, marking the omission explicitly. */
export function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/** Count steps per status. */
export function countSteps(steps) {
  const counts = { pending: 0, inProgress: 0, completed: 0 }
  for (const step of steps) {
    if (step.status === 'pending') counts.pending++
    else if (step.status === 'in_progress') counts.inProgress++
    else counts.completed++
  }
  return counts
}

/** First step that is not completed, or undefined when all are done. */
export function nextStep(steps) {
  return steps.find(step => step.status !== 'completed')
}

/** Stable path-safe key for one workspace (Windows paths are case-insensitive). */
export function workspaceKey(cwd) {
  const normalized = path.resolve(cwd)
  const canonical = process.platform === 'win32' ? normalized.toLowerCase() : normalized
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32)
}

/** Validate and canonicalize a model-submitted whole session plan. */
export function toPlan(args) {
  const goal = args.goal.trim()
  if (goal.length === 0) throw new Error('invalid plan: `goal` must be a non-empty string')
  if (goal.length > MAX_GOAL) throw new Error(`invalid plan: \`goal\` exceeds ${MAX_GOAL} characters`)
  if (args.steps.length === 0) throw new Error('invalid plan: at least one step is required')
  if (args.steps.length > MAX_STEPS) throw new Error(`invalid plan: at most ${MAX_STEPS} steps (got ${args.steps.length})`)
  const seen = new Set()
  const steps = args.steps.map((raw) => {
    const id = raw.id.trim()
    if (id.length === 0) throw new Error('invalid step: `id` must be a non-empty string')
    if (id.length > MAX_ID) throw new Error(`invalid step: \`id\` exceeds ${MAX_ID} characters`)
    if (seen.has(id)) throw new Error(`invalid plan: duplicate step id ${JSON.stringify(id)}`)
    seen.add(id)
    const title = raw.title.trim()
    if (title.length === 0) throw new Error(`invalid step ${JSON.stringify(id)}: \`title\` must be a non-empty string`)
    if (title.length > MAX_TITLE) throw new Error(`invalid step ${JSON.stringify(id)}: \`title\` exceeds ${MAX_TITLE} characters`)
    const notes = raw.notes === undefined ? undefined : raw.notes.trim()
    if (notes !== undefined && notes.length > MAX_NOTES) {
      throw new Error(`invalid step ${JSON.stringify(id)}: \`notes\` exceeds ${MAX_NOTES} characters`)
    }
    return { id, title, status: raw.status, ...(notes ? { notes } : {}) }
  })
  return { goal, steps, updatedAt: Date.now() }
}

/** Validate one optional bounded string field; returns the trimmed value or undefined. */
function optionalField(raw, name, stepId, limit) {
  if (raw === undefined) return undefined
  const value = raw.trim()
  if (value.length > limit) {
    throw new Error(`invalid step ${JSON.stringify(stepId)}: \`${name}\` exceeds ${limit} characters`)
  }
  return value || undefined
}

/**
 * Pure CAS whole-plan write. `current` is the stored record or null/undefined.
 * expectedRevision must equal the current revision (0 to create). The creator
 * becomes lead unless a lead transfer is supplied; an existing lead is kept.
 */
export function applyProjectWrite(current, args, workspace, sessionId) {
  const expected = args.expectedRevision
  if (!Number.isInteger(expected) || expected < 0) {
    throw new Error('invalid write: `expectedRevision` must be a non-negative integer (0 to create)')
  }
  if (!current && expected !== 0) {
    throw new Error(`no project plan exists for this workspace; pass expectedRevision 0 to create (got ${expected})`)
  }
  if (current && current.revision !== expected) {
    throw new Error(`stale revision: expected ${expected}, current ${current.revision}; call project_plan_read and retry with the fresh revision`)
  }
  const base = toPlan(args)
  const steps = base.steps.map((step, index) => {
    const raw = args.steps[index]
    const owner = optionalField(raw.owner, 'owner', step.id, MAX_OWNER)
    const tried = optionalField(raw.tried, 'tried', step.id, MAX_TRIED)
    const evidence = optionalField(raw.evidence, 'evidence', step.id, MAX_EVIDENCE)
    if (step.status === 'completed') {
      const problem = evidenceProblem('completed', evidence, undefined)
      if (problem !== undefined) throw new Error(`step ${JSON.stringify(step.id)}: ${problem}`)
    }
    return {
      ...step,
      ...(owner ? { owner } : {}),
      ...(tried ? { tried } : {}),
      ...(evidence ? { evidence } : {}),
    }
  })
  const transfer = args.leadSessionId === undefined ? undefined : args.leadSessionId.trim()
  if (transfer !== undefined && transfer.length > MAX_ID) {
    throw new Error(`invalid write: \`leadSessionId\` exceeds ${MAX_ID} characters`)
  }
  return {
    workspace,
    goal: base.goal,
    steps,
    revision: (current ? current.revision : 0) + 1,
    updatedAt: Date.now(),
    updatedBy: sessionId,
    leadSessionId: transfer || (current && current.leadSessionId) || sessionId,
  }
}

/**
 * Pure CAS single-step update. Rejects stale revisions and unknown steps;
 * empty strings clear notes/owner/tried; at least one change is required.
 */
export function applyProjectUpdate(current, args, sessionId) {
  if (!current) {
    throw new Error('no project plan saved for this workspace; the lead can create one with project_plan_write')
  }
  if (current.revision !== args.expectedRevision) {
    throw new Error(`stale revision: expected ${args.expectedRevision}, current ${current.revision}; call project_plan_read and retry with the fresh revision`)
  }
  if (args.status === undefined && args.notes === undefined && args.owner === undefined
    && args.title === undefined && args.tried === undefined && args.evidence === undefined) {
    throw new Error('project_plan_update needs at least one of status, notes, owner, title, tried, evidence')
  }
  const stepId = args.stepId.trim()
  const index = current.steps.findIndex(candidate => candidate.id === stepId)
  if (index < 0) throw new Error(`unknown step id ${JSON.stringify(stepId)}; call project_plan_read to list the plan`)
  const step = { ...current.steps[index] }
  const problem = evidenceProblem(args.status, args.evidence, step.status)
  if (problem !== undefined) throw new Error(`step ${stepId}: ${problem}`)
  if (args.status !== undefined) step.status = args.status
  if (args.notes !== undefined) {
    const notes = args.notes.trim()
    if (notes.length > MAX_NOTES) throw new Error(`invalid update: \`notes\` exceeds ${MAX_NOTES} characters`)
    if (notes) step.notes = notes
    else delete step.notes
  }
  if (args.owner !== undefined) {
    const owner = args.owner.trim()
    if (owner.length > MAX_OWNER) throw new Error(`invalid update: \`owner\` exceeds ${MAX_OWNER} characters`)
    if (owner) step.owner = owner
    else delete step.owner
  }
  if (args.tried !== undefined) {
    const tried = args.tried.trim()
    if (tried.length > MAX_TRIED) throw new Error(`invalid update: \`tried\` exceeds ${MAX_TRIED} characters`)
    if (tried) step.tried = tried
    else delete step.tried
  }
  if (args.evidence !== undefined) {
    const evidence = args.evidence.trim()
    if (evidence.length > MAX_EVIDENCE) throw new Error(`invalid update: \`evidence\` exceeds ${MAX_EVIDENCE} characters`)
    if (evidence) step.evidence = evidence
    else delete step.evidence
  }
  if (args.title !== undefined) {
    const title = args.title.trim()
    if (!title) throw new Error('invalid update: `title` must be a non-empty string')
    if (title.length > MAX_TITLE) throw new Error(`invalid update: \`title\` exceeds ${MAX_TITLE} characters`)
    step.title = title
  }
  const steps = current.steps.slice()
  steps[index] = step
  return { ...current, steps, revision: current.revision + 1, updatedAt: Date.now(), updatedBy: sessionId }
}

/** Wire shape shared by both session tools' canonical plan output. */
export const planOutputProperties = {
  goal: { type: 'string', required: true },
  steps: {
    type: 'array',
    required: true,
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', required: true },
        title: { type: 'string', required: true },
        status: { type: 'string', required: true, enum: [...STATUSES] },
        notes: { type: 'string' },
      },
    },
  },
  counts: {
    type: 'object',
    additionalProperties: false,
    required: true,
    properties: {
      pending: { type: 'integer', required: true },
      inProgress: { type: 'integer', required: true },
      completed: { type: 'integer', required: true },
    },
  },
  next: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true },
      title: { type: 'string', required: true },
      status: { type: 'string', required: true, enum: [...STATUSES] },
    },
  },
}

/** Wire shape of the canonical project plan value. */
export const projectOutputProperties = {
  workspace: { type: 'string', required: true },
  goal: { type: 'string', required: true },
  revision: { type: 'integer', required: true },
  leadSessionId: { type: 'string' },
  steps: {
    type: 'array',
    required: true,
    items: {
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
  counts: planOutputProperties.counts,
  next: planOutputProperties.next,
}

/** Canonical session plan value. */
export function planValue(plan) {
  const next = nextStep(plan.steps)
  return {
    goal: plan.goal,
    steps: plan.steps,
    counts: countSteps(plan.steps),
    ...(next ? { next: { id: next.id, title: next.title, status: next.status } } : {}),
  }
}

/** Canonical project plan value. */
export function projectValue(plan) {
  const next = nextStep(plan.steps)
  return {
    workspace: plan.workspace,
    goal: plan.goal,
    revision: plan.revision,
    ...(plan.leadSessionId ? { leadSessionId: plan.leadSessionId } : {}),
    steps: plan.steps,
    counts: countSteps(plan.steps),
    ...(next ? { next: { id: next.id, title: next.title, status: next.status } } : {}),
  }
}

/** Whole session plan rendering with full notes, within the read budget. */
export function renderFullPlan(plan) {
  const lines = [`Goal: ${plan.goal}`, 'Steps:']
  let used = lines[0].length + lines[1].length + 2
  let omitted = 0
  for (const step of plan.steps) {
    const head = `- [${step.status}] ${step.id}: ${step.title}`
    if (used + head.length + 1 > READ_CHAR_BUDGET) {
      omitted++
      continue
    }
    lines.push(head)
    used += head.length + 1
    if (step.notes) {
      const full = `  notes: ${step.notes}`
      if (used + full.length + 1 <= READ_CHAR_BUDGET) {
        lines.push(full)
        used += full.length + 1
      } else {
        const marker = `  notes: [truncated — call plan_read with stepId ${JSON.stringify(step.id)} for the full note]`
        lines.push(marker)
        used += marker.length + 1
      }
    }
  }
  if (omitted > 0) {
    lines.push(`…${omitted} more steps omitted for length; call plan_read with stepId for their details.`)
  }
  const counts = countSteps(plan.steps)
  const next = nextStep(plan.steps)
  lines.push(`Progress: ${counts.completed}/${plan.steps.length} completed.`)
  lines.push(next ? `Next: ${next.id} — ${next.title}` : 'All steps completed.')
  return lines.join('\n')
}

/** Whole project plan rendering with full notes and tried routes, within the read budget. */
export function renderProjectFull(plan) {
  const lines = [
    `Workspace: ${plan.workspace}`,
    `Goal: ${plan.goal}`,
    `Revision: ${plan.revision}`,
    ...(plan.leadSessionId ? [`Lead session: ${plan.leadSessionId}`] : []),
    'Steps:',
  ]
  let used = lines.reduce((sum, line) => sum + line.length + 1, 0)
  let omitted = 0
  for (const step of plan.steps) {
    const head = `- [${step.status}] ${step.id}: ${step.title}${step.owner ? ` (owner: ${step.owner})` : ''}`
    if (used + head.length + 1 > READ_CHAR_BUDGET) {
      omitted++
      continue
    }
    lines.push(head)
    used += head.length + 1
    for (const [label, value] of [['notes', step.notes], ['tried', step.tried], ['evidence', step.evidence]]) {
      if (!value) continue
      const full = `  ${label}: ${value}`
      if (used + full.length + 1 <= READ_CHAR_BUDGET) {
        lines.push(full)
        used += full.length + 1
      } else {
        const marker = `  ${label}: [truncated — call project_plan_read with stepId ${JSON.stringify(step.id)} for the full text]`
        lines.push(marker)
        used += marker.length + 1
      }
    }
  }
  if (omitted > 0) {
    lines.push(`…${omitted} more steps omitted for length; call project_plan_read with stepId for their details.`)
  }
  const counts = countSteps(plan.steps)
  const next = nextStep(plan.steps)
  lines.push(`Progress: ${counts.completed}/${plan.steps.length} completed.`)
  lines.push(next ? `Next: ${next.id} — ${next.title}` : 'All steps completed.')
  return lines.join('\n')
}

/** Compact session-plan prompt rendering; tombstone when fully completed.
 * Critical lines (progress, next step, guidance) come BEFORE the step list so
 * tail truncation drops step details, never the anti-repetition anchors. */
export function renderPlanForPrompt(plan) {
  if (!plan) return ''
  const counts = countSteps(plan.steps)
  const next = nextStep(plan.steps)
  if (!next) {
    return [
      '## Saved plan (persistent; survives context compaction)',
      `Previous plan completed (${counts.completed}/${plan.steps.length} steps): ${truncate(plan.goal, 200)}`,
      'For new work, save a new plan with plan_write. The completed plan remains readable via plan_read.',
    ].join('\n')
  }
  const lines = [
    '## Saved plan (persistent; survives context compaction)',
    `Goal: ${truncate(plan.goal, 500)}`,
    `Progress: ${counts.completed}/${plan.steps.length} completed.`,
    `Next step: ${next.id} — ${truncate(next.title, 160)}`,
    'This plan is the authoritative record of work already done. Do not redo completed steps, '
    + 'even if the conversation history was compacted and you no longer recall doing them. '
    + 'Continue from the next step. While plan mode is active, follow its guidance; this plan '
    + 'records implementation progress only. Call plan_read for full step notes, and plan_write to '
    + 'record status changes and decisions as you progress.',
    'Steps:',
  ]
  let notesShown = false
  for (const step of plan.steps) {
    let line = `- [${step.status}] ${step.id}: ${truncate(step.title, 160)}`
    if (!notesShown && step.status === 'in_progress' && step.notes) {
      line += ` (notes: ${truncate(step.notes, PROMPT_NOTE_LIMIT)})`
      notesShown = true
    }
    lines.push(line)
  }
  return capPrompt(lines)
}

/**
 * Compact workspace-wide project prompt rendering. Critical lines (progress,
 * next step, tried routes, coordination rules) come BEFORE the step list so
 * tail truncation drops step details, never the anti-repetition anchors.
 * Completed steps older than the newest `completedLimit` collapse to a marker.
 */
export function renderProjectForPrompt(plan, completedLimit = PROMPT_COMPLETED_LIMIT) {
  if (!plan) return ''
  const counts = countSteps(plan.steps)
  const next = nextStep(plan.steps)
  if (!next) {
    return [
      '## Shared project plan (workspace-wide; survives compaction)',
      `Previous project plan completed (${counts.completed}/${plan.steps.length} steps): ${truncate(plan.goal, 200)}`,
      'For new work, the lead saves a new plan with project_plan_write. The completed plan remains readable via project_plan_read.',
    ].join('\n')
  }
  const lines = [
    '## Shared project plan (workspace-wide; survives compaction)',
    `Goal: ${truncate(plan.goal, 400)}`,
    `Progress: ${counts.completed}/${plan.steps.length} completed. Revision: ${plan.revision}.`,
    `Next step: ${next.id} — ${truncate(next.title, 140)}`,
  ]
  if (next.tried) {
    lines.push(`Tried and failed on ${next.id} (do not retry blindly): ${truncate(next.tried, PROMPT_NOTE_LIMIT)}`)
  }
  lines.push(
    'This is the shared record of work already done, reported by the sessions that did it. After compaction, '
    + 'trust it over recalled history and do not redo completed steps or retry recorded failed approaches. '
    + 'Update your own steps with project_plan_update (pass the latest revision as expectedRevision); whole-list '
    + 'writes via project_plan_write are restricted to the project lead and the butler, and owned steps only '
    + 'their owner, the lead, or the butler may change. Record decisions in notes and failed approaches in tried.',
  )
  lines.push('Steps:')
  const completedIndices = plan.steps
    .map((step, index) => (step.status === 'completed' ? index : -1))
    .filter(index => index >= 0)
  const keep = new Set(completedIndices.slice(-completedLimit))
  let folded = 0
  let foldMarkerIndex = -1
  let notesShown = false
  for (const [index, step] of plan.steps.entries()) {
    if (step.status === 'completed' && !keep.has(index)) {
      folded++
      if (foldMarkerIndex < 0) {
        foldMarkerIndex = lines.length
        lines.push('- [completed] …completed steps collapsed (project_plan_read for details)')
      }
      continue
    }
    let line = `- [${step.status}] ${step.id}: ${truncate(step.title, 140)}${step.owner ? ` (owner: ${step.owner})` : ''}`
    if (!notesShown && step.status === 'in_progress' && step.notes) {
      line += ` (notes: ${truncate(step.notes, PROMPT_NOTE_LIMIT)})`
      notesShown = true
    }
    lines.push(line)
  }
  if (folded > 0) {
    lines[foldMarkerIndex] = `- [completed] …${folded} earlier completed steps collapsed (project_plan_read for details)`
  }
  return capPrompt(lines)
}

/**
 * Evidence gate: marking a step `completed` requires a concrete verification
 * record — a command and its outcome, a file path, or a test result. A bare
 * "done" is not evidence. Returns a corrective message, or undefined when the
 * evidence is acceptable (or no transition to completed is happening).
 * @param status - the requested status, if any.
 * @param evidence - the trimmed evidence text, if any.
 * @param previousStatus - the step's current status before this update.
 */
export function evidenceProblem(status, evidence, previousStatus) {
  const wantsCompleted = status === 'completed'
  if (!wantsCompleted) return undefined
  if (previousStatus === 'completed' && !evidence) return undefined
  const text = (evidence || '').trim()
  if (text.length === 0) {
    return 'marking a step completed requires `evidence`: a command and its outcome, a file path, or a test result '
      + '(e.g. "npm test -> 46 passed" or "src/index.js updated; verified by manual run"). A bare claim is not accepted.'
  }
  if (text.length < MIN_EVIDENCE) {
    return `evidence is too short to verify (minimum ${MIN_EVIDENCE} characters); state what was checked and what the result was`
  }
  if (text.length > MAX_EVIDENCE) {
    return `evidence exceeds ${MAX_EVIDENCE} characters; summarize the verification, do not paste whole logs`
  }
  return undefined
}

/**
 * Whether a caller may update a step carrying `owner`. Identity comes from
 * the subagent runtime (namesOf): the root is 'lead', descendants are
 * slash-separated paths; a session id also matches. Unowned steps are
 * claimable by anyone. Lead/butler exemption and same-name ambiguity are
 * enforced by the caller (the guard).
 */
export function ownerMatches(owner, sessionId, selfName) {
  if (!owner) return true
  if (owner === sessionId) return true
  if (selfName && (owner === selfName || selfName.endsWith(`/${owner}`))) return true
  return false
}

/**
 * Atomic first-wins creation gate, run inside the claims record's write-chain
 * transform. A claim with an existing plan rejects creation outright; a fresh
 * claim without a plan blocks concurrent creators until the TTL expires
 * (crash recovery). Returns the next claims record.
 */
export function claimCreation(claimsRecord, wsKey, sessionId, planExists, now) {
  const claims = claimsRecord && claimsRecord.claims ? claimsRecord.claims : {}
  const existing = claims[wsKey]
  if (existing && planExists) {
    throw new Error('a project plan already exists for this workspace; call project_plan_read and use its revision with project_plan_write or project_plan_update')
  }
  if (existing && !planExists && now - existing.at < CREATION_CLAIM_TTL_MS) {
    throw new Error(`another session is creating the plan for this workspace (claimed ${Math.max(0, Math.round((now - existing.at) / 1000))}s ago); retry shortly`)
  }
  return { claims: { ...claims, [wsKey]: { by: sessionId, at: now } } }
}

/** Join prompt lines within the char budget, cutting at a line boundary. */
function capPrompt(lines) {
  let text = lines.join('\n')
  if (text.length > PROMPT_CHAR_BUDGET) {
    const cut = text.lastIndexOf('\n', PROMPT_CHAR_BUDGET)
    text = `${text.slice(0, cut > 0 ? cut : PROMPT_CHAR_BUDGET)}\n…[plan truncated for length — call the read tool for the full plan]`
  }
  return text
}