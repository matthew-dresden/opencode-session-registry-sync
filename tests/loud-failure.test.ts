/**
 * Loud-failure tests: the three compounding silent failures (dead event
 * stream, unreadable registry, dead log sink) must each surface through the
 * three loud channels (one stderr line per transition, the health snapshot,
 * the find_session warning banner).
 *
 * Isolation: every test uses a fresh temp state dir
 * (SESSION_REGISTRY_SYNC_STATE_DIR, restored afterwards). stderr is captured
 * through an injected writer (SyncDeps.stderr) or, for the setup() wiring
 * tests, by mocking process.stderr.write. Waiting is deterministic: awaiting
 * runEventLoop's promise, the logger idle(), or bounded readiness polling
 * (no sleeps).
 */

import assert from "node:assert/strict"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, mock, test } from "node:test"

import plugin, {
  ConfigError,
  RegistryCorruptError,
  RegistryReadError,
  SyncHealth,
  createFindSessionTool,
  createLogSink,
  createLogger,
  getRegistryPath,
  handleSessionEvent,
  readRegistry,
  runEventLoop,
  streamMaxRetries,
  streamRetryMs,
  type SyncDeps,
  type SyncPluginContext,
  type SyncToolDefinition,
} from "../src/index.js"

const MARKER = "SRS_CORRUPT_CONTENT_MARKER_7f3a"
const LOG_FILENAME = "session-registry-sync.log"
const REGISTRY_REMEDIATION =
  "inspect or repair the file, or remove it to start from an empty registry; the plugin never overwrites a corrupt registry"
const READY_POLL_LIMIT = 2000
const MAX_RETRIES_VAR = "SESSION_REGISTRY_SYNC_STREAM_MAX_RETRIES"
const RETRY_MS_VAR = "SESSION_REGISTRY_SYNC_STREAM_RETRY_MS"

let savedEnv: NodeJS.ProcessEnv = {}
let stateDir = ""
// The production backoff timer is unref'd (it must not hold the host process
// open), so the test process needs its own handle to stay alive while a loop
// is parked in a retry delay.
const KEEP_ALIVE_INTERVAL_MS = 60_000
let keepAlive: NodeJS.Timeout | undefined

beforeEach(() => {
  keepAlive = setInterval(() => {}, KEEP_ALIVE_INTERVAL_MS)
  savedEnv = { ...process.env }
  stateDir = mkdtempSync(join(tmpdir(), "srs-loud-"))
  process.env.SESSION_REGISTRY_SYNC_STATE_DIR = stateDir
})

afterEach(() => {
  clearInterval(keepAlive)
  mock.restoreAll()
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key]
  }
  Object.assign(process.env, savedEnv)
  rmSync(stateDir, { recursive: true, force: true })
})

interface LogRecord {
  event: string
  fields: Record<string, unknown>
}

interface Harness {
  deps: SyncDeps
  stderr: string[]
  logs: LogRecord[]
  health: SyncHealth
}

