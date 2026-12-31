import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  listOrcaBots,
  pollMailboxMessages,
  sendBotQuestion,
  type RawCheckMessage
} from './cli-bridge'
import {
  buildBroadcastStages,
  buildCoordinatorPlanPrompt,
  buildFallbackStages,
  buildSequentialStages,
  buildSynthesisPrompt,
  buildWorkerPrompt,
  parseOrchestrationPlan,
  withSynthesisStage
} from './plan'
import type { SavePresetInput, StartRunInput } from './protocol'
import type {
  BotInfo,
  OrchestrationDefaults,
  OrchestrationMode,
  OrchestrationPreset,
  OrchestrationRun,
  OrchestrationStage,
  OrchestrationState,
  OrchestrationTask
} from './types'

const KEY_HISTORY = 'orchestrator.history'
const KEY_PRESETS = 'orchestrator.presets'
const KEY_BOTS_CACHE = 'orchestrator.botsCache'
const MAX_HISTORY = 25

export interface BotTransport {
  listBots: (signal?: AbortSignal) => Promise<BotInfo[]>
  askBot: (params: {
    bot: BotInfo
    subject: string
    body: string
    timeoutMs: number
    signal: AbortSignal
  }) => Promise<string>
  dispose?: () => Promise<void>
}

type TransportFactory = (orca: OrcaWorkerApi) => Promise<BotTransport>

let testTransportFactory: TransportFactory | null = null

export function setWorkerTransportForTesting(factory: TransportFactory | null): void {
  testTransportFactory = factory
}

function asMode(value: unknown): OrchestrationMode {
  return value === 'sequential' || value === 'broadcast' ? value : 'coordinator'
}

async function readDefaults(orca: OrcaWorkerApi): Promise<OrchestrationDefaults> {
  const settings = await orca.settings.get().catch(() => ({}) as Record<string, unknown>)
  const timeoutRaw = typeof settings.turnTimeoutSec === 'number' ? settings.turnTimeoutSec : 300
  return {
    mode: asMode(settings.defaultMode),
    synthesize: settings.defaultSynthesize !== false,
    onTaskFailure: settings.stopOnFailure === true ? 'stop' : 'continue',
    turnTimeoutSec: Math.min(1800, Math.max(30, Math.round(timeoutRaw)))
  }
}

