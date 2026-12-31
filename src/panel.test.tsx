import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { OrchestrationState } from './types'

const MOCK_STATE: OrchestrationState = {
  bots: [
    { id: 'b-lead', name: 'Lead', agent: 'claude', paused: false, specialty: 'Planner' },
    { id: 'b-fe', name: 'Frontend', agent: 'claude', paused: false, specialty: 'UI' }
  ],
  activeRun: null,
  history: [],
  presets: [],
  defaults: {
    mode: 'coordinator',
    synthesize: true,
    onTaskFailure: 'continue',
    turnTimeoutSec: 300
  },
  cliAvailable: true,
  lastError: null
}

test('renders bots and dispatches run.start with objective', async () => {
  let startedObjective = ''
  const host = mockHost({
    requests: {
      'state.get': () => MOCK_STATE,
      'bots.refresh': () => MOCK_STATE,
      'run.start': (input) => {
        const req = input as { objective: string }
        startedObjective = req.objective
        return {
          run: {
            id: 'orch-1',
            objective: req.objective,
            mode: 'coordinator',
            status: 'planning',
            coordinatorBotId: 'b-lead',
            coordinatorBotName: 'Lead',
            participantBotIds: ['b-lead', 'b-fe'],
            synthesize: true,
            onTaskFailure: 'continue',
            activeStageIndex: -1,
            stages: [],
            startedAt: Date.now()
          }
        }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /Bot Orchestrator/ }))
  assert.ok(view.find({ label: /Lead/ }))

  await view.type({ label: 'Objective' }, 'Build dashboard')
  await view.press({ text: 'Run orchestration' })

  assert.equal(startedObjective, 'Build dashboard')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
