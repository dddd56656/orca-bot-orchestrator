import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Markdown,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type {
  BotInfo,
  FailurePolicy,
  OrchestrationMode,
  OrchestrationPreset,
  OrchestrationRun,
  OrchestrationState,
  RunStatus,
  TaskStatus
} from './types'

const AUTO_COORDINATOR = '__auto__'

const stateAtom = atom<OrchestrationState | null>(null)
const loadingAtom = atom(false)
const busyAtom = atom(false)
const errorAtom = atom<string | null>(null)
const activeTabAtom = atom('activeTab', 'run', { persist: 'plugin' })

const modeAtom = atom<OrchestrationMode>('mode', 'coordinator', { persist: 'plugin' })
const coordinatorAtom = atom<string>('coordinator', AUTO_COORDINATOR, { persist: 'plugin' })
const selectedIdsAtom = atom<string[]>('selectedBotIds', [], { persist: 'plugin' })
const synthesizeAtom = atom<boolean>('synthesize', true, { persist: 'plugin' })
const stopOnFailureAtom = atom<boolean>('stopOnFailure', false, { persist: 'plugin' })
const objectiveAtom = atom<string>('objective', '')
const presetNameAtom = atom<string>('presetName', '')

function statusTone(status: RunStatus | TaskStatus): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'completed':
      return 'success'
    case 'running':
    case 'planning':
      return 'accent'
    case 'failed':
      return 'danger'
    case 'stopped':
    case 'skipped':
      return 'warning'
    default:
      return 'neutral'
  }
}

function runProgressPercent(run: OrchestrationRun): number {
  if (run.status === 'completed') return 100
  if (run.status === 'planning' || run.stages.length === 0) return 10
  const allTasks = run.stages.flatMap((s) => s.tasks)
  if (allTasks.length === 0) return 15
  const settled = allTasks.filter((t) => t.status !== 'pending' && t.status !== 'running').length
  return Math.min(99, Math.max(15, Math.round((settled / allTasks.length) * 100)))
}

function isRunActive(run: OrchestrationRun | null): boolean {
  return run !== null && (run.status === 'planning' || run.status === 'running')
}

function applyIncomingState(next: OrchestrationState): void {
  set(stateAtom, next)
  const activeBots = next.bots.filter((bot) => !bot.paused)
  const currentSelected = read(selectedIdsAtom)
  if (currentSelected.length === 0 && activeBots.length > 0) {
    set(
      selectedIdsAtom,
      activeBots.map((bot) => bot.id)
    )
  }
}

async function refresh(): Promise<void> {
  set(loadingAtom, true)
  set(errorAtom, null)
  try {
    const next = await plugin.request('bots.refresh')
    applyIncomingState(next)
  } catch (error) {
    set(errorAtom, error instanceof Error ? error.message : String(error))
  } finally {
    set(loadingAtom, false)
  }
}

async function startRun(): Promise<void> {
  const objective = read(objectiveAtom).trim()
  if (!objective) {
    set(errorAtom, 'Enter an objective first.')
    return
  }
  const participantBotIds = read(selectedIdsAtom)
  if (participantBotIds.length < 2) {
    set(errorAtom, 'Select at least 2 active bots.')
    return
  }
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    const coordinator = read(coordinatorAtom)
    const onTaskFailure: FailurePolicy = read(stopOnFailureAtom) ? 'stop' : 'continue'
    await plugin.request('run.start', {
      objective,
      mode: read(modeAtom),
      ...(coordinator !== AUTO_COORDINATOR ? { coordinatorBotId: coordinator } : {}),
      participantBotIds,
      synthesize: read(synthesizeAtom),
      onTaskFailure
    })
  } catch (error) {
    set(errorAtom, error instanceof Error ? error.message : String(error))
  } finally {
    set(busyAtom, false)
  }
}

