/**
 * Auto-title and session-enrichment failure tests.
 *
 * - A describeSession failure during registration must not register a hollow
 *   entry: the event fails with a typed SessionDescribeError (`sync:fail`),
 *   the `session-describe-failed` condition goes through the loud channels,
 *   and a later event with a working lookup registers the session and clears
 *   it.
 * - Auto-title is a bounded per-session retry budget
 *   (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS): failed claims are retried
 *   on later update events; exhaustion is logged once and reported as the
 *   `autotitle-failed` condition; a successful claim clears it.
 *
 * Isolation: every test uses a fresh temp state dir
 * (SESSION_REGISTRY_SYNC_STATE_DIR, restored afterwards); stderr is captured
 * through an injected writer or by mocking process.stderr.write for the
 * setup() wiring tests. No sleeps: the event loop is driven by awaiting
 * handleSessionEvent or by a deferred resolved when the stream is consumed.
 */

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, mock, test } from "node:test"

import plugin, {
  ConfigError,
  SessionDescribeError,
  SyncHealth,
  autoTitleMaxAttempts,
  createFindSessionTool,
  deriveAutoTitle,
  getRegistryPath,
  handleSessionEvent,
  readIntegerEnv,
  readRegistry,
  type SyncDeps,
  type SyncPluginContext,
  type SyncToolDefinition,
} from "../src/index.js"

const MARKER = "SRS_HOST_ERROR_MARKER_c41e"
const LOG_FILENAME = "session-registry-sync.log"
const MAX_ATTEMPTS_VAR = "SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS"
const DEFAULT_MAX_ATTEMPTS = 3
const READY_TIMEOUT_VAR = "SESSION_REGISTRY_SYNC_TEST_READY_TIMEOUT_MS"
const READY_TIMEOUT_DEFAULT_MS = 10_000
const DESCRIBE_CONDITION = "session-describe-failed"
const AUTOTITLE_CONDITION = "autotitle-failed"

let savedEnv: NodeJS.ProcessEnv = {}
let stateDir = ""

beforeEach(() => {
  savedEnv = { ...process.env }
  stateDir = mkdtempSync(join(tmpdir(), "srs-title-"))
  process.env.SESSION_REGISTRY_SYNC_STATE_DIR = stateDir
})

