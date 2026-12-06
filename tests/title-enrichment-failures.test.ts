/**
 * Auto-title and session-enrichment failure tests.
 *
 * - A failed host lookup (describe) fails the event with SessionDescribeError
 *   (`sync:fail`, `session-describe-failed` through the loud channels) only
 *   when registering would create a hollow entry: a NEW session (no registry
 *   entry) whose event lacks directory or projectId. In every other case
 *   (an existing entry, or an event that carries directory and projectId) the
 *   failure is logged once as `describe:lookup-failed`, no condition is
 *   raised, and the event proceeds with its own fields, so a title-bearing
 *   update is never lost. The skipped registration is logged once per session
 *   until it recovers; failed lookups are counted per session and the host is
 *   no longer asked once the count reaches the budget
 *   (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS; `describe:exhausted`).
 * - A session leaves the `session-describe-failed` set when its lookup
 *   completes, when it is registered (any successful registry write for it),
 *   when an event leaves it with a title (rename, or a title from the live
 *   lookup), when it is found named, and when it is deleted; the condition
 *   clears only when the set is empty.
 * - Auto-title is a bounded per-session budget
 *   (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS): attempts are made on
 *   session.created AND session.updated/renamed events while the session has
 *   no name, failed claims are counted across both and retried until the
 *   budget is spent, and the spending attempt logs `autotitle:exhausted` once
 *   and adds the session to the `autotitle-failed` set. Once the budget is
 *   spent no claim is made again; the condition clears when the last
 *   exhausted session is renamed with a title, found named, or deleted.
 * - Session ids outside the allowlist get no counters or sets; host titles
 *   written to a log field are escaped and capped.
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
  AutoTitleError,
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
  type RegistryEntry,
  type SyncDeps,
  type SyncPluginContext,
  type SyncToolDefinition,
} from "../src/index.js"

const MARKER = "SRS_HOST_ERROR_MARKER_c41e"
const LOG_FILENAME = "session-registry-sync.log"
const MAX_ATTEMPTS_VAR = "SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS"
const DEFAULT_MAX_ATTEMPTS = 3
/** Lookup-failure budget used by the pure-core harness (the production knob defaults to the same value). */
const DESCRIBE_BUDGET = 3
const READY_TIMEOUT_VAR = "SESSION_REGISTRY_SYNC_TEST_READY_TIMEOUT_MS"
const READY_TIMEOUT_DEFAULT_MS = 10_000
const DESCRIBE_CONDITION = "session-describe-failed"
const AUTOTITLE_CONDITION = "autotitle-failed"
/** Chars of the session id kept in a derived auto-title (an existing, bounded format). */
const AUTO_TITLE_ID_CHARS = 8
/** Mirrors the production cap on a host title written to a log field. */
const LOG_TITLE_MAX_CHARS = 200
const SESSION_ID_PLACEHOLDER = "invalid-session-id"
/** A session id a hostile host could return: quote, newline and far beyond any sane length. */
const HOSTILE_ID = `x"\ny${"z".repeat(500)}`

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

function makeHarness(): Harness {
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
  }
  return { deps, stderr, logs, health }
}

/** Install the auto-title wiring (attempts map, budget and claim travel together). */
function useClaim(h: Harness, maxAttempts: number, claim: (id: string, candidate: string) => Promise<string>): Map<string, number> {
  const attempts = new Map<string, number>()
  h.deps.autoTitle = { attempts, maxAttempts, claim }
  return attempts
}

/** Seed the registry with unnamed-or-named entries (version 1 shape). */
function seedRegistry(entries: Record<string, Partial<RegistryEntry>>): string {
  const sessions: Record<string, RegistryEntry> = {}
  for (const [id, entry] of Object.entries(entries)) {
    sessions[id] = {
      sessionId: id,
      summary: "",
      directory: "/d",
      projectId: "p",
      registeredAt: 1,
      updatedAt: Date.now(),
      ...entry,
    }
  }
  const text = JSON.stringify({ version: 1, sessions }, null, 2)
  writeFileSync(getRegistryPath(), text, "utf8")
  return text
}

async function entryOf(sessionId: string): Promise<RegistryEntry | undefined> {
  return (await readRegistry()).sessions[sessionId]
}

function deletedEvent(sessionId: string): Record<string, unknown> {
  return { type: "session.deleted", data: { sessionID: sessionId } }
}

