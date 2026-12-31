import { assert, test } from 'orca/testing'
import {
  buildBroadcastStages,
  buildFallbackStages,
  buildSequentialStages,
  parseOrchestrationPlan,
  withSynthesisStage
} from './plan'
import type { BotInfo } from './types'

const LEAD: BotInfo = { id: 'b-lead', name: 'Lead', agent: 'claude', paused: false, specialty: 'Lead' }
const WORKERS: BotInfo[] = [
  { id: 'b-arch', name: 'Architect', agent: 'claude', paused: false, specialty: 'Design' },
  { id: 'b-fe', name: 'Frontend', agent: 'claude', paused: false, specialty: 'UI' },
  { id: 'b-rev', name: 'Reviewer', agent: 'codex', paused: false, specialty: 'Audit' }
]

test('parses parallel + serial DAG stages and appends synthesis', () => {
  const reply = [
    'Splitting design and UI in parallel, then running review.',
    '```orca-plan',
    JSON.stringify({
      summary: 'Design & UI -> Review',
      synthesize: true,
      stages: [
        {
          title: 'Design & UI',
          tasks: [
            { bot: 'Architect', instruction: 'Define API schema' },
            { bot: '@Frontend', instruction: 'Build sidebar layout' }
          ]
        },
        {
          title: 'Audit',
          tasks: [{ bot: 'Reviewer', instruction: 'Check failure paths' }]
        }
      ]
    }),
    '```'
  ].join('\n')

  const parsed = parseOrchestrationPlan(reply, WORKERS, true)
  assert.equal(parsed.kind, 'plan')
  if (parsed.kind !== 'plan') return
  assert.equal(parsed.stages.length, 2)
  assert.deepEqual(
    parsed.stages[0].tasks.map((t) => t.botId),
    ['b-arch', 'b-fe']
  )
  assert.deepEqual(
    parsed.stages[1].tasks.map((t) => t.botId),
    ['b-rev']
  )

  const full = withSynthesisStage(parsed.stages, LEAD, parsed.synthesize)
  assert.equal(full.length, 3)
  assert.equal(full[2].kind, 'synthesize')
  assert.equal(full[2].tasks[0].botId, 'b-lead')
})

test('recognizes direct coordinator answer with empty stages', () => {
  const parsed = parseOrchestrationPlan('Done.\n```orca-plan\n{"summary":"Direct","stages":[]}\n```', WORKERS, true)
  assert.deepEqual(parsed, { kind: 'direct', summary: 'Direct' })
})

test('falls back cleanly when plan block is missing or malformed', () => {
  assert.deepEqual(parseOrchestrationPlan('No json block here', WORKERS, true), {
    kind: 'invalid',
    reason: 'missingPlanBlock'
  })
  const mentioned = buildFallbackStages('Ask @Architect and @Reviewer to check.', WORKERS)
  assert.deepEqual(
    mentioned.stages[0].tasks.map((t) => t.botId),
    ['b-arch', 'b-rev']
  )
  const seq = buildSequentialStages(WORKERS)
  assert.equal(seq.length, 3)
  const bc = buildBroadcastStages(WORKERS)
  assert.equal(bc.length, 1)
  assert.equal(bc[0].tasks.length, 3)
})