afterEach(() => {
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

function makeHarness(maxAttempts = DEFAULT_MAX_ATTEMPTS): Harness {
  const stderr: string[] = []
  const logs: LogRecord[] = []
  const health = new SyncHealth()
  const deps: SyncDeps = {
    daemonId: "title-test-daemon",
    deviceName: "title-test-device",
    log: (event, fields) => {
      logs.push({ event, fields: fields ?? {} })
    },
    heartbeat: 60 * 60 * 1000,
    health,
    stderr: (line) => {
      stderr.push(line)
    },
    titleAttempts: new Map<string, number>(),
    titleMaxAttempts: maxAttempts,
  }
  return { deps, stderr, logs, health }
}

function codes(health: SyncHealth): string[] {
  return health.snapshot().map((c) => c.code)
}

function logsOf(logs: LogRecord[], event: string): LogRecord[] {
  return logs.filter((l) => l.event === event)
}

function hostText(h: Harness): string {
  return JSON.stringify(h.logs) + h.stderr.join("\n")
}

const DIRECTORY = "/Users/dev/demo-project"

/** Update event carrying directory/projectId but no title (an untitled live session). */
function untitledUpdate(sessionId: string): Record<string, unknown> {
  return {
    type: "session.updated",
    data: { sessionID: sessionId, projectID: "proj_test", location: { directory: DIRECTORY } },
  }
}

function untitledCreated(sessionId: string): Record<string, unknown> {
  return {
    type: "session.created",
    data: { sessionID: sessionId, projectID: "proj_test", location: { directory: DIRECTORY } },
  }
}

/** Partial wire event (rename shape): carries neither directory nor projectId nor title. */
function bareRenamed(sessionId: string): Record<string, unknown> {
  return { type: "session.renamed", data: { sessionID: sessionId } }
}

function readRegistryText(): string {
  return readFileSync(getRegistryPath(), "utf8")
}

async function awaitReady(ready: Promise<void>, what: string): Promise<void> {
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

// ---------------------------------------------------------------------------
// Row 10: enrichment failures must not register hollow entries
// ---------------------------------------------------------------------------

describe("session enrichment failure (describeSession throws)", () => {
  const EVENTS: ReadonlyArray<{ name: string; event: (id: string) => Record<string, unknown> }> = [
    { name: "updated (rename shape)", event: bareRenamed },
    {
      name: "created (no directory/projectId/title)",
      event: (id) => ({ type: "session.created", data: { sessionID: id } }),
    },
  ]

  for (const kind of EVENTS) {
    test(`${kind.name}: no registry entry, typed sync:fail, host text never logged, one stderr line`, async () => {
      const h = makeHarness()
      const seed = JSON.stringify(
        {
          version: 1,
          sessions: {
            ses_other: {
              sessionId: "ses_other",
              name: "other",
              summary: "other",
              directory: "/o",
              projectId: "po",
              registeredAt: 1,
              updatedAt: Date.now(),
            },
          },
        },
        null,
        2,
      )
      writeFileSync(getRegistryPath(), seed, "utf8")
      let describes = 0
      h.deps.describeSession = async () => {
        describes += 1
        throw new Error(`host lookup exploded ${MARKER}`)
      }

      for (let round = 0; round < 3; round += 1) {
        const outcome = await handleSessionEvent(kind.event("ses_hollow"), h.deps)
        assert.equal(outcome, null)
      }

      assert.equal(describes, 3)
      assert.equal(readRegistryText(), seed, "registry bytes must be unchanged: no hollow entry")
      assert.deepEqual(Object.keys((await readRegistry()).sessions), ["ses_other"])
      const failures = logsOf(h.logs, "sync:fail")
      assert.equal(failures.length, 3)
      assert.equal(failures[0]?.fields.error, "SessionDescribeError")
      assert.equal(failures[0]?.fields.component, "session-registry-sync")
      assert.equal(failures[0]?.fields.sessionId, "ses_hollow")
      assert.equal(failures[0]?.fields.cause, "Error")
      assert.equal(typeof failures[0]?.fields.remediation, "string")
      assert.equal(logsOf(h.logs, "describe:fail").length, 0)
      assert.equal(hostText(h).includes(MARKER), false, "raw host error text must appear nowhere")
      assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])
      assert.equal(h.stderr.length, 1)
      assert.ok(h.stderr[0]?.startsWith(`session-registry-sync: DEGRADED ${DESCRIBE_CONDITION}: `))
      assert.ok(h.stderr[0]?.includes("ses_hollow"))
    })
  }

  test("a later update event with a working lookup registers the real fields and clears the condition", async () => {
    const h = makeHarness()
    let healthy = false
    h.deps.describeSession = async () => {
      if (!healthy) throw new Error(`host lookup exploded ${MARKER}`)
      return { title: "live-title", directory: "/real/dir", projectId: "proj_real" }
    }

    assert.equal(await handleSessionEvent(bareRenamed("ses_heal"), h.deps), null)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    healthy = true
    const outcome = await handleSessionEvent(bareRenamed("ses_heal"), h.deps)

    assert.equal(outcome?.action, "created")
    const entry = (await readRegistry()).sessions.ses_heal
    assert.equal(entry?.directory, "/real/dir")
    assert.equal(entry?.projectId, "proj_real")
    assert.equal(entry?.name, "live-title")
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.stderr.length, 1)
  })

  test("the condition shows in the find_session banner without the host text", async () => {
    const h = makeHarness()
    h.deps.describeSession = async () => {
      throw new Error(`host lookup exploded ${MARKER}`)
    }
    await handleSessionEvent(bareRenamed("ses_banner"), h.deps)

    const tool = createFindSessionTool(h.deps)
    const result = await tool.execute({ name: "nobody" }, { sessionID: "ses_self" })

    assert.ok(result.content.startsWith(`WARNING: session-registry-sync degraded (${DESCRIBE_CONDITION}, since `))
    assert.equal(result.content.includes(MARKER), false)
  })

  test("an event that carries every field never calls describeSession", async () => {
    const h = makeHarness()
    let describes = 0
    h.deps.describeSession = async () => {
      describes += 1
      return {}
    }

    const outcome = await handleSessionEvent(
      {
        type: "session.created",
        data: { sessionID: "ses_full", title: "full", projectID: "p", location: { directory: "/d" } },
      },
      h.deps,
    )

    assert.equal(outcome?.action, "created")
    assert.equal(describes, 0)
  })

  test("SessionDescribeError carries component, session id, cause token and remediation, never the host message", () => {
    const err = new SessionDescribeError("ses_x", new Error(`boom ${MARKER}`))
    assert.equal(err.name, "SessionDescribeError")
    assert.equal(err.component, "session-registry-sync")
    assert.equal(err.sessionId, "ses_x")
    assert.equal(err.cause, "Error")
    assert.ok(err.message.includes("ses_x"))
    assert.ok(err.message.includes(err.remediation))
    assert.equal(err.message.includes(MARKER), false)
    const hostile = new SessionDescribeError("ses_y\nforged", Object.assign(new Error("x"), { name: "bad name\nline" }))
    assert.equal(hostile.cause, "unknown")
    assert.equal(hostile.message.includes("\n"), false)
  })
})