async function stopRun(): Promise<void> {
  set(busyAtom, true)
  try {
    await plugin.request('run.stop')
  } catch (error) {
    set(errorAtom, error instanceof Error ? error.message : String(error))
  } finally {
    set(busyAtom, false)
  }
}

async function savePreset(): Promise<void> {
  const name = read(presetNameAtom).trim()
  if (!name) {
    set(errorAtom, 'Enter a preset name.')
    return
  }
  set(errorAtom, null)
  try {
    const coordinator = read(coordinatorAtom)
    await plugin.request('preset.save', {
      name,
      mode: read(modeAtom),
      ...(coordinator !== AUTO_COORDINATOR ? { coordinatorBotId: coordinator } : {}),
      participantBotIds: read(selectedIdsAtom),
      synthesize: read(synthesizeAtom),
      onTaskFailure: read(stopOnFailureAtom) ? 'stop' : 'continue'
    })
    set(presetNameAtom, '')
  } catch (error) {
    set(errorAtom, error instanceof Error ? error.message : String(error))
  }
}

function loadPreset(preset: OrchestrationPreset): void {
  set(modeAtom, preset.mode)
  set(coordinatorAtom, preset.coordinatorBotId ?? AUTO_COORDINATOR)
  set(selectedIdsAtom, preset.participantBotIds)
  set(synthesizeAtom, preset.synthesize)
  set(stopOnFailureAtom, preset.onTaskFailure === 'stop')
  set(activeTabAtom, 'run')
}

async function deletePreset(id: string): Promise<void> {
  try {
    await plugin.request('preset.delete', { id })
  } catch (error) {
    set(errorAtom, error instanceof Error ? error.message : String(error))
  }
}

async function clearHistory(): Promise<void> {
  try {
    await plugin.request('run.clearHistory')
  } catch (error) {
    set(errorAtom, error instanceof Error ? error.message : String(error))
  }
}

function toggleBot(botId: string, checked: boolean): void {
  const current = read(selectedIdsAtom)
  const next = checked
    ? current.includes(botId)
      ? current
      : [...current, botId]
    : current.filter((id) => id !== botId)
  set(selectedIdsAtom, next)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('state.changed', applyIncomingState))
  void plugin
    .request('state.get')
    .then((initial) => {
      applyIncomingState(initial)
      if (!read(modeAtom)) {
        set(modeAtom, initial.defaults.mode)
      }
    })
    .catch((error) => set(errorAtom, error instanceof Error ? error.message : String(error)))
}

function RunDetailCard({ run }: { run: OrchestrationRun }) {
  const active = isRunActive(run)
  const title =
    run.mode === 'coordinator'
      ? `Coordinator · ${run.coordinatorBotName ?? 'Auto'}`
      : run.mode === 'sequential'
        ? 'Sequential relay'
        : 'Broadcast (parallel)'
  return (
    <Card title={title} description={run.summary || run.objective}>
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Badge tone={statusTone(run.status)}>{run.status}</Badge>
          <Text size="xs" muted>
            <RelativeTime at={run.startedAt} format="short" muted />
          </Text>
        </Row>
        {active ? (
          <Progress label="Orchestration progress" labelHidden value={runProgressPercent(run)} />
        ) : null}
        {run.error ? (
          <Callout tone="danger" title="Run error">
            <Text size="xs">{run.error}</Text>
          </Callout>
        ) : null}
        {run.planOutput ? (
          <Collapsible
            title={`Plan (${run.coordinatorBotName ?? 'Coordinator'})`}
            description={run.fallbackUsed ? 'Fallback plan applied' : 'Stage-DAG plan'}
            defaultOpen={run.stages.length === 0}
          >
            <Markdown content={run.planOutput} />
          </Collapsible>
        ) : null}
        {run.stages.map((stage, idx) => (
          <Collapsible
            key={stage.id}
            title={`${idx + 1}. ${stage.title}`}
            description={
              stage.kind === 'synthesize'
                ? `Synthesis · ${stage.status}`
                : stage.tasks.length > 1
                  ? `Parallel (${stage.tasks.length}) · ${stage.status}`
                  : `Serial · ${stage.status}`
            }
            defaultOpen={stage.status === 'running' || stage.kind === 'synthesize'}
          >
            <Stack gap="sm">
              {stage.tasks.map((task) => (
                <Box key={`${stage.id}:${task.botId}`} padding="sm" border radius="sm" gap="xs">
                  <Row justify="between" align="center">
                    <Text weight="semibold" size="sm">
                      {task.botName}
                    </Text>
                    <Badge tone={statusTone(task.status)}>{task.status}</Badge>
                  </Row>
                  <Text size="xs" muted>
                    {task.instruction}
                  </Text>
                  {task.error ? (
                    <Text size="xs" tone="danger">
                      {task.error}
                    </Text>
                  ) : null}
                  {task.output ? <Markdown content={task.output} /> : null}
                </Box>
              ))}
            </Stack>
          </Collapsible>
        ))}
      </Stack>
    </Card>
  )
}

