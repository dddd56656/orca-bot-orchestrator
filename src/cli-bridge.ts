import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import type { BotInfo } from './types'

const execFileAsync = promisify(execFile)

export interface CliEnvelope<T> {
  ok?: boolean
  result?: T
  error?: { code?: string; message?: string }
}

interface RawBotRosterEntry {
  id?: string
  name?: string
  agent?: string
  paused?: boolean
  specialty?: string | null
  server?: { name?: string; on?: string }
}

interface RawSendResult {
  message?: { id?: string }
  messages?: { id?: string }[]
}

export interface RawCheckMessage {
  id?: string
  from_handle?: string
  to_handle?: string
  subject?: string
  type?: string
  body?: string
  payload?: string | null
}

interface RawCheckResult {
  messages?: RawCheckMessage[]
  timedOut?: boolean
  cancelled?: boolean
}

export function resolveOrcaCli(): string {
  const configured = process.env.ORCA_CLI_COMMAND?.trim()
  return configured && configured.length > 0 ? configured : 'orca'
}

function parseJsonLine<T>(stdout: string): T {
  const trimmed = stdout.trim()
  if (!trimmed) {
    throw new Error('Orca CLI returned empty output.')
  }
  return JSON.parse(trimmed) as T
}

async function execCliJson<T>(
  args: string[],
  options: { timeoutMs?: number; stdin?: string; signal?: AbortSignal } = {}
): Promise<T> {
  const cli = resolveOrcaCli()
  if (options.stdin === undefined) {
    const { stdout } = await execFileAsync(cli, args, {
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: 16 * 1024 * 1024,
      signal: options.signal,
      windowsHide: true
    })
    const envelope = parseJsonLine<CliEnvelope<T>>(stdout)
    if (envelope.ok === false) {
      throw new Error(envelope.error?.message || envelope.error?.code || 'Orca CLI call failed.')
    }
    return (envelope.result ?? (envelope as unknown as T)) as T
  }

  return await new Promise<T>((resolve, reject) => {
    const child = spawn(cli, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => {
      child.kill()
      finish(() => reject(new Error('Aborted')))
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(() => reject(new Error('Orca CLI timed out.')))
    }, options.timeoutMs ?? 30_000)

    if (options.signal?.aborted) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => finish(() => reject(error)))
    child.on('close', (code) => {
      finish(() => {
        if (code !== 0) {
          const detail = stderr.trim() || stdout.trim() || `exit code ${code ?? 'unknown'}`
          reject(new Error(`Orca CLI failed: ${detail}`))
          return
        }
        try {
          const envelope = parseJsonLine<CliEnvelope<T>>(stdout)
          if (envelope.ok === false) {
            reject(new Error(envelope.error?.message || envelope.error?.code || 'Orca CLI failed.'))
            return
          }
          resolve((envelope.result ?? (envelope as unknown as T)) as T)
        } catch (error) {
          reject(error)
        }
      })
    })
    child.stdin.end(options.stdin, 'utf8')
  })
}

export async function listOrcaBots(signal?: AbortSignal): Promise<BotInfo[]> {
  const result = await execCliJson<{ bots?: RawBotRosterEntry[] }>(['bot', 'list', '--json'], {
    timeoutMs: 15_000,
    signal
  })
  return (result.bots ?? [])
    .filter((entry): entry is RawBotRosterEntry & { id: string; name: string } =>
      Boolean(entry.id && entry.name)
    )
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      agent: entry.agent || 'agent',
      paused: Boolean(entry.paused),
      specialty: entry.specialty ?? null,
      ...(entry.server?.name ? { serverName: entry.server.name } : {}),
      ...(entry.server?.on ? { serverOn: entry.server.on } : {})
    }))
}

export async function sendBotQuestion(params: {
  fromTerminalId: string
  bot: BotInfo
  subject: string
  body: string
  signal?: AbortSignal
}): Promise<{ messageId: string }> {
  const args = [
    'orchestration',
    'send',
    '--from',
    params.fromTerminalId,
    ...(params.bot.serverOn ? ['--on', params.bot.serverOn] : []),
    '--to',
    `bot:${params.bot.name}`,
    '--type',
    'question',
    ...(!params.bot.serverOn ? ['--chat', 'new'] : []),
    '--subject',
    params.subject,
    '--body-file',
    '-',
    '--json',
    '--full'
  ]
  const result = await execCliJson<RawSendResult>(args, {
    stdin: params.body,
    timeoutMs: 30_000,
    signal: params.signal
  })
  const messageId = result.message?.id ?? result.messages?.[0]?.id
  if (!messageId) {
    throw new Error(`No message ID returned when asking bot ${params.bot.name}.`)
  }
  return { messageId }
}

export async function pollMailboxMessages(params: {
  terminalId: string
  waitMs: number
  signal?: AbortSignal
}): Promise<RawCheckMessage[]> {
  const result = await execCliJson<RawCheckResult>(
    [
      'orchestration',
      'check',
      '--terminal',
      params.terminalId,
      '--wait',
      '--timeout-ms',
      String(params.waitMs),
      '--json',
      '--full'
    ],
    {
      timeoutMs: params.waitMs + 15_000,
      signal: params.signal
    }
  )
  return result.messages ?? []
}
