import type {
  FailurePolicy,
  OrchestrationMode,
  OrchestrationPreset,
  OrchestrationRun,
  OrchestrationState
} from './types'

export interface StartRunInput {
  objective: string
  mode: OrchestrationMode
  coordinatorBotId?: string
  participantBotIds: string[]
  synthesize: boolean
  onTaskFailure: FailurePolicy
}

export interface SavePresetInput {
  id?: string
  name: string
  mode: OrchestrationMode
  coordinatorBotId?: string
  participantBotIds: string[]
  synthesize: boolean
  onTaskFailure: FailurePolicy
}

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: OrchestrationState }
    'bots.refresh': { output: OrchestrationState }
    'run.start': { input: StartRunInput; output: { run: OrchestrationRun } }
    'run.stop': { output: { stopped: boolean } }
    'run.clearHistory': { output: { ok: true } }
    'preset.save': { input: SavePresetInput; output: { presets: OrchestrationPreset[] } }
    'preset.delete': { input: { id: string }; output: { presets: OrchestrationPreset[] } }
  }

  interface PluginPanelEvents {
    'state.changed': OrchestrationState
  }
}