// ---------------------------------------------------------------------------
// Row 05: bounded auto-title retry budget
// ---------------------------------------------------------------------------

describe("auto-title retry budget", () => {
  test("claim fails twice then succeeds: unnamed entry, retried on later events, named on the third, counter deleted", async () => {
    const h = makeHarness()
    let claims = 0
    h.deps.claimSessionTitle = async (_id, candidate) => {
      claims += 1
      if (claims <= 2) throw new Error(`claim exploded ${MARKER}`)
      return candidate
    }
    const expected = deriveAutoTitle(DIRECTORY, "ses_retry")

    const first = await handleSessionEvent(untitledCreated("ses_retry"), h.deps)
    assert.equal(first?.action, "created")
    assert.equal(first?.name, undefined)
    assert.equal((await readRegistry()).sessions.ses_retry?.name, undefined)
    assert.equal(h.deps.titleAttempts?.get("ses_retry"), 1)

    await handleSessionEvent(untitledUpdate("ses_retry"), h.deps)
    assert.equal((await readRegistry()).sessions.ses_retry?.name, undefined)
    assert.equal(h.deps.titleAttempts?.get("ses_retry"), 2)

    const third = await handleSessionEvent(untitledUpdate("ses_retry"), h.deps)
    assert.equal(third?.action, "renamed")
    assert.equal((await readRegistry()).sessions.ses_retry?.name, expected)

    assert.equal(claims, 3)
    assert.equal(h.deps.titleAttempts?.has("ses_retry"), false)
    const failures = logsOf(h.logs, "autotitle:fail")
    assert.deepEqual(
      failures.map((f) => f.fields.attempt),
      [1, 2],
    )
    assert.equal(failures[0]?.fields.error, "AutoTitleError")
    assert.equal(failures[0]?.fields.sessionId, "ses_retry")
    assert.equal(logsOf(h.logs, "autotitle:ok").length, 1)
    assert.equal(logsOf(h.logs, "autotitle:exhausted").length, 0)
    assert.equal(hostText(h).includes(MARKER), false)
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.stderr.length, 0)

    // The session is now named: later events do not claim again.
    await handleSessionEvent(untitledUpdate("ses_retry"), h.deps)
    assert.equal(claims, 3)
  })

  test("claim always fails with a budget of 2: exactly 2 claims, exhausted once, one stderr line, banner", async () => {
    const h = makeHarness(2)
    let claims = 0
    h.deps.claimSessionTitle = async () => {
      claims += 1
      throw new Error(`claim exploded ${MARKER}`)
    }

    await handleSessionEvent(untitledCreated("ses_dead"), h.deps)
    for (let i = 0; i < 6; i += 1) await handleSessionEvent(untitledUpdate("ses_dead"), h.deps)

    assert.equal(claims, 2)
    const exhausted = logsOf(h.logs, "autotitle:exhausted")
    assert.equal(exhausted.length, 1)
    assert.deepEqual(exhausted[0]?.fields, { sessionId: "ses_dead", attempts: 2 })
    assert.equal(logsOf(h.logs, "autotitle:fail").length, 2)
    assert.equal(h.deps.titleAttempts?.get("ses_dead"), 2, "exhausted entries stay so the budget is not re-spent")
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])
    assert.equal(h.stderr.length, 1)
    assert.ok(h.stderr[0]?.startsWith(`session-registry-sync: DEGRADED ${AUTOTITLE_CONDITION}: `))
    assert.ok(h.stderr[0]?.includes("ses_dead"))
    assert.ok(h.stderr[0]?.includes("find_session"))
    assert.equal(hostText(h).includes(MARKER), false)
    assert.equal((await readRegistry()).sessions.ses_dead?.name, undefined)

    const tool = createFindSessionTool(h.deps)
    const result = await tool.execute({ name: "nobody" }, { sessionID: "ses_self" })
    assert.ok(result.content.startsWith(`WARNING: session-registry-sync degraded (${AUTOTITLE_CONDITION}, since `))
    assert.equal(result.content.includes(MARKER), false)
  })

  test("a later successful auto-title of another session clears the condition", async () => {
    const h = makeHarness(1)
    h.deps.claimSessionTitle = async (id, candidate) => {
      if (id === "ses_bad") throw new Error(`claim exploded ${MARKER}`)
      return candidate
    }

    await handleSessionEvent(untitledCreated("ses_bad"), h.deps)
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])

    const outcome = await handleSessionEvent(untitledCreated("ses_good"), h.deps)

    assert.equal(outcome?.name, deriveAutoTitle(DIRECTORY, "ses_good"))
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.stderr.length, 1)
  })

  test("a manual rename wins over a failed auto-title and the budget is not spent further", async () => {
    const h = makeHarness()
    let claims = 0
    h.deps.claimSessionTitle = async () => {
      claims += 1
      throw new Error(`claim exploded ${MARKER}`)
    }
    await handleSessionEvent(untitledCreated("ses_manual"), h.deps)

    const renamed = await handleSessionEvent(
      { type: "session.renamed", data: { sessionID: "ses_manual", title: "my-name" } },
      h.deps,
    )

    assert.equal(renamed?.action, "renamed")
    assert.equal((await readRegistry()).sessions.ses_manual?.name, "my-name")
    assert.equal(claims, 1)
    await handleSessionEvent(untitledUpdate("ses_manual"), h.deps)
    assert.equal(claims, 1)
  })

  test("a titled session never calls claimSessionTitle or describeSession", async () => {
    const h = makeHarness()
    let claims = 0
    let describes = 0
    h.deps.claimSessionTitle = async (_id, candidate) => {
      claims += 1
      return candidate
    }
    h.deps.describeSession = async () => {
      describes += 1
      return {}
    }

    await handleSessionEvent(
      {
        type: "session.created",
        data: { sessionID: "ses_titled", title: "titled", projectID: "p", location: { directory: "/d" } },
      },
      h.deps,
    )
    await handleSessionEvent(
      {
        type: "session.updated",
        data: { sessionID: "ses_titled", title: "titled", projectID: "p", location: { directory: "/d" } },
      },
      h.deps,
    )

    assert.equal(claims, 0)
    assert.equal(describes, 0)
    assert.equal(h.deps.titleAttempts?.size, 0)
  })
})

