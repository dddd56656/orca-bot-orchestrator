export type OrchestrationMode = 'coordinator' | 'sequential' | 'broadcast'
export type FailurePolicy = 'continue' | 'stop'
export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stopped' | 'skipped'
export type StageStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stopped'
export type RunStatus = 'planning' | 'running' | 'completed' | 'failed' | 'stopped'

export type BotInfo = {
  id: string
  name: string
  agent: string
  paused: boolean
  specialty: string | null
  serverName?: string
  serverOn?: string
}

export type OrchestrationTask = {
  botId: string
  botName: string
  instruction: string
  status: TaskStatus
  output?: string
  error?: string
  startedAt?: number
  completedAt?: number
}

export type OrchestrationStage = {
  id: string
  title: string
  kind: 'workers' | 'synthesize'
  status: StageStatus
  tasks: OrchestrationTask[]
}

export type OrchestrationRun = {
  id: string
  objective: string
  mode: OrchestrationMode
  status: RunStatus
  coordinatorBotId?: string
  coordinatorBotName?: string
  participantBotIds: string[]
  synthesize: boolean
  onTaskFailure: FailurePolicy
  summary?: string
  planOutput?: string
  fallbackUsed?: boolean
  activeStageIndex: number
  stages: OrchestrationStage[]
  startedAt: number
  completedAt?: number
  error?: string
}

export type OrchestrationPreset = {
  id: string
  name: string
  mode: OrchestrationMode
  coordinatorBotId?: string
  participantBotIds: string[]
  synthesize: boolean
  onTaskFailure: FailurePolicy
}

export type OrchestrationDefaults = {
  mode: OrchestrationMode
  synthesize: boolean
  onTaskFailure: FailurePolicy
  turnTimeoutSec: number
}

export type OrchestrationState = {
  bots: BotInfo[]
  activeRun: OrchestrationRun | null
  history: OrchestrationRun[]
  presets: OrchestrationPreset[]
  defaults: OrchestrationDefaults
  cliAvailable: boolean
  lastError: string | null
}