function renamedEvent(sessionId: string, title: string): Record<string, unknown> {
  return { type: "session.renamed", data: { sessionID: sessionId, title } }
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

describe("session enrichment failure (the host lookup throws)", () => {
  const EVENTS: ReadonlyArray<{ name: string; event: (id: string) => Record<string, unknown> }> = [
    { name: "updated (rename shape)", event: bareRenamed },
    {
      name: "created (no directory/projectId/title)",
      event: (id) => ({ type: "session.created", data: { sessionID: id } }),
    },
    { name: "updated (title only, no directory/projectId)", event: (id) => renamedEvent(id, "titled-but-hollow") },
  ]

  for (const kind of EVENTS) {
    test(`${kind.name}: a NEW session is not registered, typed sync:fail, host text never logged, one generic stderr line`, async () => {
      const h = makeHarness()
      const seed = seedRegistry({ ses_other: { name: "other", summary: "other" } })
      let describes = 0
      h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async () => {
        describes += 1
        throw new Error(`host lookup exploded ${MARKER}`)
      } }

      for (let round = 0; round < 3; round += 1) {
        const outcome = await handleSessionEvent(kind.event("ses_hollow"), h.deps)
        assert.equal(outcome, null)
      }

      assert.equal(describes, 3)
      assert.equal(readRegistryText(), seed, "registry bytes must be unchanged: no hollow entry")
      assert.deepEqual(Object.keys((await readRegistry()).sessions), ["ses_other"])
      const failures = logsOf(h.logs, "sync:fail")
      assert.equal(failures.length, 1, "the skipped registration is logged once per session until it recovers")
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
      assert.equal(h.stderr[0]?.includes("ses_hollow"), false, "the condition detail must not embed a session id")
      assert.ok(h.stderr[0]?.includes("sync:fail"), "the detail points at the log lines carrying the ids")
    })
  }

  test("a later update event with a working lookup registers the real fields and clears the condition", async () => {
    const h = makeHarness()
    let healthy = false
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async () => {
      if (!healthy) throw new Error(`host lookup exploded ${MARKER}`)
      return { title: "live-title", directory: "/real/dir", projectId: "proj_real" }
    } }

    assert.equal(await handleSessionEvent(bareRenamed("ses_heal"), h.deps), null)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    healthy = true
    const outcome = await handleSessionEvent(bareRenamed("ses_heal"), h.deps)

    assert.equal(outcome?.action, "created")
    const entry = await entryOf("ses_heal")
    assert.equal(entry?.directory, "/real/dir")
    assert.equal(entry?.projectId, "proj_real")
    assert.equal(entry?.name, "live-title")
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.stderr.length, 1)
  })

  test("another session's successful lookup does not clear the condition; it clears when the last failed session recovers", async () => {
    const h = makeHarness()
    const working = new Set<string>()
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async (id) => {
      if (!working.has(id)) throw new Error(`host lookup exploded ${MARKER}`)
      return { title: `t-${id}`, directory: "/real/dir", projectId: "proj_real" }
    } }
    await handleSessionEvent(bareRenamed("ses_a"), h.deps)
    await handleSessionEvent(bareRenamed("ses_b"), h.deps)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    working.add("ses_c")
    assert.equal((await handleSessionEvent(bareRenamed("ses_c"), h.deps))?.action, "created")
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION], "an unrelated success must not mask failed sessions")

    working.add("ses_b")
    await handleSessionEvent(bareRenamed("ses_b"), h.deps)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION], "ses_a is still failed")

    working.add("ses_a")
    await handleSessionEvent(bareRenamed("ses_a"), h.deps)
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.stderr.length, 1)
  })

  test("deleting the last failed session clears the condition; deleting one of two keeps it", async () => {
    const h = makeHarness()
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async () => {
      throw new Error(`host lookup exploded ${MARKER}`)
    } }
    await handleSessionEvent(bareRenamed("ses_a"), h.deps)
    await handleSessionEvent(bareRenamed("ses_b"), h.deps)

    await handleSessionEvent(deletedEvent("ses_a"), h.deps)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    await handleSessionEvent(deletedEvent("ses_b"), h.deps)
    assert.deepEqual(codes(h.health), [])
  })

  test("the condition shows in the find_session banner without the host text or a session id", async () => {
    const h = makeHarness()
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async () => {
      throw new Error(`host lookup exploded ${MARKER}`)
    } }
    await handleSessionEvent(bareRenamed("ses_banner"), h.deps)

    const tool = createFindSessionTool(h.deps)
    const result = await tool.execute({ name: "nobody" }, { sessionID: "ses_self" })

    assert.ok(result.content.startsWith(`WARNING: session-registry-sync degraded (${DESCRIBE_CONDITION}, since `))
    assert.equal(result.content.includes(MARKER), false)
    assert.equal(result.content.includes("ses_banner"), false)
  })

  test("an event that carries every field never calls the lookup", async () => {
    const h = makeHarness()
    let describes = 0
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async () => {
      describes += 1
      return {}
    } }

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

  test("a complete update event for a session without a named entry never calls the lookup either", async () => {
    const h = makeHarness()
    let describes = 0
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async () => {
      describes += 1
      return {}
    } }

    const outcome = await handleSessionEvent(
      {
        type: "session.updated",
        data: { sessionID: "ses_full", title: "full", projectID: "p", location: { directory: "/d" } },
      },
      h.deps,
    )

    assert.equal(outcome?.action, "created")
    assert.equal(describes, 0)
  })
})

describe("lookup failure that does not lose data (principle: never create a hollow entry, never lose a title)", () => {
  test("a title-bearing rename of an EXISTING entry is applied while the lookup fails; the failure is logged, no condition", async () => {
    const h = makeHarness()
    seedRegistry({ ses_exist: { directory: "/kept/dir", projectId: "kept_proj" } })
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async () => {
      throw new Error(`host lookup exploded ${MARKER}`)
    } }

    const outcome = await handleSessionEvent(renamedEvent("ses_exist", "new-name"), h.deps)

    assert.equal(outcome?.action, "renamed")
    const entry = await entryOf("ses_exist")
    assert.equal(entry?.name, "new-name")
    assert.equal(entry?.directory, "/kept/dir")
    assert.equal(entry?.projectId, "kept_proj")
    const lookup = logsOf(h.logs, "describe:lookup-failed")
    assert.equal(lookup.length, 1)
    assert.equal(lookup[0]?.fields.error, "SessionDescribeError")
    assert.equal(lookup[0]?.fields.sessionId, "ses_exist")
    assert.equal(logsOf(h.logs, "sync:fail").length, 0)
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.stderr.length, 0)
    assert.equal(hostText(h).includes(MARKER), false)
  })

  test("an untitled event for an existing entry is skipped without loss and the lookup failure is logged once per session", async () => {
    const h = makeHarness()
    const seed = seedRegistry({ ses_exist: { directory: "/kept/dir", projectId: "kept_proj", summary: "kept" } })
    let describes = 0
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async () => {
      describes += 1
      throw new Error(`host lookup exploded ${MARKER}`)
    } }

    for (let round = 0; round < 3; round += 1) {
      const outcome = await handleSessionEvent(bareRenamed("ses_exist"), h.deps)
      assert.equal(outcome?.action, "skipped")
    }

    assert.equal(describes, 3)
    assert.equal(logsOf(h.logs, "describe:lookup-failed").length, 1)
    assert.equal(readRegistryText(), seed)
    assert.deepEqual(codes(h.health), [])
  })

  test("a NEW session whose event carries directory and projectId registers (unnamed) while the lookup fails; logged once, no condition", async () => {
    const h = makeHarness()
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async () => {
      throw new Error(`host lookup exploded ${MARKER}`)
    } }

    const first = await handleSessionEvent(untitledCreated("ses_partial"), h.deps)
    await handleSessionEvent(untitledUpdate("ses_partial"), h.deps)

    assert.equal(first?.action, "created")
    const entry = await entryOf("ses_partial")
    assert.equal(entry?.directory, DIRECTORY)
    assert.equal(entry?.projectId, "proj_test")
    assert.equal(entry?.name, undefined)
    assert.equal(logsOf(h.logs, "describe:lookup-failed").length, 1)
    assert.deepEqual(codes(h.health), [])
  })
})