async function readStorageArray<T>(orca: OrcaWorkerApi, key: string): Promise<T[]> {
  const value = await orca.storage.get(key).catch(() => null)
  return Array.isArray(value) ? (value as T[]) : []
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function extractMessageText(message: RawCheckMessage): string {
  const body = message.body?.trim()
  if (body) return body
  if (message.payload) {
    try {
      const parsed = JSON.parse(message.payload) as Record<string, unknown>
      if (typeof parsed.answer === 'string' && parsed.answer.trim()) return parsed.answer.trim()
      if (typeof parsed.text === 'string' && parsed.text.trim()) return parsed.text.trim()
      if (typeof parsed.body === 'string' && parsed.body.trim()) return parsed.body.trim()
    } catch {
      // Fall back to subject below.
    }
  }
  return message.subject?.trim() || '(empty reply)'
}

function matchesPendingReply(
  message: RawCheckMessage,
  tag: string,
  sentMessageId: string,
  bot: BotInfo
): boolean {
  if (message.subject && message.subject.includes(`[orch:${tag}]`)) return true
  if (message.payload && message.payload.includes(sentMessageId)) return true
  const from = (message.from_handle ?? '').toLowerCase()
  if (from && (from.includes(bot.id.toLowerCase()) || from.includes(bot.name.toLowerCase()))) {
    return true
  }
  return false
}

async function pickLocalWorkspaceId(orca: OrcaWorkerApi): Promise<string> {
  const ctx = await orca.host.call('workspace.readContext', {}).catch(() => null)
  if (ctx?.workspaceId) {
    return ctx.workspaceId
  }
  const listed = await orca.host.call('workspace.list', {})
  const local = listed.workspaces.find((ws) => ws.hostId === 'local' || ws.hostId === null)
  const chosen = local ?? listed.workspaces[0]
  if (!chosen) {
    throw new Error(
      'Open at least one workspace in Orca so Bot Orchestrator can attach a temporary mailbox session.'
    )
  }
  return chosen.id
}

async function createCliTransport(orca: OrcaWorkerApi): Promise<BotTransport> {
  let mailboxTerminalId: string | null = null
  let pumpRunning = false
  let pumpAbort: AbortController | null = null

  interface PendingWaiter {
    tag: string
    sentMessageId: string
    bot: BotInfo
    resolve: (reply: string) => void
    reject: (error: Error) => void
  }
  const pending = new Set<PendingWaiter>()

  const ensureMailbox = async (): Promise<string> => {
    if (mailboxTerminalId) return mailboxTerminalId
    const workspaceId = await pickLocalWorkspaceId(orca)
    const created = await orca.host.call('terminal.create', {
      workspaceId,
      title: 'Bot Orchestrator Mailbox'
    })
    mailboxTerminalId = created.terminalId
    return mailboxTerminalId
  }

  const ensurePump = (terminalId: string): void => {
    if (pumpRunning) return
    pumpRunning = true
    pumpAbort = new AbortController()
    const pumpSignal = pumpAbort.signal
    void (async () => {
      try {
        while (!pumpSignal.aborted && pending.size > 0) {
          let messages: RawCheckMessage[]
          try {
            messages = await pollMailboxMessages({
              terminalId,
              waitMs: 12_000,
              signal: pumpSignal
            })
          } catch (error) {
            if (pumpSignal.aborted) break
            orca.log(`mailbox poll retry: ${errMsg(error)}`)
            await new Promise((r) => setTimeout(r, 1500))
            continue
          }
          for (const message of messages) {
            for (const waiter of pending) {
              if (matchesPendingReply(message, waiter.tag, waiter.sentMessageId, waiter.bot)) {
                pending.delete(waiter)
                waiter.resolve(extractMessageText(message))
                break
              }
            }
          }
        }
      } finally {
        pumpRunning = false
      }
    })()
  }

  return {
    listBots: (signal) => listOrcaBots(signal),
    askBot: async ({ bot, subject, body, timeoutMs, signal }) => {
      const terminalId = await ensureMailbox()
      const tag = randomUUID().slice(0, 8)
      const taggedSubject = `[orch:${tag}] ${subject}`
      const { messageId } = await sendBotQuestion({
        fromTerminalId: terminalId,
        bot,
        subject: taggedSubject,
        body,
        signal
      })

      return await new Promise<string>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          pending.delete(waiter)
        }
        const waiter: PendingWaiter = {
          tag,
          sentMessageId: messageId,
          bot,
          resolve: (reply) => {
            cleanup()
            resolve(reply)
          },
          reject: (error) => {
            cleanup()
            reject(error)
          }
        }
        const onAbort = () => {
          cleanup()
          reject(new Error('Run stopped by user.'))
        }
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error(`Timed out waiting for ${bot.name} after ${Math.round(timeoutMs / 1000)}s.`))
        }, timeoutMs)

        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        pending.add(waiter)
        ensurePump(terminalId)
      })
    },
    dispose: async () => {
      pumpAbort?.abort()
      for (const waiter of pending) {
        waiter.reject(new Error('Run closed.'))
      }
      pending.clear()
      if (mailboxTerminalId) {
        const id = mailboxTerminalId
        mailboxTerminalId = null
        await orca.host.call('terminal.close', { terminalId: id }).catch(() => undefined)
      }
    }
  }
}

let activeStopper: (() => void) | null = null

export async function deactivate(): Promise<void> {
  activeStopper?.()
  activeStopper = null
}