function RunTab({ state }: { state: OrchestrationState }) {
  const bots = state.bots
  const activeBots = bots.filter((bot) => !bot.paused)
  const selectedIds = read(selectedIdsAtom)
  const selectedBots = activeBots.filter((bot) => selectedIds.includes(bot.id))
  const mode = read(modeAtom)
  const running = isRunActive(state.activeRun)
  const busy = read(busyAtom)

  const coordinatorOptions = [
    { value: AUTO_COORDINATOR, label: 'Auto (first selected)' },
    ...selectedBots.map((bot) => ({ value: bot.id, label: bot.name }))
  ]

  return (
    <Stack gap="md">
      <Select
        label="Mode"
        value={mode}
        disabled={running}
        options={[
          { value: 'coordinator', label: 'Coordinator (Stage-DAG)' },
          { value: 'sequential', label: 'Sequential relay' },
          { value: 'broadcast', label: 'Broadcast (parallel)' }
        ]}
        onChange={(value) => set(modeAtom, value as OrchestrationMode)}
      />

      {mode === 'coordinator' ? (
        <Select
          label="Coordinator bot"
          value={read(coordinatorAtom)}
          disabled={running || selectedBots.length === 0}
          options={coordinatorOptions}
          onChange={(value) => set(coordinatorAtom, value)}
        />
      ) : null}

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Text weight="medium" size="sm">
            Bots ({selectedBots.length}/{activeBots.length})
          </Text>
          <IconButton
            icon="refresh"
            label="Refresh bots"
            size="sm"
            variant="ghost"
            disabled={read(loadingAtom)}
            onPress={refresh}
          />
        </Row>
        {bots.length === 0 ? (
          <EmptyState
            icon="bot"
            title="No bots found"
            description="Create at least two Orca Bots, then refresh this list."
          >
            <Button variant="outline" size="sm" onPress={refresh}>
              Refresh bots
            </Button>
          </EmptyState>
        ) : (
          <Stack gap="xs">
            {bots.map((bot: BotInfo) => (
              <Checkbox
                key={bot.id}
                label={bot.paused ? `${bot.name} (paused)` : `${bot.name} · ${bot.agent}`}
                description={bot.specialty ?? undefined}
                checked={!bot.paused && selectedIds.includes(bot.id)}
                disabled={running || bot.paused}
                onChange={(checked) => toggleBot(bot.id, checked)}
              />
            ))}
          </Stack>
        )}
      </Stack>

      {mode !== 'broadcast' ? (
        <Stack gap="xs">
          {mode === 'coordinator' ? (
            <Checkbox
              label="Final synthesis by coordinator"
              checked={read(synthesizeAtom)}
              disabled={running}
              onChange={(checked) => set(synthesizeAtom, checked)}
            />
          ) : null}
          <Checkbox
            label="Stop remaining stages on failure"
            checked={read(stopOnFailureAtom)}
            disabled={running}
            onChange={(checked) => set(stopOnFailureAtom, checked)}
          />
        </Stack>
      ) : null}

      <Textarea
        label="Objective"
        placeholder="Describe the goal to coordinate across the selected bots…"
        rows={4}
        value={read(objectiveAtom)}
        disabled={running}
        onChange={(value) => set(objectiveAtom, value)}
        onSubmit={() => {
          if (!running) void startRun()
        }}
      />

      <Row gap="xs">
        {running ? (
          <Button variant="solid" tone="danger" icon="stop" disabled={busy} onPress={stopRun}>
            Stop orchestration
          </Button>
        ) : (
          <Button
            variant="solid"
            tone="accent"
            icon="play"
            disabled={busy || selectedBots.length < 2}
            onPress={startRun}
          >
            Run orchestration
          </Button>
        )}
      </Row>

      {state.activeRun ? (
        <>
          <Separator />
          <RunDetailCard run={state.activeRun} />
        </>
      ) : null}
    </Stack>
  )
}