describe("typed errors sanitize host-controlled values", () => {
  test("SessionDescribeError carries component, session id token, cause token and remediation, never the host message", () => {
    const err = new SessionDescribeError("ses_x", new Error(`boom ${MARKER}`))
    assert.equal(err.name, "SessionDescribeError")
    assert.equal(err.component, "session-registry-sync")
    assert.equal(err.sessionId, "ses_x")
    assert.equal(err.cause, "Error")
    assert.ok(err.message.includes("ses_x"))
    assert.ok(err.message.includes(err.remediation))
    assert.equal(err.message.includes(MARKER), false)
    const hostile = new SessionDescribeError(HOSTILE_ID, Object.assign(new Error("x"), { name: "bad name\nline" }))
    assert.equal(hostile.cause, "unknown")
    assert.equal(hostile.sessionId, SESSION_ID_PLACEHOLDER)
    assert.equal(hostile.message.includes("\n"), false)
    assert.equal(hostile.message.includes('"'), false)
    assert.equal(hostile.message.includes("zzzz"), false)
  })

  test("AutoTitleError carries component, session id token, attempt, budget, cause token and remediation, never the host message", () => {
    const err = new AutoTitleError("ses_x", 2, 3, new Error(`boom ${MARKER}`))
    assert.equal(err.name, "AutoTitleError")
    assert.equal(err.component, "session-registry-sync")
    assert.equal(err.sessionId, "ses_x")
    assert.equal(err.attempt, 2)
    assert.equal(err.maxAttempts, 3)
    assert.equal(err.cause, "Error")
    assert.ok(err.message.includes("ses_x"))
    assert.ok(err.message.includes("2 of 3"))
    assert.ok(err.message.includes(err.remediation))
    assert.equal(err.message.includes(MARKER), false)
    const hostile = new AutoTitleError(HOSTILE_ID, 1, 1, Object.assign(new Error("x"), { name: "bad name\nline" }))
    assert.equal(hostile.cause, "unknown")
    assert.equal(hostile.sessionId, SESSION_ID_PLACEHOLDER)
    assert.equal(hostile.message.includes("\n"), false)
    assert.equal(hostile.message.includes('"'), false)
    assert.equal(hostile.message.includes("zzzz"), false)
  })

  test("sync:fail caps a hostile session id for errors that carry no session id of their own", async () => {
    const h = makeHarness()
    writeFileSync(getRegistryPath(), "{ not json", "utf8")

    const outcome = await handleSessionEvent(bareRenamed(HOSTILE_ID), h.deps)

    assert.equal(outcome, null)
    const failures = logsOf(h.logs, "sync:fail")
    assert.equal(failures.length, 1)
    assert.equal(failures[0]?.fields.error, "RegistryCorruptError")
    assert.equal(failures[0]?.fields.sessionId, SESSION_ID_PLACEHOLDER)
    assert.equal(hostText(h).includes("zzzz"), false)
  })

  test("a hostile session id is capped to the placeholder in every log field and loud line", async () => {
    const h = makeHarness()
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async (id) => {
      if (id === HOSTILE_ID) throw new Error(`host lookup exploded ${MARKER}`)
      return {}
    } }
    useClaim(h, 1, async () => {
      throw new Error(`claim exploded ${MARKER}`)
    })

    await handleSessionEvent(bareRenamed(HOSTILE_ID), h.deps)
    await handleSessionEvent(untitledCreated(`${HOSTILE_ID}-b`), h.deps)

    assert.ok(logsOf(h.logs, "sync:fail").length >= 1)
    for (const record of h.logs) {
      if ("sessionId" in record.fields) {
        assert.equal(record.fields.sessionId, SESSION_ID_PLACEHOLDER, `${record.event} must not carry the raw id`)
      }
    }
    assert.ok(logsOf(h.logs, "autotitle:fail").length >= 1)
    // An id outside the allowlist is never tracked, so it can never exhaust.
    assert.equal(logsOf(h.logs, "autotitle:exhausted").length, 0)
    // The derived candidate title legitimately ends in 8 id chars; nothing longer may leak.
    assert.equal(hostText(h).includes("z".repeat(AUTO_TITLE_ID_CHARS + 1)), false)
    assert.equal(hostText(h).includes(MARKER), false)
  })
})

// ---------------------------------------------------------------------------
// Row 05: bounded auto-title retry budget
// ---------------------------------------------------------------------------