export default function activate(orca: OrcaWorkerApi): void {
  let bots: BotInfo[] = []
  let activeRun: OrchestrationRun | null = null
  let activeController: AbortController | null = null
  let cliAvailable = true
  let lastError: string | null = null

  const updateStatusBar = (run: OrchestrationRun | null): void => {
    if (!orca.host.has('statusBar.update')) return
    let text = 'Bot Orch'
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
    let tooltip = 'Multi-Bot Stage-DAG Orchestrator'
    if (run) {
      if (run.status === 'planning') {
        text = 'Orch: Planning…'
        tone = 'accent'
        tooltip = `${run.coordinatorBotName ?? 'Coordinator'} is designing the stage plan`
      } else if (run.status === 'running') {
        const current = Math.min(run.activeStageIndex + 1, Math.max(run.stages.length, 1))
        text = `Orch: Stage ${current}/${Math.max(run.stages.length, 1)}`
        tone = 'accent'
        tooltip = run.summary || run.objective
      } else if (run.status === 'completed') {
        text = 'Orch: Done'
        tone = 'success'
      } else if (run.status === 'stopped') {
        text = 'Orch: Stopped'
        tone = 'warning'
      } else if (run.status === 'failed') {
        text = 'Orch: Failed'
        tone = 'danger'
      }
    }
    void orca.host.call('statusBar.update', { id: 'status', text, tone, tooltip }).catch(() => undefined)
  }

  const buildState = async (): Promise<OrchestrationState> => {
    const [history, presets, defaults] = await Promise.all([
      readStorageArray<OrchestrationRun>(orca, KEY_HISTORY),
      readStorageArray<OrchestrationPreset>(orca, KEY_PRESETS),
      readDefaults(orca)
    ])
    return {
      bots,
      activeRun,
      history,
      presets,
      defaults,
      cliAvailable,
      lastError
    }
  }

  const broadcastState = async (): Promise<OrchestrationState> => {
    const state = await buildState()
    orca.panels.post('state.changed', state)
    return state
  }

  const isCheckSandbox = (): boolean =>
    Boolean(process.env.ORCA_PLUGIN_CHECK_PANELS || process.env.ORCA_PLUGIN_TEST_ROOT)

  const refreshBots = async (): Promise<OrchestrationState> => {
    if (!testTransportFactory && isCheckSandbox()) {
      bots = await readStorageArray<BotInfo>(orca, KEY_BOTS_CACHE)
      cliAvailable = true
      lastError = null
      return await broadcastState()
    }
    try {
      const transport = testTransportFactory
        ? await testTransportFactory(orca)
        : { listBots: listOrcaBots }
      bots = await transport.listBots()
      cliAvailable = true
      lastError = null
      await orca.storage.set(KEY_BOTS_CACHE, bots).catch(() => undefined)
    } catch (error) {
      cliAvailable = false
      lastError = errMsg(error)
      const cached = await readStorageArray<BotInfo>(orca, KEY_BOTS_CACHE)
      if (bots.length === 0 && cached.length > 0) {
        bots = cached
      }
    }
    return await broadcastState()
  }

  const persistFinishedRun = async (run: OrchestrationRun): Promise<void> => {
    const history = await readStorageArray<OrchestrationRun>(orca, KEY_HISTORY)
    const next = [run, ...history.filter((entry) => entry.id !== run.id)].slice(0, MAX_HISTORY)
    await orca.storage.set(KEY_HISTORY, next).catch(() => undefined)
  }

  const executeRun = async (run: OrchestrationRun, participants: BotInfo[]): Promise<void> => {
    const controller = new AbortController()
    activeController = controller
    activeStopper = () => controller.abort()
    const defaults = await readDefaults(orca)
    const timeoutMs = defaults.turnTimeoutSec * 1000
    const transport = testTransportFactory
      ? await testTransportFactory(orca)
      : await createCliTransport(orca)

    const notifyProgress = async (): Promise<void> => {
      updateStatusBar(run)
      await broadcastState()
    }

    try {
      if (run.mode === 'coordinator') {
        const coordinator =
          participants.find((bot) => bot.id === run.coordinatorBotId) ?? participants[0]
        const workers = participants.filter((bot) => bot.id !== coordinator.id)
        run.coordinatorBotId = coordinator.id
        run.coordinatorBotName = coordinator.name
        await notifyProgress()

        const planPrompt = buildCoordinatorPlanPrompt({
          objective: run.objective,
          coordinatorName: coordinator.name,
          workers,
          defaultSynthesize: run.synthesize
        })
        const planReply = await transport.askBot({
          bot: coordinator,
          subject: `Orchestration Plan: ${run.objective.slice(0, 60)}`,
          body: planPrompt,
          timeoutMs,
          signal: controller.signal
        })
        run.planOutput = planReply

        const parsed = parseOrchestrationPlan(planReply, workers, run.synthesize)
        if (parsed.kind === 'direct') {
          run.summary = parsed.summary || 'Coordinator answered directly.'
          run.status = 'completed'
          run.completedAt = Date.now()
          await notifyProgress()
          return
        }
        if (parsed.kind === 'plan') {
          run.summary = parsed.summary
          run.stages = withSynthesisStage(parsed.stages, coordinator, parsed.synthesize)
        } else {
          const fallback = buildFallbackStages(planReply, workers)
          run.summary = fallback.summary
          run.fallbackUsed = true
          run.stages = withSynthesisStage(fallback.stages, coordinator, run.synthesize)
        }
      } else if (run.mode === 'sequential') {
        run.stages = buildSequentialStages(participants)
      } else {
        run.stages = buildBroadcastStages(participants)
      }

      run.status = 'running'
      await notifyProgress()

      for (let stageIndex = 0; stageIndex < run.stages.length; stageIndex += 1) {
        if (controller.signal.aborted) {
          markRemainingStopped(run.stages, stageIndex)
          run.status = 'stopped'
          run.completedAt = Date.now()
          await notifyProgress()
          return
        }

        const stage = run.stages[stageIndex]
        run.activeStageIndex = stageIndex
        stage.status = 'running'
        for (const task of stage.tasks) {
          task.status = 'running'
          task.startedAt = Date.now()
        }
        await notifyProgress()

        await Promise.all(
          stage.tasks.map(async (task) => {
            const bot = participants.find((candidate) => candidate.id === task.botId)
            if (!bot) {
              task.status = 'skipped'
              task.error = 'Bot not found.'
              task.completedAt = Date.now()
              return
            }
            try {
              const prompt =
                stage.kind === 'synthesize'
                  ? buildSynthesisPrompt(run)
                  : buildWorkerPrompt({ run, stageIndex, stage, task })
              const reply = await transport.askBot({
                bot,
                subject: `Stage ${stageIndex + 1}/${run.stages.length}: ${stage.title}`,
                body: prompt,
                timeoutMs,
                signal: controller.signal
              })
              task.output = reply
              task.status = 'completed'
            } catch (error) {
              task.status = controller.signal.aborted ? 'stopped' : 'failed'
              task.error = errMsg(error)
            } finally {
              task.completedAt = Date.now()
              await notifyProgress()
            }
          })
        )

        const anyCompleted = stage.tasks.some((t) => t.status === 'completed')
        const anyFailed = stage.tasks.some((t) => t.status === 'failed')
        const anyStopped = stage.tasks.some((t) => t.status === 'stopped')
        stage.status = anyCompleted ? 'completed' : anyFailed ? 'failed' : 'stopped'

        if (controller.signal.aborted) {
          markRemainingStopped(run.stages, stageIndex + 1)
          run.status = 'stopped'
          run.completedAt = Date.now()
          await notifyProgress()
          return
        }

        if (run.onTaskFailure === 'stop' && (anyFailed || anyStopped)) {
          markRemainingStopped(run.stages, stageIndex + 1)
          run.status = anyFailed ? 'failed' : 'stopped'
          run.completedAt = Date.now()
          await notifyProgress()
          return
        }
      }

      const lastStage = run.stages[run.stages.length - 1]
      run.status =
        lastStage?.kind === 'synthesize' && lastStage.status === 'failed'
          ? 'failed'
          : run.stages.some((s) => s.status === 'completed')
            ? 'completed'
            : run.stages.some((s) => s.status === 'failed')
              ? 'failed'
              : 'stopped'
      run.completedAt = Date.now()
      await notifyProgress()
    } catch (error) {
      run.status = controller.signal.aborted ? 'stopped' : 'failed'
      run.error = errMsg(error)
      run.completedAt = Date.now()
      markRemainingStopped(run.stages, Math.max(0, run.activeStageIndex))
      await notifyProgress()
    } finally {
      await transport.dispose?.().catch(() => undefined)
      await persistFinishedRun(run)
      if (orca.host.has('notifications.show')) {
        void orca.host
          .call('notifications.show', {
            title:
              run.status === 'completed'
                ? 'Bot Orchestrator completed'
                : run.status === 'stopped'
                  ? 'Bot Orchestrator stopped'
                  : 'Bot Orchestrator failed',
            body: run.summary || run.error || run.objective.slice(0, 100)
          })
          .catch(() => undefined)
      }
      activeController = null
      activeStopper = null
      await broadcastState()
    }
  }

  orca.panels.handle('state.get', async () => {
    if (bots.length === 0) {
      return await refreshBots()
    }
    return await buildState()
  })

  orca.panels.handle('bots.refresh', async () => await refreshBots())

  orca.panels.handle('run.start', async (input: StartRunInput) => {
    if (activeRun && (activeRun.status === 'planning' || activeRun.status === 'running')) {
      throw new Error('An orchestration run is already in progress. Stop it first.')
    }
    const objective = input.objective.trim()
    if (!objective) {
      throw new Error('Enter an objective for the bots.')
    }
    if (bots.length === 0) {
      await refreshBots()
    }
    const selectedSet = new Set(input.participantBotIds)
    const participants = bots.filter((bot) => selectedSet.has(bot.id) && !bot.paused)
    if (participants.length < 2) {
      throw new Error('Select at least 2 active bots to orchestrate.')
    }
    const coordinator =
      input.mode === 'coordinator'
        ? participants.find((bot) => bot.id === input.coordinatorBotId) ?? participants[0]
        : undefined

    const run: OrchestrationRun = {
      id: `orch-${randomUUID().slice(0, 8)}`,
      objective,
      mode: input.mode,
      status: input.mode === 'coordinator' ? 'planning' : 'running',
      ...(coordinator
        ? { coordinatorBotId: coordinator.id, coordinatorBotName: coordinator.name }
        : {}),
      participantBotIds: participants.map((bot) => bot.id),
      synthesize: input.mode === 'coordinator' ? input.synthesize : false,
      onTaskFailure: input.onTaskFailure,
      activeStageIndex: -1,
      stages: [],
      startedAt: Date.now()
    }
    activeRun = run
    lastError = null
    updateStatusBar(run)
    await broadcastState()
    void executeRun(run, participants)
    return { run }
  })

  orca.panels.handle('run.stop', async () => {
    if (!activeController || !activeRun) {
      return { stopped: false }
    }
    activeController.abort()
    return { stopped: true }
  })

  orca.panels.handle('run.clearHistory', async () => {
    await orca.storage.set(KEY_HISTORY, [])
    await broadcastState()
    return { ok: true as const }
  })

  orca.panels.handle('preset.save', async (input: SavePresetInput) => {
    const name = input.name.trim()
    if (!name) {
      throw new Error('Preset name cannot be empty.')
    }
    const existing = await readStorageArray<OrchestrationPreset>(orca, KEY_PRESETS)
    const preset: OrchestrationPreset = {
      id: input.id || `preset-${randomUUID().slice(0, 8)}`,
      name,
      mode: input.mode,
      ...(input.coordinatorBotId ? { coordinatorBotId: input.coordinatorBotId } : {}),
      participantBotIds: input.participantBotIds,
      synthesize: input.synthesize,
      onTaskFailure: input.onTaskFailure
    }
    const presets = [preset, ...existing.filter((entry) => entry.id !== preset.id)].slice(0, 30)
    await orca.storage.set(KEY_PRESETS, presets)
    await broadcastState()
    return { presets }
  })

  orca.panels.handle('preset.delete', async ({ id }) => {
    const existing = await readStorageArray<OrchestrationPreset>(orca, KEY_PRESETS)
    const presets = existing.filter((entry) => entry.id !== id)
    await orca.storage.set(KEY_PRESETS, presets)
    await broadcastState()
    return { presets }
  })

  orca.commands.register('refreshBots', async () => {
    await refreshBots()
    return { count: bots.length }
  })
}

function markRemainingStopped(stages: OrchestrationStage[], fromIndex: number): void {
  for (let i = fromIndex; i < stages.length; i += 1) {
    const stage = stages[i]
    if (!stage) continue
    if (stage.status === 'pending' || stage.status === 'running') {
      stage.status = 'stopped'
      stage.tasks = stage.tasks.map((task: OrchestrationTask) =>
        task.status === 'pending' || task.status === 'running'
          ? { ...task, status: 'stopped' }
          : task
      )
    }
  }
}