function makeHarness(onLog?: (record: LogRecord) => void): Harness {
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

function createdEvent(sessionId: string, title: string): Record<string, unknown> {
  return {
    type: "session.created",
    data: {
      sessionID: sessionId,
      title,
      projectID: "proj_test",
      location: { directory: "/Users/dev/demo-project" },
    },
  }
}

function codes(health: SyncHealth): string[] {
  return health.snapshot().map((c) => c.code)
}

async function yieldUntil(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < READY_POLL_LIMIT; i += 1) {
    if (predicate()) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  assert.fail(`readiness not reached: ${what}`)
}

function validRegistryJson(): string {
  return JSON.stringify({ version: 1, sessions: {} })
}

// ---------------------------------------------------------------------------
// SyncHealth
// ---------------------------------------------------------------------------

describe("SyncHealth", () => {
  test("report is idempotent per code and returns true only on a new transition", () => {
    const health = new SyncHealth()
    assert.equal(health.report("registry-unreadable", "first detail"), true)
    assert.equal(health.report("registry-unreadable", "second detail"), false)
    assert.equal(health.report("log-sink-failed", "other"), true)
    const snap = health.snapshot()
    assert.deepEqual(snap.map((c) => c.code).sort(), ["log-sink-failed", "registry-unreadable"])
    const entry = snap.find((c) => c.code === "registry-unreadable")
    assert.equal(entry?.detail, "first detail")
    assert.equal(typeof entry?.since, "number")
    assert.ok((entry?.since ?? 0) > 0)
  })

  test("clear removes the condition so a later report is a new transition", () => {
    const health = new SyncHealth()
    health.report("event-stream-dead", "d")
    health.clear("event-stream-dead")
    assert.deepEqual(health.snapshot(), [])
    assert.equal(health.report("event-stream-dead", "d2"), true)
  })
})

// ---------------------------------------------------------------------------
// Row 02: corrupt / unreadable registry
// ---------------------------------------------------------------------------

const CORRUPT_CASES: ReadonlyArray<{ name: string; content: string; cause: string }> = [
  { name: "invalid JSON", content: `{"version": 1, "sessions": ${MARKER} truncated`, cause: "invalid JSON" },
  { name: "wrong root", content: JSON.stringify(MARKER), cause: "root is not an object" },
  {
    name: "wrong version",
    content: JSON.stringify({ version: MARKER, sessions: {} }),
    cause: "unknown schema version",
  },
  {
    name: "sessions not an object",
    content: JSON.stringify({ version: 1, sessions: MARKER }),
    cause: "sessions is not an object",
  },
]

describe("corrupt registry is loud", () => {
  for (const c of CORRUPT_CASES) {
    test(`readRegistry throws a typed RegistryCorruptError: ${c.name}`, async () => {
      const path = getRegistryPath()
      writeFileSync(path, c.content)
      let caught: unknown
      try {
        await readRegistry()
      } catch (err: unknown) {
        caught = err
      }
      assert.ok(caught instanceof RegistryCorruptError, `expected RegistryCorruptError, got ${String(caught)}`)
      assert.equal(caught.name, "RegistryCorruptError")
      assert.equal(caught.component, "session-registry-sync")
      assert.equal(caught.path, path)
      assert.equal(caught.causeClass, c.cause)
      assert.equal(caught.remediation, REGISTRY_REMEDIATION)
      assert.equal(
        caught.message,
        `session-registry-sync: registry file ${path} is corrupt (${c.cause}). ${REGISTRY_REMEDIATION}`,
      )
      assert.ok(!caught.message.includes(MARKER), "message must not echo file content")
    })

    test(`handleSessionEvent stays non-throwing, never rewrites the file, reports once: ${c.name}`, async () => {
      const path = getRegistryPath()
      writeFileSync(path, c.content)
      const before = readFileSync(path)
      const { deps, stderr, logs, health } = makeHarness()

      for (const id of ["ses_1", "ses_2", "ses_3"]) {
        const outcome = await handleSessionEvent(createdEvent(id, `name-${id}`), deps)
        assert.equal(outcome, null)
      }

      assert.ok(readFileSync(path).equals(before), "corrupt registry bytes must be unchanged")
      assert.deepEqual(codes(health), ["registry-unreadable"])
      assert.equal(stderr.length, 1, `exactly one stderr line across three failures: ${JSON.stringify(stderr)}`)
      assert.ok(
        stderr[0]?.startsWith("session-registry-sync: DEGRADED registry-unreadable: "),
        `unexpected stderr line: ${stderr[0]}`,
      )
      assert.ok(stderr[0]?.includes(path), "stderr line must name the registry path")
      assert.ok(stderr[0]?.includes(c.cause), "stderr line must name the cause class")
      assert.ok(stderr[0]?.includes(REGISTRY_REMEDIATION), "stderr line must carry the remediation")
      assert.ok(!stderr[0]?.includes(MARKER), "stderr must not echo file content")

      const fails = logs.filter((l) => l.event === "sync:fail")
      assert.equal(fails.length, 3)
      for (const f of fails) {
        assert.equal(f.fields.error, "RegistryCorruptError")
        assert.equal(f.fields.path, path)
        assert.equal(f.fields.causeClass, c.cause)
        assert.ok(!JSON.stringify(f.fields).includes(MARKER), "log fields must not echo file content")
      }
    })

    test(`repairing the file clears the condition on the next successful event: ${c.name}`, async () => {
      const path = getRegistryPath()
      writeFileSync(path, c.content)
      const { deps, health } = makeHarness()
      assert.equal(await handleSessionEvent(createdEvent("ses_1", "alpha"), deps), null)
      assert.deepEqual(codes(health), ["registry-unreadable"])

      writeFileSync(path, validRegistryJson())
      const outcome = await handleSessionEvent(createdEvent("ses_1", "alpha"), deps)
      assert.equal(outcome?.action, "created")
      assert.deepEqual(health.snapshot(), [])
    })

    test(`find_session carries the banner, path and remediation, and clears after repair: ${c.name}`, async () => {
      const path = getRegistryPath()
      writeFileSync(path, c.content)
      const stderrMock = mock.method(process.stderr, "write", (_chunk: unknown) => true)
      const { tool, dispose } = await setupPlugin()
      try {
        const broken = await tool.execute({ name: "anything" }, { sessionID: "ses_self" })
        assert.ok(
          broken.content.startsWith("WARNING: session-registry-sync degraded (registry-unreadable, since "),
          `missing banner: ${broken.content}`,
        )
        assert.ok(broken.content.includes(path), "result must name the registry path")
        assert.ok(broken.content.includes(REGISTRY_REMEDIATION), "result must carry the remediation")
        assert.ok(!broken.content.includes(MARKER), "result must not echo file content")
        const bannerEnd = broken.content.indexOf("\n\n")
        assert.ok(bannerEnd > 0, "banner must be followed by a blank line")
        const banner = broken.content.slice(0, bannerEnd)
        assert.equal(banner.split("\n").length, 1, "one banner line per active condition")
        const sinceIso = /since (\S+)\):/.exec(banner)?.[1] ?? ""
        assert.equal(new Date(sinceIso).toISOString(), sinceIso, "since must be an ISO time")

        const degradedLines = stderrMock.mock.calls
          .map((call) => String(call.arguments[0]))
          .filter((line) => line.startsWith("session-registry-sync: DEGRADED registry-unreadable"))
        assert.equal(degradedLines.length, 1, "default writer must emit exactly one stderr line")

        writeFileSync(path, validRegistryJson())
        const healed = await tool.execute({ name: "anything" }, { sessionID: "ses_self" })
        assert.ok(!healed.content.includes("WARNING"), `banner must clear after repair: ${healed.content}`)
        assert.ok(healed.content.startsWith("No session named"))
      } finally {
        await dispose()
      }
    })
  }

  test("a registry path that cannot be read as a file throws RegistryReadError with the errno code", async () => {
    const path = getRegistryPath()
    mkdirSync(path)
    let caught: unknown
    try {
      await readRegistry()
    } catch (err: unknown) {
      caught = err
    }
    assert.ok(caught instanceof RegistryReadError, `expected RegistryReadError, got ${String(caught)}`)
    assert.equal(caught.name, "RegistryReadError")
    assert.equal(caught.component, "session-registry-sync")
    assert.equal(caught.path, path)
    assert.equal(caught.code, "EISDIR")
    assert.ok(caught.remediation.length > 0)
    assert.ok(caught.message.includes(path))
    assert.ok(caught.message.includes("EISDIR"))
    assert.ok(caught.message.includes(caught.remediation))

    const { deps, stderr, health } = makeHarness()
    assert.equal(await handleSessionEvent(createdEvent("ses_1", "alpha"), deps), null)
    assert.deepEqual(codes(health), ["registry-unreadable"])
    assert.equal(stderr.length, 1)
    assert.ok(stderr[0]?.includes("EISDIR"))
  })

  test("a missing registry is still an empty registry, not a degraded condition", async () => {
    const { deps, stderr, health } = makeHarness()
    const outcome = await handleSessionEvent(createdEvent("ses_1", "alpha"), deps)
    assert.equal(outcome?.action, "created")
    assert.deepEqual(health.snapshot(), [])
    assert.deepEqual(stderr, [])
  })
})