describe("auto-title retry budget", () => {
  test("claim fails twice then succeeds: unnamed entry, retried on later events, named on the third, counter deleted", async () => {
    const h = makeHarness()
    let claims = 0
    const attempts = useClaim(h, DEFAULT_MAX_ATTEMPTS, async (_id, candidate) => {
      claims += 1
      if (claims <= 2) throw new Error(`claim exploded ${MARKER}`)
      return candidate
    })
    const expected = deriveAutoTitle(DIRECTORY, "ses_retry")

    const first = await handleSessionEvent(untitledCreated("ses_retry"), h.deps)
    assert.equal(first?.action, "created")
    assert.equal(first?.name, undefined)
    assert.equal((await entryOf("ses_retry"))?.name, undefined)
    assert.equal(attempts.get("ses_retry"), 1)

    await handleSessionEvent(untitledUpdate("ses_retry"), h.deps)
    assert.equal((await entryOf("ses_retry"))?.name, undefined)
    assert.equal(attempts.get("ses_retry"), 2)

    const third = await handleSessionEvent(untitledUpdate("ses_retry"), h.deps)
    assert.equal(third?.action, "renamed")
    assert.equal((await entryOf("ses_retry"))?.name, expected)

    assert.equal(claims, 3)
    assert.equal(attempts.has("ses_retry"), false)
    const failures = logsOf(h.logs, "autotitle:fail")
    assert.deepEqual(
      failures.map((f) => f.fields.attempt),
      [1, 2],
    )
    assert.equal(failures[0]?.fields.error, "AutoTitleError")
    assert.equal(failures[0]?.fields.component, "session-registry-sync")
    assert.equal(failures[0]?.fields.sessionId, "ses_retry")
    assert.equal(failures[0]?.fields.maxAttempts, DEFAULT_MAX_ATTEMPTS)
    assert.equal(failures[0]?.fields.cause, "Error")
    assert.equal(typeof failures[0]?.fields.remediation, "string")
    assert.equal(logsOf(h.logs, "autotitle:ok").length, 1)
    assert.equal(logsOf(h.logs, "autotitle:exhausted").length, 0)
    assert.equal(hostText(h).includes(MARKER), false)
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.stderr.length, 0)

    // The session is now named: later events do not claim again.
    await handleSessionEvent(untitledUpdate("ses_retry"), h.deps)
    assert.equal(claims, 3)
  })

  test("claim always fails with a budget of 2: exactly 2 claims, exhausted once, one generic stderr line, banner", async () => {
    const h = makeHarness()
    let claims = 0
    const attempts = useClaim(h, 2, async () => {
      claims += 1
      throw new Error(`claim exploded ${MARKER}`)
    })

    await handleSessionEvent(untitledCreated("ses_dead"), h.deps)
    for (let i = 0; i < 6; i += 1) await handleSessionEvent(untitledUpdate("ses_dead"), h.deps)

    assert.equal(claims, 2)
    const exhausted = logsOf(h.logs, "autotitle:exhausted")
    assert.equal(exhausted.length, 1)
    assert.deepEqual(exhausted[0]?.fields, { sessionId: "ses_dead", attempts: 2 })
    assert.equal(logsOf(h.logs, "autotitle:fail").length, 2)
    assert.equal(attempts.get("ses_dead"), 2, "exhausted entries stay so the budget is not re-spent")
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])
    assert.equal(h.stderr.length, 1)
    assert.ok(h.stderr[0]?.startsWith(`session-registry-sync: DEGRADED ${AUTOTITLE_CONDITION}: `))
    assert.equal(h.stderr[0]?.includes("ses_dead"), false, "the condition detail must not embed a session id")
    assert.ok(h.stderr[0]?.includes("find_session"))
    assert.ok(h.stderr[0]?.includes("autotitle:exhausted"), "the detail points at the log lines carrying the ids")
    assert.equal(hostText(h).includes(MARKER), false)
    assert.equal((await entryOf("ses_dead"))?.name, undefined)

    const tool = createFindSessionTool(h.deps)
    const result = await tool.execute({ name: "nobody" }, { sessionID: "ses_self" })
    assert.ok(result.content.startsWith(`WARNING: session-registry-sync degraded (${AUTOTITLE_CONDITION}, since `))
    assert.equal(result.content.includes(MARKER), false)
    assert.equal(result.content.includes("ses_dead"), false)
  })

  test("another session's successful auto-title does NOT clear the condition of a still-exhausted session", async () => {
    const h = makeHarness()
    useClaim(h, 1, async (id, candidate) => {
      if (id === "ses_bad") throw new Error(`claim exploded ${MARKER}`)
      return candidate
    })

    await handleSessionEvent(untitledCreated("ses_bad"), h.deps)
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])

    const outcome = await handleSessionEvent(untitledCreated("ses_good"), h.deps)

    assert.equal(outcome?.name, deriveAutoTitle(DIRECTORY, "ses_good"))
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION], "ses_bad is still unaddressable")
    assert.equal(h.stderr.length, 1)
  })

  test("manual rename of the only exhausted session removes it from the set and clears the condition", async () => {
    const h = makeHarness()
    const attempts = useClaim(h, 1, async () => {
      throw new Error(`claim exploded ${MARKER}`)
    })
    await handleSessionEvent(untitledCreated("ses_bad"), h.deps)
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])

    const renamed = await handleSessionEvent(renamedEvent("ses_bad", "my-name"), h.deps)

    assert.equal(renamed?.action, "renamed")
    assert.deepEqual(codes(h.health), [])
    assert.equal(attempts.has("ses_bad"), false)
  })

  test("with two exhausted sessions renaming one keeps the condition; renaming the other clears it", async () => {
    const h = makeHarness()
    useClaim(h, 1, async () => {
      throw new Error(`claim exploded ${MARKER}`)
    })
    await handleSessionEvent(untitledCreated("ses_a"), h.deps)
    await handleSessionEvent(untitledCreated("ses_b"), h.deps)
    assert.equal(h.stderr.length, 1)

    await handleSessionEvent(renamedEvent("ses_a", "name-a"), h.deps)
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])

    await handleSessionEvent(renamedEvent("ses_b", "name-b"), h.deps)
    assert.deepEqual(codes(h.health), [])
  })

  test("deleting an exhausted session removes it from the set (and its counter); the condition clears when the set is empty", async () => {
    const h = makeHarness()
    const attempts = useClaim(h, 1, async () => {
      throw new Error(`claim exploded ${MARKER}`)
    })
    await handleSessionEvent(untitledCreated("ses_a"), h.deps)
    await handleSessionEvent(untitledCreated("ses_b"), h.deps)

    await handleSessionEvent(deletedEvent("ses_a"), h.deps)
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])
    assert.equal(attempts.has("ses_a"), false)

    await handleSessionEvent(deletedEvent("ses_b"), h.deps)
    assert.deepEqual(codes(h.health), [])
    assert.equal(attempts.size, 0)
  })

  test("counters are pruned on deletion and when the session is found already named", async () => {
    const h = makeHarness()
    const attempts = useClaim(h, DEFAULT_MAX_ATTEMPTS, async () => {
      throw new Error(`claim exploded ${MARKER}`)
    })
    await handleSessionEvent(untitledCreated("ses_deleted"), h.deps)
    await handleSessionEvent(untitledCreated("ses_named"), h.deps)
    assert.equal(attempts.get("ses_deleted"), 1)
    assert.equal(attempts.get("ses_named"), 1)

    await handleSessionEvent(deletedEvent("ses_deleted"), h.deps)
    assert.equal(attempts.has("ses_deleted"), false)

    // Another writer names the session; the next event finds it named and prunes the counter.
    seedRegistry({ ses_named: { name: "named-elsewhere", directory: DIRECTORY, projectId: "proj_test" } })
    await handleSessionEvent(untitledUpdate("ses_named"), h.deps)
    assert.equal(attempts.has("ses_named"), false)

    // Same for the created path.
    attempts.set("ses_named", 2)
    await handleSessionEvent(untitledCreated("ses_named"), h.deps)
    assert.equal(attempts.has("ses_named"), false)
  })

  test("a manual rename wins over a failed auto-title and no further claim is made", async () => {
    const h = makeHarness()
    let claims = 0
    useClaim(h, DEFAULT_MAX_ATTEMPTS, async () => {
      claims += 1
      throw new Error(`claim exploded ${MARKER}`)
    })
    await handleSessionEvent(untitledCreated("ses_manual"), h.deps)

    const renamed = await handleSessionEvent(renamedEvent("ses_manual", "my-name"), h.deps)

    assert.equal(renamed?.action, "renamed")
    assert.equal((await entryOf("ses_manual"))?.name, "my-name")
    assert.equal(claims, 1)
    await handleSessionEvent(untitledUpdate("ses_manual"), h.deps)
    assert.equal(claims, 1)
  })

  test("a titled session never calls the claim or the lookup", async () => {
    const h = makeHarness()
    let claims = 0
    let describes = 0
    const attempts = useClaim(h, DEFAULT_MAX_ATTEMPTS, async (_id, candidate) => {
      claims += 1
      return candidate
    })
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async () => {
      describes += 1
      return {}
    } }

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
    assert.equal(attempts.size, 0)
  })
})