function PresetsTab({ state }: { state: OrchestrationState }) {
  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Input
          label="Save current team as preset"
          placeholder="e.g. Design + Engineering + Review"
          value={read(presetNameAtom)}
          onChange={(value) => set(presetNameAtom, value)}
          onSubmit={savePreset}
        />
        <Button variant="outline" size="sm" icon="add" onPress={savePreset}>
          Save preset
        </Button>
      </Stack>

      <Separator />

      {state.presets.length === 0 ? (
        <EmptyState
          icon="layers"
          title="No saved presets"
          description="Select bots and a mode in the Run tab, then save them as a reusable team."
        />
      ) : (
        <Stack gap="sm">
          {state.presets.map((preset) => (
            <Card
              key={preset.id}
              title={preset.name}
              description={`${preset.mode} · ${preset.participantBotIds.length} bots`}
            >
              <Row gap="xs">
                <Button size="sm" variant="outline" onPress={() => loadPreset(preset)}>
                  Load
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  tone="danger"
                  onPress={() => void deletePreset(preset.id)}
                >
                  Delete
                </Button>
              </Row>
            </Card>
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function HistoryTab({ state }: { state: OrchestrationState }) {
  if (state.history.length === 0) {
    return (
      <EmptyState
        icon="book"
        title="No orchestration runs yet"
        description="Completed and stopped runs appear here with every stage output."
      />
    )
  }
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Text size="xs" muted>
          {state.history.length} saved run(s)
        </Text>
        <Button variant="ghost" size="sm" onPress={clearHistory}>
          Clear history
        </Button>
      </Row>
      {state.history.map((run) => (
        <RunDetailCard key={run.id} run={run} />
      ))}
    </Stack>
  )
}

export default function Panel() {
  const state = read(stateAtom)
  const uiError = read(errorAtom)
  const activeTab = read(activeTabAtom)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Bot Orchestrator</Heading>
        {state?.activeRun ? (
          <Badge tone={statusTone(state.activeRun.status)}>{state.activeRun.status}</Badge>
        ) : null}
      </Row>

      {uiError ? (
        <Callout tone="danger" title="Error">
          <Text size="xs">{uiError}</Text>
        </Callout>
      ) : null}

      {state?.lastError ? (
        <Callout tone="warning" title="Orca CLI notice">
          <Text size="xs">{state.lastError}</Text>
        </Callout>
      ) : null}

      {!state ? (
        <Text size="sm" muted>
          Loading bots…
        </Text>
      ) : (
        <Tabs
          label="Bot Orchestrator sections"
          value={activeTab}
          onChange={(value) => set(activeTabAtom, value)}
        >
          <Tab value="run" label="Run" icon="play">
            <RunTab state={state} />
          </Tab>
          <Tab value="presets" label="Presets" icon="layers">
            <PresetsTab state={state} />
          </Tab>
          <Tab value="history" label="History" icon="book">
            <HistoryTab state={state} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