// ---------------------------------------------------------------------------
// Row 01: event stream death
// ---------------------------------------------------------------------------

type EventLike = { type?: unknown; data?: unknown; properties?: unknown }
type Plan = (signal: AbortSignal) => AsyncIterable<EventLike>

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) resolve()
    else signal.addEventListener("abort", () => resolve(), { once: true })
  })
}

/** Throws synchronously from subscribe(). */
const throwOnSubscribe: Plan = () => {
  throw new Error("subscribe refused")
}

/** Stream that fails during iteration. */
const throwDuringIteration: Plan = () =>
  (async function* (): AsyncGenerator<EventLike> {
    throw new Error("stream broke")
  })()

/** Stream that ends cleanly without delivering anything. */
const endCleanly: Plan = () => (async function* (): AsyncGenerator<EventLike> {})()

/** Yields the events, then ends cleanly. */
function yieldThenEnd(...events: EventLike[]): Plan {
  return () =>
    (async function* (): AsyncGenerator<EventLike> {
      for (const e of events) yield e
    })()
}

/** Yields the events, then throws. */
function yieldThenThrow(...events: EventLike[]): Plan {
  return () =>
    (async function* (): AsyncGenerator<EventLike> {
      for (const e of events) yield e
      throw new Error("stream broke after delivery")
    })()
}