// ---------------------------------------------------------------------------
// Bounded host calls and logs for a failing NEW session (S1), stale membership (S2)
// ---------------------------------------------------------------------------

function failingLookup(h: Harness, maxFailures: number): { calls: () => number } {
  let calls = 0
  h.deps.describe = {
    maxFailures,
    lookup: async () => {
      calls += 1
      throw new Error(`host lookup exploded ${MARKER}`)
    },
  }
  return { calls: () => calls }
}

describe("lookup budget for a failing NEW session", () => {
  test("many events: exactly `budget` host lookups, one sync:fail, one describe:exhausted, one condition line", async () => {
    const h = makeHarness()
    const seed = seedRegistry({ ses_other: { name: "other", summary: "other" } })
    const lookups = failingLookup(h, DESCRIBE_BUDGET)

    for (let i = 0; i < DESCRIBE_BUDGET * 3; i += 1) {
      assert.equal(await handleSessionEvent(bareRenamed("ses_flood"), h.deps), null)
    }

    assert.equal(lookups.calls(), DESCRIBE_BUDGET)
    assert.equal(logsOf(h.logs, "sync:fail").length, 1)
    const exhausted = logsOf(h.logs, "describe:exhausted")
    assert.equal(exhausted.length, 1)
    assert.deepEqual(exhausted[0]?.fields, {
      sessionId: "ses_flood",
      failures: DESCRIBE_BUDGET,
      suppressedRepeats: DESCRIBE_BUDGET - 1,
    })
    assert.equal(h.logs.length, 2, "no other log lines are produced by the flood")
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])
    assert.equal(h.stderr.length, 1)
    assert.equal(readRegistryText(), seed, "the session stays unregistered")
    assert.equal(hostText(h).includes(MARKER), false)
  })

  test("a budget of 1 makes exactly one lookup and one sync:fail however many events follow", async () => {
    const h = makeHarness()
    const lookups = failingLookup(h, 1)

    for (let i = 0; i < 5; i += 1) await handleSessionEvent(bareRenamed("ses_one"), h.deps)

    assert.equal(lookups.calls(), 1)
    assert.equal(logsOf(h.logs, "sync:fail").length, 1)
    assert.equal(logsOf(h.logs, "describe:exhausted").length, 1)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])
  })

  test("after exhaustion a complete untitled event registers the session without a lookup and clears the membership", async () => {
    const h = makeHarness()
    const lookups = failingLookup(h, DESCRIBE_BUDGET)
    for (let i = 0; i < DESCRIBE_BUDGET + 2; i += 1) await handleSessionEvent(bareRenamed("ses_heal"), h.deps)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    const outcome = await handleSessionEvent(untitledUpdate("ses_heal"), h.deps)

    assert.equal(outcome?.action, "created")
    const entry = await entryOf("ses_heal")
    assert.equal(entry?.directory, DIRECTORY)
    assert.equal(entry?.projectId, "proj_test")
    assert.equal(entry?.name, undefined)
    assert.equal(lookups.calls(), DESCRIBE_BUDGET, "the spent budget stops host lookups")
    assert.deepEqual(codes(h.health), [])
  })

  test("after exhaustion a title-bearing complete event registers the session and resets its lookup count", async () => {
    const h = makeHarness()
    failingLookup(h, DESCRIBE_BUDGET)
    for (let i = 0; i < DESCRIBE_BUDGET + 1; i += 1) await handleSessionEvent(bareRenamed("ses_titled"), h.deps)
    assert.equal(h.health.lookupFailureCount("ses_titled"), DESCRIBE_BUDGET)

    const outcome = await handleSessionEvent(
      {
        type: "session.created",
        data: { sessionID: "ses_titled", title: "now-titled", projectID: "p", location: { directory: "/d" } },
      },
      h.deps,
    )

    assert.equal(outcome?.action, "created")
    assert.equal((await entryOf("ses_titled"))?.name, "now-titled")
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.health.lookupFailureCount("ses_titled"), 0)
  })

  test("a deleted exhausted session leaves the set and its lookup count", async () => {
    const h = makeHarness()
    failingLookup(h, 1)
    await handleSessionEvent(bareRenamed("ses_gone"), h.deps)
    assert.equal(h.health.lookupFailureCount("ses_gone"), 1)

    await handleSessionEvent(deletedEvent("ses_gone"), h.deps)

    assert.deepEqual(codes(h.health), [])
    assert.equal(h.health.lookupFailureCount("ses_gone"), 0)
  })

  test("an EXISTING entry is bounded too: exactly `budget` lookups, one lookup-failed line, one exhausted line", async () => {
    const h = makeHarness()
    seedRegistry({ ses_exist: { directory: "/kept/dir", projectId: "kept_proj", summary: "kept" } })
    const lookups = failingLookup(h, DESCRIBE_BUDGET)

    for (let i = 0; i < DESCRIBE_BUDGET * 3; i += 1) {
      assert.equal((await handleSessionEvent(bareRenamed("ses_exist"), h.deps))?.action, "skipped")
    }

    assert.equal(lookups.calls(), DESCRIBE_BUDGET)
    assert.equal(logsOf(h.logs, "describe:lookup-failed").length, 1)
    assert.equal(logsOf(h.logs, "describe:exhausted").length, 1)
    assert.deepEqual(codes(h.health), [])
  })

  test("a lookup that succeeds resets the count: a later failure streak starts again with its own log line", async () => {
    const h = makeHarness()
    seedRegistry({ ses_exist: { directory: "/kept/dir", projectId: "kept_proj", summary: "kept" } })
    let healthy = false
    let calls = 0
    h.deps.describe = {
      maxFailures: DESCRIBE_BUDGET,
      lookup: async () => {
        calls += 1
        if (!healthy) throw new Error(`host lookup exploded ${MARKER}`)
        return { title: "", directory: "/kept/dir", projectId: "kept_proj" }
      },
    }

    await handleSessionEvent(bareRenamed("ses_exist"), h.deps)
    assert.equal(logsOf(h.logs, "describe:lookup-failed").length, 1)
    healthy = true
    await handleSessionEvent(bareRenamed("ses_exist"), h.deps)
    assert.equal(h.health.lookupFailureCount("ses_exist"), 0)
    healthy = false
    await handleSessionEvent(bareRenamed("ses_exist"), h.deps)

    assert.equal(calls, 3)
    assert.equal(logsOf(h.logs, "describe:lookup-failed").length, 2)
  })
})

