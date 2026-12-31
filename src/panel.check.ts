import { defineCheck } from 'orca/testing'

const SAMPLE_BOTS = [
  {
    id: 'bot-lead',
    name: 'Lead',
    agent: 'claude',
    paused: false,
    specialty: 'Architecture & multi-bot task decomposition'
  },
  {
    id: 'bot-fe',
    name: 'Frontend',
    agent: 'claude',
    paused: false,
    specialty: 'UI components and interaction design'
  },
  {
    id: 'bot-rev',
    name: 'Reviewer',
    agent: 'codex',
    paused: false,
    specialty: 'Security audit and edge-case verification'
  }
]

const SAMPLE_HISTORY = [
  {
    id: 'orch-demo1',
    objective: 'Design and review the stage-DAG orchestrator',
    mode: 'coordinator',
    status: 'completed',
    coordinatorBotId: 'bot-lead',
    coordinatorBotName: 'Lead',
    participantBotIds: ['bot-lead', 'bot-fe', 'bot-rev'],
    synthesize: true,
    onTaskFailure: 'continue',
    summary: 'Parallel design & UI, then security review and final synthesis',
    activeStageIndex: 2,
    startedAt: 1_767_160_000_000,
    completedAt: 1_767_160_120_000,
    stages: [
      {
        id: 'stage-1',
        title: 'Design & UI',
        kind: 'workers',
        status: 'completed',
        tasks: [
          {
            botId: 'bot-fe',
            botName: 'Frontend',
            instruction: 'Draft the sidebar layout and collapsible stage view',
            status: 'completed',
            output: 'Proposed a tabbed sidebar panel with live stage badges.'
          }
        ]
      },
      {
        id: 'stage-2',
        title: 'Security review',
        kind: 'workers',
        status: 'completed',
        tasks: [
          {
            botId: 'bot-rev',
            botName: 'Reviewer',
            instruction: 'Audit failure and stop semantics',
            status: 'completed',
            output: 'Verified mailbox cleanup and timeout handling.'
          }
        ]
      },
      {
        id: 'stage-synthesize',
        title: 'Final synthesis',
        kind: 'synthesize',
        status: 'completed',
        tasks: [
          {
            botId: 'bot-lead',
            botName: 'Lead',
            instruction: 'Synthesize stage outputs',
            status: 'completed',
            output: 'All stages passed; ready to ship.'
          }
        ]
      }
    ]
  }
]

export default defineCheck({
  empty: {},
  'ready with bots': {
    storage: {
      'orchestrator.botsCache': SAMPLE_BOTS,
      'orchestrator.history': SAMPLE_HISTORY
    }
  }
})