/**
 * Yields the events, then (once the loop asks for more, meaning every event
 * has been handled) signals `processed` and parks until abort.
 */
function yieldThenPark(processed: () => void, ...events: EventLike[]): Plan {
  return (signal) =>
    (async function* (): AsyncGenerator<EventLike> {
      for (const e of events) yield e
      processed()
      await aborted(signal)
    })()
}

function fakeEvents(plans: Plan[]): { events: SyncPluginContext["event"]; calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    events: {
      subscribe(options) {
        calls += 1
        const plan = plans[calls - 1]
        if (!plan) throw new Error(`unexpected subscribe call ${calls}`)
        return plan(options?.signal ?? new AbortController().signal)
      },
    },
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const FAST = { maxRetries: 3, retryMs: 0 }

describe("event stream death is recovered or loud", () => {
  test("subscribe throws once, the retry delivers: entry appears, nothing degraded", async () => {
    const { deps, stderr, health, logs } = makeHarness()
    const done = deferred()
    const fake = fakeEvents([throwOnSubscribe, yieldThenPark(done.resolve, createdEvent("ses_a", "alpha"))])
    const controller = new AbortController()
    const loop = runEventLoop(fake.events, deps, controller.signal, FAST)
    await Promise.race([done.promise, loop])
    controller.abort()
    await loop

    assert.equal(fake.calls(), 2)
    assert.equal((await readRegistry()).sessions.ses_a?.name, "alpha")
    assert.deepEqual(health.snapshot(), [])
    assert.deepEqual(stderr, [])
    const fails = logs.filter((l) => l.event === "event:stream-fail")
    assert.equal(fails.length, 1)
    assert.equal(fails[0]?.fields.attempt, 1)
    assert.equal(fails[0]?.fields.cleanEnd, false)
  })

  test("clean stream end twice is a failure: resubscribed until a stream delivers", async () => {
    const { deps, stderr, health, logs } = makeHarness()
    const done = deferred()
    const fake = fakeEvents([endCleanly, endCleanly, yieldThenPark(done.resolve, createdEvent("ses_b", "beta"))])
    const controller = new AbortController()
    const loop = runEventLoop(fake.events, deps, controller.signal, FAST)
    await Promise.race([done.promise, loop])
    controller.abort()
    await loop

    assert.equal(fake.calls(), 3)
    assert.equal((await readRegistry()).sessions.ses_b?.name, "beta")
    assert.deepEqual(health.snapshot(), [])
    assert.deepEqual(stderr, [])
    const fails = logs.filter((l) => l.event === "event:stream-fail")
    assert.deepEqual(
      fails.map((f) => [f.fields.attempt, f.fields.cleanEnd]),
      [
        [1, true],
        [2, true],
      ],
    )
  })

  test("every attempt failing: exactly maxRetries+1 subscribes, then event-stream-dead through all channels", async () => {
    const { deps, stderr, health, logs } = makeHarness()
    const fake = fakeEvents([throwOnSubscribe, throwDuringIteration, endCleanly])
    const controller = new AbortController()
    await runEventLoop(fake.events, deps, controller.signal, { maxRetries: 2, retryMs: 1 })

    assert.equal(fake.calls(), 3, "no subscribe call after the stream is declared dead")
    assert.deepEqual(codes(health), ["event-stream-dead"])
    assert.equal(stderr.length, 1)
    assert.ok(
      stderr[0]?.startsWith("session-registry-sync: DEGRADED event-stream-dead: "),
      `unexpected stderr line: ${stderr[0]}`,
    )
    assert.ok(stderr[0]?.includes("restart"), "detail must tell the operator to restart the opencode session")

    const fails = logs.filter((l) => l.event === "event:stream-fail")
    assert.deepEqual(
      fails.map((f) => [f.fields.attempt, f.fields.cleanEnd]),
      [
        [1, false],
        [2, false],
        [3, true],
      ],
    )
    assert.deepEqual(
      fails.map((f) => f.fields.retryInMs),
      [1, 2, undefined],
      "backoff is retryMs * attempt, none after exhaustion",
    )
    assert.equal(logs.filter((l) => l.event === "event:stream-dead").length, 1)

    const tool = createFindSessionTool(deps)
    const result = await tool.execute({ name: "missing-name" }, { sessionID: "ses_self" })
    assert.ok(
      result.content.startsWith("WARNING: session-registry-sync degraded (event-stream-dead, since "),
      `banner missing: ${result.content}`,
    )
    assert.ok(result.content.includes("\n\nNo session named"), "banner is followed by a blank line")
  })

  test("maxRetries 0: the first failure is immediately fatal", async () => {
    const { deps, health } = makeHarness()
    const fake = fakeEvents([throwOnSubscribe])
    await runEventLoop(fake.events, deps, new AbortController().signal, { maxRetries: 0, retryMs: 0 })
    assert.equal(fake.calls(), 1)
    assert.deepEqual(codes(health), ["event-stream-dead"])
  })

  test("abort while the stream is parked ends the loop quietly", async () => {
    const { deps, stderr, health, logs } = makeHarness()
    const started = deferred()
    const fake = fakeEvents([
      (signal) =>
        (async function* (): AsyncGenerator<EventLike> {
          started.resolve()
          await aborted(signal)
        })(),
    ])
    const controller = new AbortController()
    const loop = runEventLoop(fake.events, deps, controller.signal, FAST)
    await started.promise
    controller.abort()
    await loop

    assert.equal(fake.calls(), 1)
    assert.deepEqual(health.snapshot(), [])
    assert.deepEqual(stderr, [])
    assert.deepEqual(logs, [])
  })

  test("abort during the retry delay ends the loop quietly without resubscribing", async () => {
    const controller = new AbortController()
    const { deps, stderr, health, logs } = makeHarness((record) => {
      if (record.event === "event:stream-fail") controller.abort()
    })
    const fake = fakeEvents([throwOnSubscribe])
    await runEventLoop(fake.events, deps, controller.signal, { maxRetries: 3, retryMs: 60_000 })

    assert.equal(fake.calls(), 1)
    assert.deepEqual(health.snapshot(), [])
    assert.deepEqual(stderr, [])
    assert.equal(logs.filter((l) => l.event === "event:stream-dead").length, 0)
  })

  test("abort before the loop starts never subscribes", async () => {
    const { deps, stderr, health } = makeHarness()
    const fake = fakeEvents([])
    const controller = new AbortController()
    controller.abort()
    await runEventLoop(fake.events, deps, controller.signal, FAST)
    assert.equal(fake.calls(), 0)
    assert.deepEqual(health.snapshot(), [])
    assert.deepEqual(stderr, [])
  })

  test("a delivered event resets the consecutive-failure counter", async () => {
    const { deps, stderr, health, logs } = makeHarness()
    const done = deferred()
    // maxRetries 1: without the reset the second failure would be fatal.
    const fake = fakeEvents([
      throwOnSubscribe,
      yieldThenThrow(createdEvent("ses_1", "one")),
      yieldThenEnd(createdEvent("ses_2", "two")),
      yieldThenPark(done.resolve, createdEvent("ses_3", "three")),
    ])
    const controller = new AbortController()
    const loop = runEventLoop(fake.events, deps, controller.signal, { maxRetries: 1, retryMs: 0 })
    await Promise.race([done.promise, loop])
    controller.abort()
    await loop

    assert.equal(fake.calls(), 4)
    const sessions = (await readRegistry()).sessions
    assert.deepEqual(
      ["ses_1", "ses_2", "ses_3"].map((id) => sessions[id]?.name),
      ["one", "two", "three"],
    )
    assert.deepEqual(health.snapshot(), [])
    assert.deepEqual(stderr, [])
    assert.deepEqual(
      logs.filter((l) => l.event === "event:stream-fail").map((f) => f.fields.attempt),
      [1, 1, 1],
    )
  })
})

// ---------------------------------------------------------------------------
// Row 03: the logger no longer swallows write failures
// ---------------------------------------------------------------------------

interface Blocker {
  name: string
  block(dir: string): void
  unblock(dir: string): void
}

const BLOCKERS: Blocker[] = [
  {
    name: "state dir path is a regular file",
    block: (dir) => {
      rmSync(dir, { recursive: true, force: true })
      writeFileSync(dir, "not a directory")
    },
    unblock: (dir) => rmSync(dir, { recursive: true, force: true }),
  },
  {
    name: "log file path is a directory",
    block: (dir) => {
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(join(dir, LOG_FILENAME), { recursive: true })
    },
    unblock: (dir) => rmSync(join(dir, LOG_FILENAME), { recursive: true, force: true }),
  },
]

describe("logger failures are loud", () => {
  for (const blocker of BLOCKERS) {
    test(`sink is invoked per failed write with the log path and cause: ${blocker.name}`, async () => {
      const dir = join(stateDir, "logstate")
      blocker.block(dir)
      const failures: Array<{ err: unknown; path: string }> = []
      const log = createLogger(dir, {
        onFailure: (err, path) => {
          failures.push({ err, path })
        },
      })
      log("first")
      log("second")
      await log.idle()

      assert.equal(failures.length, 2)
      for (const f of failures) {
        assert.equal(f.path, join(dir, LOG_FILENAME))
        const code = (f.err as { code?: unknown }).code
        assert.equal(typeof code, "string", `expected an errno code, got ${String(f.err)}`)
      }
    })

    test(`stderr and health: one line per failure streak, cleared by a success, re-reported later: ${blocker.name}`, async () => {
      const dir = join(stateDir, "logstate")
      const { deps, stderr, health } = makeHarness()
      const logPath = join(dir, LOG_FILENAME)
      blocker.block(dir)
      const log = createLogger(dir, createLogSink(deps))

      log("first")
      log("second")
      await log.idle()
      assert.deepEqual(codes(health), ["log-sink-failed"])
      assert.equal(stderr.length, 1, `two failures in one streak must produce one line: ${JSON.stringify(stderr)}`)
      assert.ok(stderr[0]?.startsWith("session-registry-sync: DEGRADED log-sink-failed: "))
      assert.ok(stderr[0]?.includes(logPath), "detail must name the log path")
      assert.ok(stderr[0]?.includes("diagnostics are being lost"))
      assert.ok(stderr[0]?.includes("permissions"), "detail must carry the remediation")

      blocker.unblock(dir)
      log("third", { marker: "recovered" })
      await log.idle()
      assert.deepEqual(health.snapshot(), [], "a successful append clears the condition")
      const lines = readFileSync(logPath, "utf8").trim().split("\n")
      assert.equal(lines.length, 1)
      assert.equal(JSON.parse(lines[0] ?? "").event, "third")
      assert.equal(stderr.length, 1)

      blocker.block(dir)
      log("fourth")
      await log.idle()
      assert.deepEqual(codes(health), ["log-sink-failed"])
      assert.equal(stderr.length, 2, "a new failure streak is reported again")
    })
  }

  test("the logger never throws into the host and appends lines in call order", async () => {
    const dir = join(stateDir, "ordered")
    const { deps } = makeHarness()
    const log = createLogger(dir, createLogSink(deps))
    for (const n of ["a", "b", "c", "d"]) log(n)
    await log.idle()
    const events = readFileSync(join(dir, LOG_FILENAME), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).event)
    assert.deepEqual(events, ["a", "b", "c", "d"])
  })
})