describe("hollow-registration guard (a NEW session lacking directory or projectId)", () => {
  const CASES: ReadonlyArray<{ name: string; data: (id: string) => Record<string, unknown> }> = [
    { name: "directory present, projectId missing", data: (id) => ({ sessionID: id, location: { directory: "/d" } }) },
    { name: "projectId present, directory missing", data: (id) => ({ sessionID: id, projectID: "p" }) },
    {
      name: "title and directory present, projectId missing",
      data: (id) => ({ sessionID: id, title: "t", location: { directory: "/d" } }),
    },
    { name: "title and projectId present, directory missing", data: (id) => ({ sessionID: id, title: "t", projectID: "p" }) },
  ]
  for (const c of CASES) {
    test(`${c.name}: skipped, registry unchanged, condition raised`, async () => {
      const h = makeHarness()
      const seed = seedRegistry({ ses_other: { name: "other", summary: "other" } })
      failingLookup(h, DESCRIBE_BUDGET)

      const outcome = await handleSessionEvent({ type: "session.updated", data: c.data("ses_new") }, h.deps)

      assert.equal(outcome, null)
      assert.equal(readRegistryText(), seed)
      assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])
    })
  }
})

describe("stale session-describe-failed membership", () => {
  test("a failed new session that later registers from a complete untitled event clears the condition (no claim configured)", async () => {
    const h = makeHarness()
    let healthy = false
    h.deps.describe = {
      maxFailures: DESCRIBE_BUDGET,
      lookup: async () => {
        if (!healthy) throw new Error(`host lookup exploded ${MARKER}`)
        return { title: "", directory: "", projectId: "" }
      },
    }
    await handleSessionEvent(bareRenamed("ses_late"), h.deps)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    // The lookup still fails, but the event itself now carries directory and projectId.
    const outcome = await handleSessionEvent(untitledUpdate("ses_late"), h.deps)

    assert.equal(outcome?.action, "created")
    assert.equal((await entryOf("ses_late"))?.name, undefined)
    assert.deepEqual(codes(h.health), [])
  })

  test("same when auto-title fails for the session after it registers", async () => {
    const h = makeHarness()
    failingLookup(h, DESCRIBE_BUDGET)
    useClaim(h, DEFAULT_MAX_ATTEMPTS, async () => {
      throw new Error(`claim exploded ${MARKER}`)
    })
    await handleSessionEvent(bareRenamed("ses_late"), h.deps)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    const outcome = await handleSessionEvent(untitledCreated("ses_late"), h.deps)

    assert.equal(outcome?.action, "created")
    assert.deepEqual(codes(h.health), [])
  })

  test("a lookup that completes without a title also clears the membership (event still lacks dir/projectId)", async () => {
    const h = makeHarness()
    let healthy = false
    h.deps.describe = {
      maxFailures: DESCRIBE_BUDGET,
      lookup: async () => {
        if (!healthy) throw new Error(`host lookup exploded ${MARKER}`)
        return { title: "", directory: "/real/dir", projectId: "proj_real" }
      },
    }
    await handleSessionEvent(bareRenamed("ses_back"), h.deps)
    healthy = true

    const outcome = await handleSessionEvent(bareRenamed("ses_back"), h.deps)

    assert.equal(outcome?.action, "created")
    assert.equal((await entryOf("ses_back"))?.directory, "/real/dir")
    assert.deepEqual(codes(h.health), [])
  })
})

