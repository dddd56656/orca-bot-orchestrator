import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import type { BotInfo, OrchestrationState } from './types'

const BOTS: BotInfo[] = [
  { id: 'b-lead', name: 'Lead', agent: 'claude', paused: false, specialty: 'Coordinator' },
  { id: 'b-arch', name: 'Architect', agent: 'claude', paused: false, specialty: 'Architecture' },
  { id: 'b-fe', name: 'Frontend', agent: 'claude', paused: false, specialty: 'UI' },
  { id: 'b-rev', name: 'Reviewer', agent: 'codex', paused: false, specialty: 'Security' }
]

async function waitForRunEnd(
  worker: Awaited<ReturnType<typeof mountWorker>>,
  timeoutMs = 3_000
): Promise<OrchestrationState> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = (await worker.request('state.get')) as OrchestrationState
    if (state.activeRun && state.activeRun.status !== 'planning' && state.activeRun.status !== 'running') {
      return state
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('Timed out waiting for orchestration run to settle.')
}

test('runs Coordinator Stage-DAG (plan -> parallel stage -> serial stage -> synthesis) and persists history', async () => {
  const order: string[] = []
  let disposed = false

  main.setWorkerTransportForTesting(async () => ({
    listBots: async () => BOTS,
    askBot: async ({ bot, subject }) => {
      order.push(`${bot.name}:${subject.split(':')[0]}`)
      if (subject.startsWith('Orchestration Plan')) {
        return [
          'Running Architect and Frontend in parallel, then Reviewer.',
          '```orca-plan',
          JSON.stringify({
            summary: 'Parallel Design/UI -> Review',
            synthesize: true,
            stages: [
              {
                title: 'Design & UI',
                tasks: [
                  { bot: 'Architect', instruction: 'Draft schema' },
                  { bot: 'Frontend', instruction: 'Draft panel' }
                ]
              },
              {
                title: 'Review',
                tasks: [{ bot: 'Reviewer', instruction: 'Audit plan' }]
              }
            ]
          }),
          '```'
        ].join('\n')
      }
      if (subject.includes('Final synthesis')) {
        return 'Final synthesized summary from Lead.'
      }
      return `Output from ${bot.name}`
    },
    dispose: async () => {
      disposed = true
    }
  }))

  const host = mockHost({
    capabilities: [
      'storage:own',
      'settings:own',
      'notifications:show',
      'workspace:read',
      'terminal:send'
    ]
  })
  const worker = await mountWorker(main, { host })
  try {
    const initial = (await worker.request('state.get')) as OrchestrationState
    assert.equal(initial.bots.length, 4)

    await worker.request('run.start', {
      objective: 'Ship multi-bot orchestrator',
      mode: 'coordinator',
      coordinatorBotId: 'b-lead',
      participantBotIds: BOTS.map((b) => b.id),
      synthesize: true,
      onTaskFailure: 'continue'
    })

    const finalState = await waitForRunEnd(worker)
    assert.equal(finalState.activeRun?.status, 'completed')
    assert.equal(finalState.activeRun?.stages.length, 3)
    assert.equal(finalState.activeRun?.stages[0].tasks.length, 2)
    assert.equal(finalState.activeRun?.stages[2].tasks[0].output, 'Final synthesized summary from Lead.')
    assert.equal(finalState.history.length, 1)
    assert.equal(disposed, true)
    assert.equal(order[0], 'Lead:Orchestration Plan')
    assert.equal(order[order.length - 1], 'Lead:Stage 3/3')
    assert.deepEqual(worker.refusals, [])
  } finally {
    main.setWorkerTransportForTesting(null)
    await worker.deactivate()
  }
})

test('saves and deletes team presets cleanly', async () => {
  main.setWorkerTransportForTesting(async () => ({
    listBots: async () => BOTS,
    askBot: async () => 'ok'
  }))
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'notifications:show', 'workspace:read', 'terminal:send']
  })
  const worker = await mountWorker(main, { host })
  try {
    const saved = (await worker.request('preset.save', {
      name: 'Core Trio',
      mode: 'coordinator',
      coordinatorBotId: 'b-lead',
      participantBotIds: ['b-lead', 'b-arch', 'b-rev'],
      synthesize: true,
      onTaskFailure: 'stop'
    })) as { presets: { id: string; name: string }[] }
    assert.equal(saved.presets.length, 1)
    assert.equal(saved.presets[0].name, 'Core Trio')

    const afterDelete = (await worker.request('preset.delete', {
      id: saved.presets[0].id
    })) as { presets: unknown[] }
    assert.equal(afterDelete.presets.length, 0)
    assert.deepEqual(worker.refusals, [])
  } finally {
    main.setWorkerTransportForTesting(null)
    await worker.deactivate()
  }
})