// ---------------------------------------------------------------------------
// Knob and setup() wiring
// ---------------------------------------------------------------------------

function parkedCtx(
  captured?: { tool?: SyncToolDefinition },
  session: Partial<SyncPluginContext["session"]> = {},
  events: ReadonlyArray<Record<string, unknown>> = [],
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
        return (async function* () {
          for (const event of events) yield event
          // The consumer pulls the next item only after it finished the previous event.
          onDrained?.()
          if (signal && !signal.aborted) {
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
          }
        })()
      },
    },
  }
}

describe("SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS", () => {
  test("default is 3; 1 is accepted; 0 and non-integers are rejected with ConfigError", () => {
    assert.equal(autoTitleMaxAttempts({}), DEFAULT_MAX_ATTEMPTS)
    assert.equal(autoTitleMaxAttempts({ [MAX_ATTEMPTS_VAR]: "1" }), 1)
    assert.equal(autoTitleMaxAttempts({ [MAX_ATTEMPTS_VAR]: " 7 " }), 7)
    for (const bad of ["0", "-1", "1.5", "abc", "1e3", "NaN"]) {
      assert.throws(
        () => autoTitleMaxAttempts({ [MAX_ATTEMPTS_VAR]: bad }),
        (err: unknown) => err instanceof ConfigError && err.variable === MAX_ATTEMPTS_VAR && err.value === bad,
      )
    }
  })

  for (const bad of ["0", "abc", "-2", "1.5"]) {
    test(`setup rejects ${MAX_ATTEMPTS_VAR}=${JSON.stringify(bad)} with ConfigError`, async () => {
      process.env[MAX_ATTEMPTS_VAR] = bad
      await assert.rejects(plugin.setup(parkedCtx()), (err: unknown) => {
        assert.ok(err instanceof ConfigError, `expected ConfigError, got ${String(err)}`)
        assert.equal(err.variable, MAX_ATTEMPTS_VAR)
        assert.equal(err.value, bad)
        return true
      })
    })
  }

  test("setup accepts 1", async () => {
    process.env[MAX_ATTEMPTS_VAR] = "1"
    const dispose = await plugin.setup(parkedCtx())
    await dispose()
  })

  test("setup wires the budget: a failing session.update is attempted exactly the configured number of times", async () => {
    process.env[MAX_ATTEMPTS_VAR] = "2"
    const stderrLines: string[] = []
    mock.method(process.stderr, "write", (chunk: unknown) => {
      const text = String(chunk)
      if (text.startsWith("session-registry-sync: DEGRADED")) stderrLines.push(text)
      return true
    })
    let updates = 0
    const drained: { resolve?: () => void; promise?: Promise<void> } = {}
    drained.promise = new Promise<void>((resolve) => {
      drained.resolve = resolve
    })
    const events = Array.from({ length: 6 }, () => untitledUpdate("ses_wired"))
    const captured: { tool?: SyncToolDefinition } = {}
    const ctx = parkedCtx(
      captured,
      {
        get: async () => ({ title: "" }),
        update: async () => {
          updates += 1
          throw new Error(`update exploded ${MARKER}`)
        },
      },
      events,
      () => drained.resolve?.(),
    )

    const dispose = await plugin.setup(ctx)
    try {
      await awaitReady(drained.promise, "event stream drained")
      const result = await captured.tool?.execute({ name: "x" }, { sessionID: "ses_self" })
      assert.ok(result?.content.startsWith(`WARNING: session-registry-sync degraded (${AUTOTITLE_CONDITION}, since `))
    } finally {
      await dispose()
    }

    assert.equal(updates, 2)
    assert.equal(stderrLines.length, 1)
    const logText = readFileSync(join(stateDir, LOG_FILENAME), "utf8")
    assert.equal(logText.includes(MARKER), false)
    assert.equal(logText.split("\n").filter((l) => l.includes('"autotitle:exhausted"')).length, 1)
  })

  test("a host without session.get/update keeps the single autotitle:unavailable log", async () => {
    const dispose = await plugin.setup(parkedCtx())
    await dispose()

    const lines = readFileSync(join(stateDir, LOG_FILENAME), "utf8").trim().split("\n")
    const unavailable = lines.filter((l) => (JSON.parse(l) as { event: string }).event === "autotitle:unavailable")
    assert.equal(unavailable.length, 1)
  })
})