describe("lookup merge and remaining lookup-failure branches", () => {
  test("event fields win over the live lookup; only missing fields are filled and the title is trimmed", async () => {
    const h = makeHarness()
    h.deps.describe = {
      maxFailures: DESCRIBE_BUDGET,
      lookup: async () => ({ title: "  live-title  ", directory: "/live/dir", projectId: "live_proj" }),
    }

    const a = await handleSessionEvent(
      { type: "session.updated", data: { sessionID: "ses_a", title: "event-title" } },
      h.deps,
    )
    const b = await handleSessionEvent(
      { type: "session.updated", data: { sessionID: "ses_b", projectID: "event_proj", location: { directory: "/event/dir" } } },
      h.deps,
    )

    assert.equal(a?.action, "created")
    const entryA = await entryOf("ses_a")
    assert.equal(entryA?.name, "event-title")
    assert.equal(entryA?.directory, "/live/dir")
    assert.equal(entryA?.projectId, "live_proj")
    assert.equal(b?.action, "created")
    const entryB = await entryOf("ses_b")
    assert.equal(entryB?.name, "live-title", "the title comes from the lookup, trimmed")
    assert.equal(entryB?.directory, "/event/dir")
    assert.equal(entryB?.projectId, "event_proj")
  })

  test("an id outside the allowlist on an EXISTING entry: every lookup failure is logged (no bookkeeping to dedupe)", async () => {
    const h = makeHarness()
    seedRegistry({ [HOSTILE_ID]: { directory: "/kept/dir", projectId: "kept_proj", summary: "kept" } })
    const lookups = failingLookup(h, 1)

    for (let i = 0; i < 3; i += 1) await handleSessionEvent(bareRenamed(HOSTILE_ID), h.deps)

    assert.equal(lookups.calls(), 3)
    const failed = logsOf(h.logs, "describe:lookup-failed")
    assert.equal(failed.length, 3)
    for (const f of failed) assert.equal(f.fields.sessionId, SESSION_ID_PLACEHOLDER)
    assert.equal(logsOf(h.logs, "describe:exhausted").length, 0)
  })

  test("a spent budget for a session whose entry vanished still skips the registration, with a distinct cause token", async () => {
    const h = makeHarness()
    seedRegistry({ ses_vanish: { directory: "/kept/dir", projectId: "kept_proj", summary: "kept" } })
    failingLookup(h, 1)
    await handleSessionEvent(bareRenamed("ses_vanish"), h.deps)
    assert.equal(h.health.lookupFailureCount("ses_vanish"), 1)
    seedRegistry({ ses_other: { name: "other", summary: "other" } })

    const outcome = await handleSessionEvent(bareRenamed("ses_vanish"), h.deps)

    assert.equal(outcome, null)
    assert.equal(await entryOf("ses_vanish"), undefined)
    const failures = logsOf(h.logs, "sync:fail")
    assert.equal(failures.length, 1)
    assert.equal(failures[0]?.fields.error, "SessionDescribeError")
    assert.equal(failures[0]?.fields.cause, "DESCRIBE_BUDGET_SPENT")
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])
  })

  test("the condition detail points at the lines that carry the ids", async () => {
    const h = makeHarness()
    failingLookup(h, 1)
    await handleSessionEvent(bareRenamed("ses_detail"), h.deps)

    assert.ok(h.stderr[0]?.includes("sync:fail"))
    assert.ok(h.stderr[0]?.includes("describe:exhausted"))
    assert.equal(h.stderr[0]?.includes("ses_detail"), false)
  })
})

// ---------------------------------------------------------------------------
// Bookkeeping only for allowlisted ids and capped host titles (S3)
// ---------------------------------------------------------------------------

describe("host-controlled values are bounded", () => {
  test("an id outside the allowlist gets no counters, sets or condition (claim failures)", async () => {
    const h = makeHarness()
    let claims = 0
    const attempts = useClaim(h, 1, async () => {
      claims += 1
      throw new Error(`claim exploded ${MARKER}`)
    })

    for (let i = 0; i < 3; i += 1) await handleSessionEvent(untitledUpdate(HOSTILE_ID), h.deps)

    assert.equal(attempts.size, 0, "no map growth for an oversize id")
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.stderr.length, 0)
    assert.equal(claims, 3, "no budget bookkeeping: every event makes its single best-effort attempt")
    assert.equal(logsOf(h.logs, "autotitle:exhausted").length, 0)
    for (const f of logsOf(h.logs, "autotitle:fail")) assert.equal(f.fields.sessionId, SESSION_ID_PLACEHOLDER)
  })

  test("an id outside the allowlist gets no lookup counters, sets or condition (hollow registration skipped, logged every time)", async () => {
    const h = makeHarness()
    seedRegistry({ ses_other: { name: "other", summary: "other" } })
    const lookups = failingLookup(h, 1)

    for (let i = 0; i < 3; i += 1) assert.equal(await handleSessionEvent(bareRenamed(HOSTILE_ID), h.deps), null)

    assert.equal(h.health.lookupFailureCount(HOSTILE_ID), 0)
    assert.deepEqual(codes(h.health), [])
    assert.equal(lookups.calls(), 3)
    const failures = logsOf(h.logs, "sync:fail")
    assert.equal(failures.length, 3)
    for (const f of failures) assert.equal(f.fields.sessionId, SESSION_ID_PLACEHOLDER)
    assert.equal(Object.keys((await readRegistry()).sessions).join(","), "ses_other")
  })

  test("autotitle:ok caps and escapes a hostile host title", async () => {
    const h = makeHarness()
    const hostileTitle = `a\nb${"t".repeat(500)}`
    useClaim(h, 1, async () => hostileTitle)

    await handleSessionEvent(untitledCreated("ses_title"), h.deps)

    const ok = logsOf(h.logs, "autotitle:ok")
    assert.equal(ok.length, 1)
    const logged = String(ok[0]?.fields.title)
    assert.ok(logged.startsWith("a\\u000ab"), `control characters are escaped: ${logged.slice(0, 12)}`)
    assert.equal(logged.includes("\n"), false)
    // Exactly the first LOG_TITLE_MAX_CHARS characters survive (a, newline, b and 197 t), escaped.
    assert.equal(logged, `a\\u000ab${"t".repeat(LOG_TITLE_MAX_CHARS - 3)}`)
  })

  test("autotitle:ok carries the id token and the derived title (full field set)", async () => {
    const h = makeHarness()
    useClaim(h, 1, async (_id, candidate) => candidate)

    await handleSessionEvent(untitledCreated("ses_okay"), h.deps)

    assert.deepEqual(logsOf(h.logs, "autotitle:ok")[0]?.fields, {
      sessionId: "ses_okay",
      title: deriveAutoTitle(DIRECTORY, "ses_okay"),
    })
  })

  test("autotitle:ok with a hostile id carries the placeholder token", async () => {
    const h = makeHarness()
    useClaim(h, 1, async (_id, candidate) => candidate)

    await handleSessionEvent(untitledCreated(HOSTILE_ID), h.deps)

    const ok = logsOf(h.logs, "autotitle:ok")
    assert.equal(ok.length, 1)
    assert.equal(ok[0]?.fields.sessionId, SESSION_ID_PLACEHOLDER)
  })

  test("autotitle:fail carries the full field set including the derived title", async () => {
    const h = makeHarness()
    useClaim(h, 2, async () => {
      throw new Error(`claim exploded ${MARKER}`)
    })

    await handleSessionEvent(untitledCreated("ses_fail"), h.deps)

    const probe = new AutoTitleError("ses_fail", 1, 2, new Error("x"))
    assert.deepEqual(logsOf(h.logs, "autotitle:fail")[0]?.fields, {
      sessionId: "ses_fail",
      title: deriveAutoTitle(DIRECTORY, "ses_fail"),
      attempt: 1,
      error: "AutoTitleError",
      component: "session-registry-sync",
      maxAttempts: 2,
      cause: "Error",
      remediation: probe.remediation,
    })
  })
})

