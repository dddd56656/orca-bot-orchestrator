import type { BotInfo, OrchestrationRun, OrchestrationStage, OrchestrationTask } from './types'

const MAX_STAGES = 6
const MAX_TASKS = 24
const MAX_TITLE = 120
const MAX_INSTRUCTION = 4_000
const MAX_SUMMARY = 500
const MAX_PRIOR_CONTEXT = 18_000

export type ParsedPlan =
  | { kind: 'direct'; summary?: string }
  | { kind: 'plan'; summary?: string; synthesize: boolean; stages: OrchestrationStage[] }
  | { kind: 'invalid'; reason: 'missingPlanBlock' | 'invalidJson' | 'invalidSchema' | 'noValidWorkers' }

function clip(value: string | undefined, max: number): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function clipMultiline(value: string | undefined, max: number): string {
  const text = (value ?? '').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** Extracts the last fenced `orca-plan` block, or a fenced `json` block containing `"stages"`. */
export function extractPlanJson(replyText: string): string | null {
  const explicit = [...replyText.matchAll(/```orca-plan[ \t]*\r?\n([\s\S]*?)```/gi)]
  if (explicit.length > 0) {
    return explicit[explicit.length - 1]?.[1]?.trim() ?? null
  }
  const generic = [...replyText.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi)]
  for (let i = generic.length - 1; i >= 0; i -= 1) {
    const body = generic[i]?.[1]?.trim() ?? ''
    if (body.startsWith('{') && /"stages"\s*:/i.test(body)) {
      return body
    }
  }
  return null
}

function matchWorker(raw: Record<string, unknown>, candidates: readonly BotInfo[]): BotInfo | undefined {
  const byId = typeof raw.botId === 'string' ? raw.botId.trim() : ''
  if (byId) {
    const exact = candidates.find((c) => c.id === byId)
    if (exact) return exact
  }
  const rawName = (
    typeof raw.bot === 'string' ? raw.bot : typeof raw.name === 'string' ? raw.name : ''
  )
    .trim()
    .replace(/^@+/, '')
    .trim()
  if (!rawName) return undefined
  const lower = rawName.toLowerCase()
  return (
    candidates.find((c) => c.name.toLowerCase() === lower) ??
    candidates.find((c) => c.id === rawName)
  )
}

/** Parses and sanitizes the coordinator's Stage-DAG plan against available worker bots. */
export function parseOrchestrationPlan(
  replyText: string,
  workers: readonly BotInfo[],
  defaultSynthesize: boolean
): ParsedPlan {
  const rawJson = extractPlanJson(replyText)
  if (!rawJson) {
    return { kind: 'invalid', reason: 'missingPlanBlock' }
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(rawJson)
  } catch {
    return { kind: 'invalid', reason: 'invalidJson' }
  }
  if (!decoded || typeof decoded !== 'object' || !Array.isArray((decoded as Record<string, unknown>).stages)) {
    return { kind: 'invalid', reason: 'invalidSchema' }
  }
  const payload = decoded as Record<string, unknown>
  const summary =
    typeof payload.summary === 'string' ? clip(payload.summary, MAX_SUMMARY) || undefined : undefined
  const synthesize = typeof payload.synthesize === 'boolean' ? payload.synthesize : defaultSynthesize
  const rawStages = payload.stages as unknown[]
  if (rawStages.length === 0) {
    return { kind: 'direct', ...(summary ? { summary } : {}) }
  }

  const stages: OrchestrationStage[] = []
  let totalTasks = 0
  for (const entry of rawStages) {
    if (stages.length >= MAX_STAGES) break
    if (!entry || typeof entry !== 'object' || !Array.isArray((entry as Record<string, unknown>).tasks)) {
      continue
    }
    const rawStage = entry as Record<string, unknown>
    const seen = new Set<string>()
    const tasks: OrchestrationTask[] = []
    for (const rawTask of rawStage.tasks as unknown[]) {
      if (totalTasks >= MAX_TASKS) break
      if (!rawTask || typeof rawTask !== 'object') continue
      const taskObj = rawTask as Record<string, unknown>
      const worker = matchWorker(taskObj, workers)
      if (!worker || seen.has(worker.id)) continue
      seen.add(worker.id)
      const instruction =
        clipMultiline(
          typeof taskObj.instruction === 'string'
            ? taskObj.instruction
            : typeof taskObj.task === 'string'
              ? taskObj.task
              : '',
          MAX_INSTRUCTION
        ) || 'Respond to the objective based on your specialty and prior stage outputs.'
      tasks.push({
        botId: worker.id,
        botName: worker.name,
        instruction,
        status: 'pending'
      })
      totalTasks += 1
    }
    if (tasks.length === 0) continue
    const stageNum = stages.length + 1
    const title =
      clip(
        typeof rawStage.title === 'string'
          ? rawStage.title
          : typeof rawStage.name === 'string'
            ? rawStage.name
            : '',
        MAX_TITLE
      ) || `Stage ${stageNum}`
    const id =
      typeof rawStage.id === 'string' && rawStage.id.trim()
        ? clip(rawStage.id, 64)
        : `stage-${stageNum}`
    stages.push({ id, title, kind: 'workers', status: 'pending', tasks })
  }

  if (stages.length === 0) {
    return { kind: 'invalid', reason: 'noValidWorkers' }
  }
  return { kind: 'plan', ...(summary ? { summary } : {}), synthesize, stages }
}

