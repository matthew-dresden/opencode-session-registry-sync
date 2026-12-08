/**
 * Shared test helpers (not a test file: the `tests/*.test.ts` glob skips it).
 * Used by loud-failure.test.ts, inbox-failures.test.ts and
 * title-enrichment-failures.test.ts so the harness, bounded readiness wait,
 * process-stderr capture and temp-state-dir hooks exist exactly once.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, mock } from "node:test"

import {
  SyncHealth,
  readIntegerEnv,
  type SyncDeps,
  type SyncPluginContext,
  type SyncToolDefinition,
} from "../src/index.js"

/** Failure deadline for deferred readiness waits (a hang becomes a clear assertion). */
const READY_TIMEOUT_VAR = "SESSION_REGISTRY_SYNC_TEST_READY_TIMEOUT_MS"
const READY_TIMEOUT_DEFAULT_MS = 10_000

// The production backoff timer is unref'd (it must not hold the host process
// open), so the test process needs its own handle to stay alive while a loop
// is parked in a retry delay.
const KEEP_ALIVE_INTERVAL_MS = 60_000

/**
 * Registers beforeEach/afterEach hooks in the calling test file: a fresh temp
 * state dir (SESSION_REGISTRY_SYNC_STATE_DIR, restored afterwards), mocks
 * restored, and a keep-alive handle. `onDir` receives each fresh dir.
 */
export function installStateDirHooks(prefix: string, onDir: (dir: string) => void): void {
  let savedEnv: NodeJS.ProcessEnv = {}
  let dir = ""
  let keepAlive: NodeJS.Timeout | undefined
  beforeEach(() => {
    keepAlive = setInterval(() => {}, KEEP_ALIVE_INTERVAL_MS)
    savedEnv = { ...process.env }
    dir = mkdtempSync(join(tmpdir(), prefix))
    process.env.SESSION_REGISTRY_SYNC_STATE_DIR = dir
    onDir(dir)
  })
  afterEach(() => {
    // Restore mocks first: a test may have mocked clearInterval, which must not swallow the keep-alive clear.
    mock.restoreAll()
    clearInterval(keepAlive)
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key]
    }
    Object.assign(process.env, savedEnv)
    rmSync(dir, { recursive: true, force: true })
  })
}

export interface LogRecord {
  event: string
  fields: Record<string, unknown>
}

export interface Harness {
  deps: SyncDeps
  stderr: string[]
  logs: LogRecord[]
  health: SyncHealth
}

export function makeHarness(onLog?: (record: LogRecord) => void): Harness {
  const stderr: string[] = []
  const logs: LogRecord[] = []
  const health = new SyncHealth()
  const deps: SyncDeps = {
    daemonId: "loud-test-daemon",
    deviceName: "loud-test-device",
    log: (event, fields) => {
      const record = { event, fields: fields ?? {} }
      logs.push(record)
      onLog?.(record)
    },
    heartbeat: 60 * 60 * 1000,
    health,
    stderr: (line) => {
      stderr.push(line)
    },
  }
  return { deps, stderr, logs, health }
}

export function codes(health: SyncHealth): string[] {
  return health.snapshot().map((c) => c.code)
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** Wait for a deferred that a hook resolves; fail clearly at the env-configured deadline. */
export async function awaitReady(ready: Promise<void>, what: string): Promise<void> {
  const timeoutMs = readIntegerEnv(process.env, READY_TIMEOUT_VAR, {
    defaultValue: READY_TIMEOUT_DEFAULT_MS,
    min: 1,
  })
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`readiness not reached: ${what}`)), timeoutMs)
  })
  try {
    await Promise.race([ready, deadline])
  } finally {
    clearTimeout(timer)
  }
}

export type EventLike = { type?: unknown; data?: unknown; properties?: unknown }

export function aborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener("abort", () => resolve(), { once: true })
  })
}

/**
 * Plugin context whose event stream replays `events` and then parks until
 * abort. `session` overlays host session methods (the default session never
 * answers); `onDrained` runs once the consumer has finished every replayed
 * event (it pulls the next item only after processing the previous one).
 */
export function parkedCtx(
  captured?: { tool?: SyncToolDefinition },
  session: Partial<SyncPluginContext["session"]> = {},
  events: ReadonlyArray<EventLike> = [],
  onDrained?: () => void,
): SyncPluginContext {
  return {
    session: {
      prompt: async () => undefined,
      context: async () => [],
      ...session,
    },
    tool: {
      transform: async (callback) => {
        await callback({
          add: (tool) => {
            if (captured) captured.tool = tool
          },
        })
        return undefined
      },
    },
    event: {
      subscribe(options) {
        const signal = options?.signal
        return (async function* (): AsyncGenerator<EventLike> {
          for (const event of events) yield event
          onDrained?.()
          if (signal) await aborted(signal)
        })()
      },
    },
  }
}

/**
 * Mock process.stderr.write; collects lines starting with `prefix` and
 * resolves `firstMatch` when the first one arrives.
 */
export function captureProcessStderr(prefix: string): { lines: string[]; firstMatch: Promise<void> } {
  const lines: string[] = []
  const first = deferred()
  mock.method(process.stderr, "write", (chunk: unknown) => {
    const text = String(chunk)
    if (text.startsWith(prefix)) {
      lines.push(text)
      first.resolve()
    }
    return true
  })
  return { lines, firstMatch: first.promise }
}