describe("titled event cleanup on the created path", () => {
  test("a TITLED session.created removes the counter, the exhausted membership and the lookup count of a known session", async () => {
    const h = makeHarness()
    const attempts = useClaim(h, 1, async () => {
      throw new Error(`claim exploded ${MARKER}`)
    })
    failingLookup(h, DESCRIBE_BUDGET)
    await handleSessionEvent(untitledCreated("ses_x"), h.deps)
    assert.equal(attempts.get("ses_x"), 1)
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])
    h.health.countLookupFailure("ses_x")

    const outcome = await handleSessionEvent(
      {
        type: "session.created",
        data: { sessionID: "ses_x", title: "given", projectID: "p", location: { directory: "/d" } },
      },
      h.deps,
    )

    assert.equal(outcome?.action, "created")
    assert.equal(attempts.has("ses_x"), false)
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.health.lookupFailureCount("ses_x"), 0)
  })

  test("a TITLED session.updated does the same on the updated path", async () => {
    const h = makeHarness()
    const attempts = useClaim(h, 1, async () => {
      throw new Error(`claim exploded ${MARKER}`)
    })
    await handleSessionEvent(untitledCreated("ses_x"), h.deps)

    await handleSessionEvent(
      {
        type: "session.updated",
        data: { sessionID: "ses_x", title: "given", projectID: "p", location: { directory: "/d" } },
      },
      h.deps,
    )

    assert.equal(attempts.has("ses_x"), false)
    assert.deepEqual(codes(h.health), [])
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

  test("setup wires the lookup budget: a failing session.get is asked exactly the configured number of times", async () => {
    process.env[MAX_ATTEMPTS_VAR] = "2"
    mock.method(process.stderr, "write", () => true)
    const drained: { resolve?: () => void; promise?: Promise<void> } = {}
    drained.promise = new Promise<void>((resolve) => {
      drained.resolve = resolve
    })
    let gets = 0
    const ctx = parkedCtx(
      undefined,
      {
        get: async () => {
          gets += 1
          throw new Error(`get exploded ${MARKER}`)
        },
        update: async () => undefined,
      },
      Array.from({ length: 6 }, () => bareRenamed("ses_getfail")),
      () => drained.resolve?.(),
    )

    const dispose = await plugin.setup(ctx)
    try {
      await awaitReady(drained.promise, "event stream drained")
    } finally {
      await dispose()
    }

    assert.equal(gets, 2)
    const logText = readFileSync(join(stateDir, LOG_FILENAME), "utf8")
    assert.equal(logText.includes(MARKER), false)
    assert.equal(logText.split("\n").filter((l) => l.includes('"describe:exhausted"')).length, 1)
  })

  test("setup claim never overwrites a title the host already has (session.update is not called)", async () => {
    const drained: { resolve?: () => void; promise?: Promise<void> } = {}
    drained.promise = new Promise<void>((resolve) => {
      drained.resolve = resolve
    })
    let gets = 0
    let updates = 0
    const ctx = parkedCtx(
      undefined,
      {
        // Call 1 is the registration lookup (still untitled); call 2 is the claim, by which time
        // the host session has been titled by someone else.
        get: async () => {
          gets += 1
          return gets === 1 ? { title: "" } : { title: "host-title" }
        },
        update: async () => {
          updates += 1
          return undefined
        },
      },
      [untitledCreated("ses_host")],
      () => drained.resolve?.(),
    )

    const dispose = await plugin.setup(ctx)
    try {
      await awaitReady(drained.promise, "event stream drained")
    } finally {
      await dispose()
    }

    assert.equal(gets, 2)
    assert.equal(updates, 0)
    assert.equal((await entryOf("ses_host"))?.name, "host-title")
  })

  test("a host without session.get/update keeps the single autotitle:unavailable log", async () => {
    const dispose = await plugin.setup(parkedCtx())
    await dispose()

    const lines = readFileSync(join(stateDir, LOG_FILENAME), "utf8").trim().split("\n")
    const unavailable = lines.filter((l) => (JSON.parse(l) as { event: string }).event === "autotitle:unavailable")
    assert.equal(unavailable.length, 1)
  })

  test("setup on a host without session.get/update: an untitled session registers unnamed, nothing degrades, one autotitle:unavailable log", async () => {
    const stderrLines: string[] = []
    mock.method(process.stderr, "write", (chunk: unknown) => {
      stderrLines.push(String(chunk))
      return true
    })
    const drained: { resolve?: () => void; promise?: Promise<void> } = {}
    drained.promise = new Promise<void>((resolve) => {
      drained.resolve = resolve
    })
    const captured: { tool?: SyncToolDefinition } = {}
    const ctx = parkedCtx(captured, {}, [untitledCreated("ses_nohost"), untitledUpdate("ses_nohost")], () =>
      drained.resolve?.(),
    )

    const dispose = await plugin.setup(ctx)
    let banner = ""
    try {
      await awaitReady(drained.promise, "event stream drained")
      const result = await captured.tool?.execute({ name: "nobody" }, { sessionID: "ses_self" })
      banner = result?.content ?? ""
    } finally {
      await dispose()
    }

    const entry = await entryOf("ses_nohost")
    assert.equal(entry?.directory, DIRECTORY)
    assert.equal(entry?.projectId, "proj_test")
    assert.equal(entry?.name, undefined)
    assert.equal(banner.startsWith("WARNING:"), false, "no condition may be active on this host")
    assert.deepEqual(
      stderrLines.filter((l) => l.includes("DEGRADED")),
      [],
    )
    const events = readFileSync(join(stateDir, LOG_FILENAME), "utf8")
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { event: string }).event)
    assert.equal(events.filter((e) => e === "autotitle:unavailable").length, 1)
    assert.equal(events.includes("sync:fail"), false)
    assert.equal(events.filter((e) => e.startsWith("autotitle:") && e !== "autotitle:unavailable").length, 0)
  })
})