// ---------------------------------------------------------------------------
// Knobs and setup() wiring
// ---------------------------------------------------------------------------

function parkedCtx(captured?: { tool?: SyncToolDefinition }): SyncPluginContext {
  return {
    session: {
      prompt: async () => undefined,
      context: async () => [],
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
          if (signal) await aborted(signal)
        })()
      },
    },
  }
}

async function setupPlugin(
  ctx?: SyncPluginContext,
): Promise<{ tool: SyncToolDefinition; dispose: () => Promise<void> }> {
  const captured: { tool?: SyncToolDefinition } = {}
  const dispose = await plugin.setup(ctx ?? parkedCtx(captured))
  if (!captured.tool) throw new Error("find_session tool was not registered")
  return { tool: captured.tool, dispose }
}

describe("stream knobs", () => {
  test("defaults are 5 retries and 1000 ms", () => {
    assert.equal(streamMaxRetries({}), 5)
    assert.equal(streamRetryMs({}), 1000)
  })

  test("zero is accepted for both knobs", () => {
    assert.equal(streamMaxRetries({ [MAX_RETRIES_VAR]: "0" }), 0)
    assert.equal(streamRetryMs({ [RETRY_MS_VAR]: "0" }), 0)
  })

  for (const variable of [MAX_RETRIES_VAR, RETRY_MS_VAR]) {
    for (const bad of ["abc", "-1", "1.5", "1e3", "NaN"]) {
      test(`setup rejects ${variable}=${JSON.stringify(bad)} with ConfigError`, async () => {
        process.env[variable] = bad
        await assert.rejects(plugin.setup(parkedCtx()), (err: unknown) => {
          assert.ok(err instanceof ConfigError, `expected ConfigError, got ${String(err)}`)
          assert.equal(err.variable, variable)
          assert.equal(err.value, bad)
          return true
        })
      })
    }

    for (const good of ["0", "3", " 7 "]) {
      test(`setup accepts ${variable}=${JSON.stringify(good)}`, async () => {
        process.env[variable] = good
        const dispose = await plugin.setup(parkedCtx())
        await dispose()
      })
    }
  }

  test("setup wires the knobs into the loop: dead after maxRetries+1 subscribes, banner on find_session", async () => {
    process.env[MAX_RETRIES_VAR] = "1"
    process.env[RETRY_MS_VAR] = "0"
    let calls = 0
    const captured: { tool?: SyncToolDefinition } = {}
    const ctx = parkedCtx(captured)
    const failingCtx: SyncPluginContext = {
      ...ctx,
      event: {
        subscribe() {
          calls += 1
          throw new Error("always failing stream")
        },
      },
    }
    const stderrMock = mock.method(process.stderr, "write", (_chunk: unknown) => true)
    const dispose = await plugin.setup(failingCtx)
    try {
      const deadLines = (): string[] =>
        stderrMock.mock.calls
          .map((c) => String(c.arguments[0]))
          .filter((l) => l.startsWith("session-registry-sync: DEGRADED event-stream-dead"))
      await yieldUntil(() => deadLines().length > 0, "event-stream-dead stderr line")
      assert.equal(calls, 2)
      assert.equal(deadLines().length, 1)
      const result = await captured.tool?.execute({ name: "x" }, { sessionID: "ses_self" })
      assert.ok(result?.content.startsWith("WARNING: session-registry-sync degraded (event-stream-dead, since "))
    } finally {
      await dispose()
    }
  })

  test("setup wires the log sink: an unwritable state dir yields one log-sink-failed line and a banner", async () => {
    const blocked = join(stateDir, "blocked")
    writeFileSync(blocked, "not a directory")
    process.env.SESSION_REGISTRY_SYNC_STATE_DIR = blocked
    const stderrMock = mock.method(process.stderr, "write", (_chunk: unknown) => true)
    const captured: { tool?: SyncToolDefinition } = {}
    const dispose = await plugin.setup(parkedCtx(captured))
    try {
      const sinkLines = (): string[] =>
        stderrMock.mock.calls
          .map((c) => String(c.arguments[0]))
          .filter((l) => l.startsWith("session-registry-sync: DEGRADED log-sink-failed"))
      await yieldUntil(() => sinkLines().length > 0, "log-sink-failed stderr line")
      const result = await captured.tool?.execute({ name: "x" }, { sessionID: "ses_self" })
      assert.ok(result?.content.includes("log-sink-failed"), `banner must list log-sink-failed: ${result?.content}`)
      assert.equal(sinkLines().length, 1, "the failure streak must be reported once")
    } finally {
      await dispose()
    }
  })
})

describe("graceful shutdown", () => {
  test("dispose flushes every queued log line before resolving", async () => {
    const dispose = await plugin.setup(parkedCtx())
    await dispose()
    const events = readFileSync(join(stateDir, LOG_FILENAME), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).event)
    assert.ok(events.includes("plugin:init"), `missing plugin:init in ${JSON.stringify(events)}`)
    assert.equal(events[events.length - 1], "plugin:dispose")
  })
})