export function withSynthesisStage(
  stages: readonly OrchestrationStage[],
  coordinator: BotInfo | undefined,
  synthesize: boolean
): OrchestrationStage[] {
  if (!synthesize || !coordinator || stages.length === 0) {
    return [...stages]
  }
  return [
    ...stages,
    {
      id: 'stage-synthesize',
      title: 'Final synthesis',
      kind: 'synthesize',
      status: 'pending',
      tasks: [
        {
          botId: coordinator.id,
          botName: coordinator.name,
          instruction:
            'Synthesize all completed stage outputs into one clear, actionable final response.',
          status: 'pending'
        }
      ]
    }
  ]
}

export function buildSequentialStages(participants: readonly BotInfo[]): OrchestrationStage[] {
  return participants.slice(0, MAX_STAGES).map((bot, idx) => ({
    id: `stage-${idx + 1}`,
    title: bot.name,
    kind: 'workers',
    status: 'pending',
    tasks: [
      {
        botId: bot.id,
        botName: bot.name,
        instruction:
          idx === 0
            ? 'Provide the initial response from your specialty.'
            : 'Build on previous stages from your specialty without repeating settled points.',
        status: 'pending'
      }
    ]
  }))
}

export function buildBroadcastStages(participants: readonly BotInfo[]): OrchestrationStage[] {
  return [
    {
      id: 'stage-1',
      title: 'Parallel broadcast',
      kind: 'workers',
      status: 'pending',
      tasks: participants.slice(0, MAX_TASKS).map((bot) => ({
        botId: bot.id,
        botName: bot.name,
        instruction: 'Respond to the objective independently from your specialty.',
        status: 'pending'
      }))
    }
  ]
}

export function buildFallbackStages(
  replyText: string,
  workers: readonly BotInfo[]
): { stages: OrchestrationStage[]; summary: string } {
  const lower = replyText.toLowerCase()
  const mentioned = workers.filter((bot) => lower.includes(`@${bot.name.toLowerCase()}`))
  if (mentioned.length > 0) {
    return {
      summary: 'Fallback: dispatched bots mentioned by coordinator.',
      stages: [
        {
          id: 'stage-1',
          title: mentioned.map((bot) => bot.name).join(', '),
          kind: 'workers',
          status: 'pending',
          tasks: mentioned.map((bot) => ({
            botId: bot.id,
            botName: bot.name,
            instruction: 'Respond to the objective and coordinator note from your specialty.',
            status: 'pending'
          }))
        }
      ]
    }
  }
  return {
    summary: 'Fallback: sequential relay across worker bots.',
    stages: buildSequentialStages(workers)
  }
}

export function buildCoordinatorPlanPrompt(params: {
  objective: string
  coordinatorName: string
  workers: readonly BotInfo[]
  defaultSynthesize: boolean
}): string {
  const roster = params.workers
    .map((bot) =>
      bot.specialty
        ? `- ${bot.name} (${bot.agent}): ${bot.specialty}`
        : `- ${bot.name} (${bot.agent})`
    )
    .join('\n')
  return [
    `You (${params.coordinatorName}) are the Coordinator for a multi-bot Stage-DAG orchestration run.`,
    '',
    'Objective:',
    params.objective,
    '',
    'Available specialist bots:',
    roster || '(none)',
    '',
    'Design an execution plan using stages:',
    '- Tasks inside the SAME stage run in PARALLEL.',
    '- Later stages run SERIALLY after every task in the previous stage completes and receive their outputs.',
    '- Only assign bots listed above (exact names). At most 6 stages and 24 tasks.',
    '- If you can fully answer without delegating, answer directly and output `"stages": []`.',
    '',
    'Reply with a brief explanation followed by ONE fenced JSON block:',
    '```orca-plan',
    '{',
    '  "summary": "Brief one-line execution plan",',
    `  "synthesize": ${params.defaultSynthesize ? 'true' : 'false'},`,
    '  "stages": [',
    '    {',
    '      "title": "Stage 1 title",',
    '      "tasks": [',
    '        { "bot": "ExactBotName", "instruction": "Specific task for this bot" }',
    '      ]',
    '    }',
    '  ]',
    '}',
    '```'
  ].join('\n')
}

export function formatPriorStagesContext(run: OrchestrationRun, upToStageIndex: number): string {
  const sections: string[] = []
  if (run.planOutput) {
    sections.push(`### Coordinator (${run.coordinatorBotName ?? 'Coordinator'}) Plan\n${run.planOutput}`)
  }
  for (let i = 0; i < upToStageIndex; i += 1) {
    const stage = run.stages[i]
    if (!stage) continue
    for (const task of stage.tasks) {
      if (task.output) {
        sections.push(`### Stage ${i + 1} (${stage.title}) — ${task.botName}\n${task.output}`)
      } else if (task.error) {
        sections.push(`### Stage ${i + 1} (${stage.title}) — ${task.botName} [${task.status}]\nError: ${task.error}`)
      }
    }
  }
  const combined = sections.join('\n\n')
  if (combined.length <= MAX_PRIOR_CONTEXT) {
    return combined
  }
  return `…(earlier context truncated)\n\n${combined.slice(combined.length - MAX_PRIOR_CONTEXT)}`
}

export function buildWorkerPrompt(params: {
  run: OrchestrationRun
  stageIndex: number
  stage: OrchestrationStage
  task: OrchestrationTask
}): string {
  const { run, stageIndex, stage, task } = params
  const parallelPeers = stage.tasks
    .filter((candidate) => candidate.botId !== task.botId)
    .map((candidate) => candidate.botName)
  const prior = formatPriorStagesContext(run, stageIndex)
  const lines = [
    `Multi-bot orchestration — Stage ${stageIndex + 1}/${run.stages.length}: ${stage.title}`,
    parallelPeers.length > 0
      ? `Running in parallel with: ${parallelPeers.join(', ')}. Focus strictly on your assigned scope.`
      : 'Running sequentially in this stage.',
    '',
    'Original objective:',
    run.objective,
    '',
    `Your assigned task (${task.botName}):`,
    task.instruction
  ]
  if (prior) {
    lines.push('', 'Outputs from earlier stages:', prior)
  }
  lines.push(
    '',
    'Answer this request directly and concisely via your reply so the orchestrator can pass it to subsequent stages.'
  )
  return lines.join('\n')
}

export function buildSynthesisPrompt(run: OrchestrationRun): string {
  const prior = formatPriorStagesContext(run, run.stages.length - 1)
  return [
    `Final Synthesis — Coordinator (${run.coordinatorBotName ?? 'Coordinator'})`,
    '',
    'Original objective:',
    run.objective,
    '',
    'Completed stage outputs:',
    prior || '(no stage outputs captured)',
    '',
    'Synthesize the outputs above into one cohesive, clear, actionable final answer. Note any failed or skipped tasks if relevant.'
  ].join('\n')
}
