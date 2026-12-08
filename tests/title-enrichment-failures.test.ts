/**
 * Auto-title and session-enrichment failure tests.
 *
 * - A failed host lookup (describe), or a spent lookup budget (the host is then
 *   not asked), fails the event with SessionDescribeError
 *   (`sync:fail`, `session-describe-failed` through the loud channels) only
 *   for a NEW session (no registry entry) whose event lacks directory or
 *   projectId. The guard covers a lookup failure only: a
 *   lookup that succeeds with empty fields, and a title-bearing
 *   session.created event (not enriched), can still register an entry without
 *   directory or projectId (pinned in "hollow-registration guard scope"). In
 *   the other lookup-failure cases (an existing entry, or an event that
 *   carries directory and projectId) the first failure of a streak is logged
 *   as `describe:lookup-failed` (a streak that began with a skipped
 *   registration logged `sync:fail` instead), no condition is raised, and the
 *   event proceeds with its own fields, so a title-bearing update is not
 *   dropped because the lookup failed. For an id outside the allowlist there
 *   is no count and no streak: every lookup failure is logged and the host is
 *   asked on every event that needs the lookup. The skipped registration is logged once per session
 *   while it stays in the `session-describe-failed` set (and again if it left
 *   the set and failed anew); failed lookups are counted per session and the
 *   lookup no longer asks the host once the count reaches the cap
 *   (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS; `describe:exhausted`, again
 *   only after the lookup count was reset or removed). The skip applies to a
 *   session.updated / session.renamed, or a session.created WITHOUT a title,
 *   for a session that has no registry entry and whose event lacks directory
 *   or projectId. A session.created that carries a title is not enriched: it
 *   registers as received (possibly without directory and projectId), also
 *   for a member of the `session-describe-failed` set whose lookup budget is
 *   spent (pinned in "hollow-registration guard scope"). The operator-facing
 *   wording (asked again only until the cap is spent, then the skip above
 *   without asking the host, while an event carrying directory and project id,
 *   or a create event carrying a title, still registers the session as
 *   received; a restart resets the budget) is pinned verbatim.
 * - There are TWO independent per-session counters, each capped at
 *   SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS: the auto-title attempt
 *   counter and the lookup failure count. The claim itself calls session.get,
 *   so a failing session.get on an unnamed session with an entry costs up to
 *   twice the cap (pinned at setup level: cap 3 gives 6 calls). A lookup
 *   success resets only the lookup count (pinned: describe:lookup-failed logs
 *   again, autotitle:exhausted does not).
 * - A session leaves the `session-describe-failed` set when an event for it is
 *   processed without error (finishRegistration: the entry is registered or
 *   exists, even if nothing was written: an event that carries directory and
 *   projectId itself, a lookup that works, or an entry registered by another
 *   writer), when it is found named (an event arrives for a session whose
 *   entry already has a name), and when it is deleted. A title alone does not
 *   clear it on a session.updated / session.renamed (pinned: a title-only
 *   event of those kinds for a failed NEW session is skipped); those clear the
 *   set only together with directory and projectId in the event, an existing
 *   entry, or a working lookup. A title-only session.created is the exception:
 *   it is not enriched, so it registers the session as received (without
 *   directory and projectId) and the session leaves the set (pinned, with the
 *   lookup budget spent or not). The condition clears only when the set is
 *   empty. The
 *   lookup count is reset when a lookup succeeds, when the session is found
 *   named, when an event leaves it with a title and is processed without
 *   error, and when it is deleted; after a reset a new streak logs
 *   `describe:lookup-failed` / `describe:exhausted` again.
 * - Auto-title is a bounded per-session budget
 *   (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS): attempts are made on
 *   session.created AND session.updated/renamed events while the session has
 *   no name, on a host whose session surface has both session.get and
 *   session.update (any other host logs one `autotitle:unavailable` line and
 *   makes no attempt: pinned in "a host with only session.get" and its
 *   siblings), except that no attempt is made when the event or the live
 *   lookup supplies a non-empty title for the session, or when a new
 *   session's lookup failed and its registration was skipped (pinned: "a complete titled event never calls
 *   the claim or the lookup", the live-lookup title tests, and the skipped
 *   registration making no claim in "same when auto-title fails..."). Failed
 *   claims (a failed read or a failed set of the title) are counted across both and retried until the budget is spent, and the
 *   spending attempt logs `autotitle:exhausted` and adds the session to the
 *   `autotitle-failed` set. Once the budget is spent no claim is made until
 *   the counter is removed; a session leaves the `autotitle-failed` set (and
 *   loses its counter) when an event leaves it with a title and is processed
 *   without error (renamed with a title, or titled by the live lookup), when
 *   it is found named, and when it is deleted; the condition clears when the
 *   last exhausted session has left. After the counter is removed a new streak
 *   logs `autotitle:exhausted` and reports the condition again. A restart (a
 *   new setup) resets both budgets. An id outside the allowlist has no budget:
 *   its claim is retried on every event that reaches the claim and logged as attempt 1 (the emitted
 *   remediation text says so and is pinned verbatim).
 * - The session id sanitizing is scoped to the typed errors and the sessionId
 *   field of the autotitle:ok, autotitle:fail, autotitle:exhausted,
 *   describe:exhausted, describe:lookup-failed and sync:fail lines (an
 *   allowlisted token or the placeholder; the exhausted lines carry only
 *   allowlisted ids). The `title` field of `autotitle:ok` is the first 200
 *   characters of the title, then escaped, so the logged value can be longer
 *   than 200 characters (pinned). Other log lines are outside this scope: the
 *   `event:<action>` lines carry the session id as received (pinned below),
 *   and the inbox lines handle request ids, file names and the target session
 *   id under their own rules (escaped; the target session id of
 *   inbox:processing is cut to its first 200 characters first; see
 *   inbox-failures.test.ts). Session ids outside the allowlist get no
 *   counters or sets.
 *
 * Isolation: every test uses a fresh temp state dir
 * (SESSION_REGISTRY_SYNC_STATE_DIR, restored afterwards); stderr is captured
 * through an injected writer or by mocking process.stderr.write for the
 * setup() wiring tests. No sleeps: the event loop is driven by awaiting
 * handleSessionEvent or by a deferred resolved when the stream is consumed.
 */

import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, mock, test } from "node:test"

import plugin, {
  AutoTitleError,
  ConfigError,
  SessionDescribeError,
  autoTitleMaxAttempts,
  createFindSessionTool,
  deriveAutoTitle,
  getRegistryPath,
  handleSessionEvent,
  readRegistry,
  runEventLoop,
  type RegistryEntry,
  type SyncPluginContext,
  type SyncToolDefinition,
} from "../src/index.js"
import {
  awaitReady,
  codes,
  deferred,
  installStateDirHooks,
  makeHarness,
  parkedCtx,
  type Harness,
  type LogRecord,
} from "./support.js"

const MARKER = "SRS_HOST_ERROR_MARKER_c41e"
const LOG_FILENAME = "session-registry-sync.log"
const MAX_ATTEMPTS_VAR = "SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS"
const DEFAULT_MAX_ATTEMPTS = 3
/** Lookup-failure budget used by the pure-core harness (the production knob defaults to the same value). */
const DESCRIBE_BUDGET = 3
const DESCRIBE_CONDITION = "session-describe-failed"
const AUTOTITLE_CONDITION = "autotitle-failed"
/** Chars of the session id kept in a derived auto-title (an existing, bounded format). */
const AUTO_TITLE_ID_CHARS = 8
/** Mirrors the production cap on a host title written to a log field. */
const LOG_TITLE_MAX_CHARS = 200
const SESSION_ID_PLACEHOLDER = "invalid-session-id"
/** Pinned operator-facing wording of the auto-title exhaustion condition detail. */
const EXPECTED_AUTOTITLE_DETAIL =
  "session-registry-sync: one or more sessions could not be auto-titled within the attempt budget and are unaddressable by find_session until each gets a title (a rename, or found named); restarting the opencode session resets the attempt budget so a later event retries the claim; the autotitle:exhausted log lines carry the session ids."
/** Pinned operator-facing wording of the session lookup failure (typed error remediation and condition detail). */
const EXPECTED_DESCRIBE_REMEDIATION =
  "the host session lookup failed; a registration that needed it is skipped. The host is asked again on later events that need the lookup only until the per-session failure budget (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS) is spent; after that, until the opencode session restarts and resets the budget, an update, rename or untitled create event that lacks directory or project id is skipped without asking the host while the session has no registry entry, and an event that carries both, or a create event that carries a title, still registers the session as received"
const EXPECTED_DESCRIBE_DETAIL =
  "session-registry-sync: the host session lookup failed for one or more sessions, so their registration was skipped; the host is asked again on later events that need the lookup only until each session's failure budget (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS) is spent; after that, until the opencode session restarts and resets the budget, an update, rename or untitled create event that lacks directory or project id is skipped without asking the host while the session has no registry entry, and an event that carries both, or a create event that carries a title, still registers the session as received; the sync:fail log lines (error SessionDescribeError) and describe:exhausted lines carry the session ids."
/** Pinned operator-facing wording of the auto-title claim failure (typed error remediation). */
const EXPECTED_AUTOTITLE_REMEDIATION =
  "the host could not read or set the session title; the claim is retried on later created or updated events while the session has no name, until the per-session attempt budget (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS) is spent; a session id outside the allowlist has no budget, so its claim is retried on every such event and its logged attempt number stays 1"
/** A session id a hostile host could return: quote, newline and far beyond any sane length. */
const HOSTILE_ID = `x"\ny${"z".repeat(500)}`

let stateDir = ""
installStateDirHooks("srs-title-", (dir) => {
  stateDir = dir
})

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

// ---------------------------------------------------------------------------
// Row 10: a failed lookup must not register an entry without directory/projectId for a new session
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
      assert.equal(failures.length, 1, "the skipped registration is logged once per session while it stays in the set")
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

  test("an id outside the allowlist never enters the set: it does not hold the condition, and the tracked session recovering clears it", async () => {
    const h = makeHarness()
    const untracked = "not an allowlisted id"
    let trackedWorks = false
    h.deps.describe = { maxFailures: DESCRIBE_BUDGET, lookup: async (id) => {
      if (id === "ses_tracked" && trackedWorks) return { title: "t", directory: "/real/dir", projectId: "proj_real" }
      throw new Error(`host lookup exploded ${MARKER}`)
    } }

    await handleSessionEvent(bareRenamed("ses_tracked"), h.deps)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION], "the tracked session's failure raises the condition")
    assert.equal(h.stderr.length, 1)

    for (let round = 0; round < 2; round += 1) {
      assert.equal(await handleSessionEvent(bareRenamed(untracked), h.deps), null)
    }
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION], "the untracked id's failure does not change the condition")
    assert.equal(h.stderr.length, 1, "and adds no stderr line")
    assert.equal(logsOf(h.logs, "sync:fail").length, 3, "one line for the tracked session, one per skipped event for the untracked id")

    trackedWorks = true
    assert.equal((await handleSessionEvent(bareRenamed("ses_tracked"), h.deps))?.action, "created")
    assert.deepEqual(codes(h.health), [], "the tracked session was the only member: the untracked id never joined the set")
  })

  for (const clearFirst of ["autotitle-failed", "session-describe-failed"] as const) {
    test(`the autotitle-failed and session-describe-failed conditions are active together and independent (${clearFirst} is cleared first)`, async () => {
      const h = makeHarness()
      useClaim(h, 1, async (id, candidate) => {
        if (id === "ses_untitled") throw new Error(`claim exploded ${MARKER}`)
        return candidate
      })
      await handleSessionEvent(untitledCreated("ses_untitled"), h.deps)
      assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])
      failingLookup(h, DESCRIBE_BUDGET)
      assert.equal(await handleSessionEvent(bareRenamed("ses_hollow"), h.deps), null)

      assert.deepEqual([...codes(h.health)].sort(), [AUTOTITLE_CONDITION, DESCRIBE_CONDITION])
      assert.equal(h.stderr.length, 2, "one DEGRADED line per condition")
      assert.ok(h.stderr[0]?.startsWith(`session-registry-sync: DEGRADED ${AUTOTITLE_CONDITION}: `), h.stderr[0])
      assert.ok(h.stderr[1]?.startsWith(`session-registry-sync: DEGRADED ${DESCRIBE_CONDITION}: `), h.stderr[1])
      const banner = await createFindSessionTool(h.deps).execute({ name: "nobody" }, { sessionID: "ses_self" })
      assert.ok(banner.content.includes(`degraded (${AUTOTITLE_CONDITION}, since `), "the banner names the autotitle condition")
      assert.ok(banner.content.includes(`degraded (${DESCRIBE_CONDITION}, since `), "the banner names the describe condition")

      const clearAutotitle = async (): Promise<void> => {
        assert.equal((await handleSessionEvent(renamedEvent("ses_untitled", "my-name"), h.deps))?.action, "renamed")
      }
      const clearDescribe = async (): Promise<void> => {
        await handleSessionEvent(deletedEvent("ses_hollow"), h.deps)
      }
      const [first, second, remaining] =
        clearFirst === "autotitle-failed"
          ? [clearAutotitle, clearDescribe, DESCRIBE_CONDITION]
          : [clearDescribe, clearAutotitle, AUTOTITLE_CONDITION]
      await first()
      assert.deepEqual(codes(h.health), [remaining], "clearing one set leaves the other condition active")
      await second()
      assert.deepEqual(codes(h.health), [])
      assert.equal(h.stderr.length, 2, "recovery adds no stderr line")
    })
  }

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

  test("a complete created event (title, directory and projectId) never calls the lookup", async () => {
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

describe("lookup failure that does not lose data (a title-bearing update is not dropped because the lookup failed)", () => {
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

  test("an untitled event for an existing entry is skipped without loss and the lookup failure is logged once per streak", async () => {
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
    assert.equal(
      err.message,
      `session-registry-sync: cannot look up session ses_x in the host (Error). ${EXPECTED_DESCRIBE_REMEDIATION}`,
    )
    assert.equal(err.remediation, EXPECTED_DESCRIBE_REMEDIATION)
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

  test("a hostile session id is replaced by the placeholder in the sessionId field of the sync:fail and autotitle:fail lines these events log", async () => {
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
    // Every line these two events log (sync:fail, autotitle:fail) carries a sessionId field.
    for (const record of h.logs) {
      assert.ok("sessionId" in record.fields, `${record.event} is expected to carry a sessionId field`)
      assert.equal(record.fields.sessionId, SESSION_ID_PLACEHOLDER, `${record.event} must not carry the raw id`)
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
    assert.equal(h.stderr[0], `session-registry-sync: DEGRADED ${AUTOTITLE_CONDITION}: ${EXPECTED_AUTOTITLE_DETAIL}`)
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

  test("a complete titled event never calls the claim or the lookup", async () => {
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

  test("a budget of 1: five bare session.renamed events for a NEW session make exactly one lookup, one sync:fail and one describe:exhausted", async () => {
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

  test("after exhaustion an entry registered by another writer lets the next event leave the set without any lookup", async () => {
    const h = makeHarness()
    const lookups = failingLookup(h, 1)
    await handleSessionEvent(bareRenamed("ses_appears"), h.deps)
    assert.equal(lookups.calls(), 1)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    seedRegistry({ ses_appears: { summary: "kept" } })
    const outcome = await handleSessionEvent(bareRenamed("ses_appears"), h.deps)

    assert.equal(lookups.calls(), 1, "the spent lookup budget is not asked again")
    assert.equal(outcome?.action, "skipped")
    assert.deepEqual(codes(h.health), [], "an entry now exists, so the event is processed without error and the session leaves the set")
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

describe("hollow-registration guard scope and the title as a way out of session-describe-failed", () => {
  test("a title-only session.renamed for a failed NEW session does not clear the set: the lookup still fails and the event lacks directory and projectId", async () => {
    const h = makeHarness()
    const seed = seedRegistry({ ses_other: { name: "other", summary: "other" } })
    const lookups = failingLookup(h, DESCRIBE_BUDGET)
    await handleSessionEvent(bareRenamed("ses_tonly"), h.deps)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    const outcome = await handleSessionEvent(renamedEvent("ses_tonly", "title-only"), h.deps)

    assert.equal(outcome, null, "a title alone on a session.renamed does not make the registration non-hollow")
    assert.equal(lookups.calls(), 2, "the host was asked again (the budget is not spent)")
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION], "the session stays in the set")
    assert.equal(readRegistryText(), seed, "no entry was registered")
    assert.equal(logsOf(h.logs, "sync:fail").length, 1, "the skipped registration is not logged again while the session stays in the set")
  })

  test("a titled session.renamed for a set member clears the set when an entry exists or when the event carries directory and projectId (a title alone does not)", async () => {
    const h = makeHarness()
    failingLookup(h, DESCRIBE_BUDGET)
    await handleSessionEvent(bareRenamed("ses_entry"), h.deps)
    await handleSessionEvent(bareRenamed("ses_full"), h.deps)
    assert.equal(h.health.lookupFailureCount("ses_entry"), 1)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    // (a) another writer registered an unnamed entry: the title-only event is processed without error.
    seedRegistry({ ses_entry: { summary: "kept" } })
    const withEntry = await handleSessionEvent(renamedEvent("ses_entry", "named-now"), h.deps)
    assert.equal(withEntry?.action, "renamed")
    assert.equal((await entryOf("ses_entry"))?.name, "named-now")
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION], "ses_full is still in the set")
    assert.equal(h.health.lookupFailureCount("ses_entry"), 0, "the titled event also removed the lookup count")

    // (b) a titled event that carries directory and projectId itself registers the session.
    const complete = await handleSessionEvent(
      {
        type: "session.renamed",
        data: { sessionID: "ses_full", title: "full", projectID: "p", location: { directory: "/d" } },
      },
      h.deps,
    )
    assert.equal(complete?.action, "created")
    assert.deepEqual(codes(h.health), [])
  })

  for (const budgetSpent of [false, true]) {
    test(`a title-only session.created for a session-describe-failed member (lookup budget ${budgetSpent ? "spent" : "not spent"}) is not enriched: it registers as received, without directory and projectId, and leaves the set`, async () => {
      const h = makeHarness()
      const seed = seedRegistry({ ses_other: { name: "other", summary: "other" } })
      const lookups = failingLookup(h, budgetSpent ? 1 : DESCRIBE_BUDGET)
      await handleSessionEvent(bareRenamed("ses_member"), h.deps)
      assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])
      assert.equal(h.health.lookupFailureCount("ses_member"), 1)
      assert.equal(readRegistryText(), seed, "the failed new session registered nothing")
      if (budgetSpent) {
        // Spent: a further title-only update is skipped without asking the host.
        const skipped = await handleSessionEvent(renamedEvent("ses_member", "still-hollow"), h.deps)
        assert.equal(skipped, null)
        assert.equal(lookups.calls(), 1, "the spent budget means the host is not asked again")
        assert.equal(readRegistryText(), seed)
      }
      const callsBefore = lookups.calls()
      const failLines = logsOf(h.logs, "sync:fail").length

      const outcome = await handleSessionEvent(
        { type: "session.created", data: { sessionID: "ses_member", title: "created-with-title" } },
        h.deps,
      )

      assert.equal(outcome?.action, "created")
      assert.equal(outcome?.name, "created-with-title")
      assert.equal(lookups.calls(), callsBefore, "a titled created event never reaches the lookup")
      const entry = await entryOf("ses_member")
      assert.equal(entry?.name, "created-with-title")
      assert.equal(entry?.directory, "")
      assert.equal(entry?.projectId, "")
      assert.deepEqual(codes(h.health), [], "the session left the set, so the condition cleared")
      assert.equal(h.health.lookupFailureCount("ses_member"), 0, "the titled event also removed the lookup count")
      assert.equal(logsOf(h.logs, "sync:fail").length, failLines, "nothing was skipped, nothing is logged as failed")
    })
  }

  test("with the lookup budget spent for a failed NEW session, a session.updated, a session.renamed and an untitled session.created that lack directory or projectId are all still skipped without asking the host", async () => {
    const h = makeHarness()
    const seed = seedRegistry({ ses_other: { name: "other", summary: "other" } })
    const lookups = failingLookup(h, 1)
    await handleSessionEvent(bareRenamed("ses_skip"), h.deps)
    assert.equal(lookups.calls(), 1)
    const events: ReadonlyArray<Record<string, unknown>> = [
      { type: "session.updated", data: { sessionID: "ses_skip", title: "t" } },
      { type: "session.updated", data: { sessionID: "ses_skip" } },
      renamedEvent("ses_skip", "t"),
      bareRenamed("ses_skip"),
      { type: "session.created", data: { sessionID: "ses_skip" } },
      { type: "session.created", data: { sessionID: "ses_skip", projectID: "p" } },
    ]

    for (const event of events) {
      assert.equal(await handleSessionEvent(event, h.deps), null, JSON.stringify(event))
    }

    assert.equal(lookups.calls(), 1, "the spent budget means no further host call")
    assert.equal(readRegistryText(), seed, "no entry was registered")
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION], "the session stays in the set")
    assert.equal(logsOf(h.logs, "sync:fail").length, 1, "logged once per session while it stays in the set")
  })

  for (const missing of [
    { name: "only projectId is missing", data: (id: string): Record<string, unknown> => ({ sessionID: id, location: { directory: "/d" } }) },
    { name: "only directory is missing", data: (id: string): Record<string, unknown> => ({ sessionID: id, projectID: "p" }) },
  ]) {
    test(`with the lookup budget spent, an update and an untitled create where ${missing.name} are still skipped without a host call, and an entry-less session stays unregistered`, async () => {
      const h = makeHarness()
      const seed = seedRegistry({ ses_other: { name: "other", summary: "other" } })
      const lookups = failingLookup(h, 1)
      await handleSessionEvent(bareRenamed("ses_partial_skip"), h.deps)
      assert.equal(lookups.calls(), 1, "the budget of 1 is spent")

      for (const type of ["session.updated", "session.created"]) {
        assert.equal(await handleSessionEvent({ type, data: missing.data("ses_partial_skip") }, h.deps), null, type)
      }

      assert.equal(lookups.calls(), 1, "the spent budget means no further host call")
      assert.equal(readRegistryText(), seed, "no entry was registered")
      assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION], "the session stays in the set")
      assert.equal(logsOf(h.logs, "sync:fail").length, 1, "logged once per session while it stays in the set")
    })
  }

  test("scope: the guard covers lookup failure only; a lookup that succeeds with empty directory and projectId still registers a partial entry", async () => {
    const h = makeHarness()
    let lookups = 0
    h.deps.describe = {
      maxFailures: DESCRIBE_BUDGET,
      lookup: async () => {
        lookups += 1
        return { title: "", directory: "", projectId: "" }
      },
    }

    const outcome = await handleSessionEvent(bareRenamed("ses_partial"), h.deps)

    assert.equal(lookups, 1)
    assert.equal(outcome?.action, "created")
    const entry = await entryOf("ses_partial")
    assert.equal(entry?.directory, "")
    assert.equal(entry?.projectId, "")
    assert.deepEqual(codes(h.health), [])
  })

  test("scope: a title-bearing session.created lacking directory and projectId skips the enrichment and registers a partial entry", async () => {
    const h = makeHarness()
    const lookups = failingLookup(h, DESCRIBE_BUDGET)

    const outcome = await handleSessionEvent(
      { type: "session.created", data: { sessionID: "ses_ctitle", title: "created-with-title" } },
      h.deps,
    )

    assert.equal(lookups.calls(), 0, "a titled created event is not enriched")
    assert.equal(outcome?.action, "created")
    const entry = await entryOf("ses_ctitle")
    assert.equal(entry?.name, "created-with-title")
    assert.equal(entry?.directory, "")
    assert.equal(entry?.projectId, "")
    assert.deepEqual(codes(h.health), [])
  })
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
    let claims = 0
    const attempts = useClaim(h, DEFAULT_MAX_ATTEMPTS, async () => {
      claims += 1
      throw new Error(`claim exploded ${MARKER}`)
    })
    await handleSessionEvent(bareRenamed("ses_late"), h.deps)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])
    assert.equal(claims, 0, "the skipped registration made no claim")

    const outcome = await handleSessionEvent(untitledCreated("ses_late"), h.deps)

    assert.equal(outcome?.action, "created")
    assert.equal(claims, 1, "the registering event made one claim, which failed")
    const failures = logsOf(h.logs, "autotitle:fail")
    assert.equal(failures.length, 1)
    assert.equal(failures[0]?.fields.sessionId, "ses_late")
    assert.equal(failures[0]?.fields.attempt, 1)
    assert.equal(attempts.get("ses_late"), 1, "the failed claim is counted, below the budget")
    assert.deepEqual(codes(h.health), [], "the describe condition clears and the budget is not spent, so no autotitle condition")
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

  test("the operator-facing wording pins the retry budget: asked again only until it is spent, then the skip without a host call, a titled create or an event with directory and project id still registers as received, a restart resets it", async () => {
    const h = makeHarness()
    failingLookup(h, 1)
    await handleSessionEvent(bareRenamed("ses_words"), h.deps)

    // The exact wording is pinned: the lookup is not retried forever, and the way out is named.
    assert.equal(h.stderr.length, 1)
    assert.equal(h.stderr[0], `session-registry-sync: DEGRADED ${DESCRIBE_CONDITION}: ${EXPECTED_DESCRIBE_DETAIL}`)
    const failure = logsOf(h.logs, "sync:fail")[0]
    assert.equal(failure?.fields.remediation, EXPECTED_DESCRIBE_REMEDIATION)
    assert.ok(new SessionDescribeError("ses_words", new Error("x")).message.endsWith(EXPECTED_DESCRIBE_REMEDIATION))
    const tool = createFindSessionTool(h.deps)
    const banner = (await tool.execute({ name: "nobody" }, { sessionID: "ses_self" })).content.split("\n")[0] ?? ""
    assert.ok(banner.endsWith(`): ${EXPECTED_DESCRIBE_DETAIL}`), "the banner carries the same detail")
    for (const text of [h.stderr[0] ?? "", String(failure?.fields.remediation), banner]) {
      assert.equal(text.includes("once the lookup works"), false, "the lookup is not promised forever")
    }
  })

  test("the auto-title claim failure wording is pinned verbatim for a tracked and an untracked id (read or set failure, budget only for allowlisted ids)", async () => {
    const h = makeHarness()
    const attempts = useClaim(h, 2, async () => {
      throw new Error(`claim exploded ${MARKER}`)
    })

    // Tracked id: the budget of 2 is spent by the second failure and no third claim is made.
    for (let i = 0; i < 3; i += 1) await handleSessionEvent(untitledUpdate("ses_tracked"), h.deps)
    // Untracked id: no budget, every event retries the claim and logs attempt 1 of 2.
    for (let i = 0; i < 3; i += 1) await handleSessionEvent(untitledUpdate(HOSTILE_ID), h.deps)

    const failures = logsOf(h.logs, "autotitle:fail")
    const byId = (id: string) => failures.filter((f) => f.fields.sessionId === id)
    assert.deepEqual(byId("ses_tracked").map((f) => f.fields.attempt), [1, 2])
    assert.deepEqual(byId(SESSION_ID_PLACEHOLDER).map((f) => f.fields.attempt), [1, 1, 1])
    assert.equal(attempts.get("ses_tracked"), 2)
    assert.equal(attempts.size, 1, "the untracked id has no counter")
    for (const f of failures) {
      assert.equal(f.fields.remediation, EXPECTED_AUTOTITLE_REMEDIATION)
      assert.equal(f.fields.maxAttempts, 2)
    }
    const probe = new AutoTitleError("ses_probe", 1, 2, new Error("x"))
    assert.equal(probe.remediation, EXPECTED_AUTOTITLE_REMEDIATION)
    assert.ok(probe.message.endsWith(` ${EXPECTED_AUTOTITLE_REMEDIATION}`))
  })

  test("the find_session tool description does not promise that every registered session is addressable: a session whose auto-title failed stays unnamed", () => {
    const h = makeHarness()
    const description = createFindSessionTool(h.deps).description

    assert.equal(description.includes("so every registered session is addressable"), false)
    assert.ok(
      description.includes(
        "Sessions are auto-titled at birth (<project-dir>-<short-id>) when never named, so a registered session is normally addressable; a session whose auto-title failed stays unnamed (the autotitle-failed condition says so) until it gets a title.",
      ),
    )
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

    assert.equal(attempts.size, 0, "no map growth for an id outside the allowlist")
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.stderr.length, 0)
    assert.equal(claims, 3, "no budget bookkeeping: every untitled event makes its single best-effort attempt")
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

  test("the event:<action> line is outside the sessionId guarantee: it carries the id as the host sent it", async () => {
    const h = makeHarness()
    const controller = new AbortController()
    const events = {
      subscribe: async function* () {
        yield untitledCreated(HOSTILE_ID)
        controller.abort()
      },
    } as unknown as SyncPluginContext["event"]

    await awaitReady(
      runEventLoop(events, h.deps, controller.signal, { maxRetries: 0, retryMs: 0, healthyMs: 1 }),
      "event loop to finish",
    )

    const lines = logsOf(h.logs, "event:created")
    assert.equal(lines.length, 1)
    assert.equal(lines[0]?.fields.sessionId, HOSTILE_ID)
  })

  test("autotitle:ok keeps the first 200 characters of a hostile host title, then escapes them (the logged value can be longer than 200)", async () => {
    const h = makeHarness()
    const hostileTitle = `a\nb${"t".repeat(500)}`
    useClaim(h, 1, async () => hostileTitle)

    await handleSessionEvent(untitledCreated("ses_title"), h.deps)

    const ok = logsOf(h.logs, "autotitle:ok")
    assert.equal(ok.length, 1)
    const logged = String(ok[0]?.fields.title)
    assert.ok(logged.startsWith("a\\u000ab"), `control characters are escaped: ${logged.slice(0, 12)}`)
    assert.equal(logged.includes("\n"), false)
    // The first LOG_TITLE_MAX_CHARS characters are kept (a, newline, b and 197 t), then escaped.
    assert.equal(logged, `a\\u000ab${"t".repeat(LOG_TITLE_MAX_CHARS - 3)}`)
    // The slice is taken first and escaped afterwards, so the logged value is longer than the cap.
    assert.equal(logged.length, LOG_TITLE_MAX_CHARS + 5)
    assert.ok(logged.length > LOG_TITLE_MAX_CHARS)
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

/** The session id allowlist is `[A-Za-z0-9_.-]{1,64}`: one row per rule. */
const SESSION_ID_RULES: ReadonlyArray<{ rule: string; id: string; allowed: boolean }> = [
  { rule: "65 chars (one past the cap)", id: "a".repeat(65), allowed: false },
  { rule: "64 chars (exactly the cap)", id: "a".repeat(64), allowed: true },
  { rule: "every allowlisted character class", id: "Az09_.-ses", allowed: true },
  { rule: "a double quote", id: 'a"b', allowed: false },
  { rule: "a newline", id: "a\nb", allowed: false },
  { rule: "a space", id: "a b", allowed: false },
  { rule: "a slash", id: "a/b", allowed: false },
  { rule: "a non-ASCII character", id: "ses_\u00e9", allowed: false },
]

describe("session id allowlist rules", () => {
  for (const row of SESSION_ID_RULES) {
    const expectedToken = row.allowed ? row.id : SESSION_ID_PLACEHOLDER
    const verdict = row.allowed ? "is used as-is and tracked" : `is replaced by the placeholder and never tracked`

    test(`${row.rule}: ${verdict} (typed errors)`, () => {
      const describeError = new SessionDescribeError(row.id, new Error("x"))
      const claimError = new AutoTitleError(row.id, 1, 1, new Error("x"))
      assert.equal(describeError.sessionId, expectedToken)
      assert.equal(claimError.sessionId, expectedToken)
      assert.ok(describeError.message.includes(expectedToken))
      assert.ok(claimError.message.includes(expectedToken))
    })

    test(`${row.rule}: ${verdict} (auto-title claim failures)`, async () => {
      const h = makeHarness()
      const claimed: string[] = []
      const attempts = useClaim(h, 1, async (id) => {
        claimed.push(id)
        throw new Error(`claim exploded ${MARKER}`)
      })

      await handleSessionEvent(untitledUpdate(row.id), h.deps)

      assert.deepEqual(claimed, [row.id], "the host is always asked about the real id")
      const failures = logsOf(h.logs, "autotitle:fail")
      assert.equal(failures.length, 1)
      assert.equal(failures[0]?.fields.sessionId, expectedToken)
      if (row.allowed) {
        assert.equal(attempts.get(row.id), 1, "the allowlisted id is counted")
        assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])
        const exhausted = logsOf(h.logs, "autotitle:exhausted")
        assert.equal(exhausted.length, 1)
        assert.equal(exhausted[0]?.fields.sessionId, row.id)
      } else {
        assert.equal(attempts.size, 0, "no counter for a rejected id")
        assert.deepEqual(codes(h.health), [], "no set membership for a rejected id")
        assert.equal(logsOf(h.logs, "autotitle:exhausted").length, 0)
      }
    })

    test(`${row.rule}: ${verdict} (lookup failures)`, async () => {
      const h = makeHarness()
      seedRegistry({ ses_other: { name: "other", summary: "other" } })
      failingLookup(h, 1)

      assert.equal(await handleSessionEvent(bareRenamed(row.id), h.deps), null)

      const failures = logsOf(h.logs, "sync:fail")
      assert.equal(failures.length, 1)
      assert.equal(failures[0]?.fields.error, "SessionDescribeError")
      assert.equal(failures[0]?.fields.sessionId, expectedToken)
      if (row.allowed) {
        assert.equal(h.health.lookupFailureCount(row.id), 1, "the allowlisted id is counted")
        assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])
        const exhausted = logsOf(h.logs, "describe:exhausted")
        assert.equal(exhausted.length, 1)
        assert.equal(exhausted[0]?.fields.sessionId, row.id)
      } else {
        assert.equal(h.health.lookupFailureCount(row.id), 0, "no lookup count for a rejected id")
        assert.deepEqual(codes(h.health), [], "no set membership for a rejected id")
        assert.equal(logsOf(h.logs, "describe:exhausted").length, 0)
      }
    })
  }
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
// Counter and set lifecycle: leaving the sets, resetting the counters, recurrence
// ---------------------------------------------------------------------------

function createdBare(sessionId: string): Record<string, unknown> {
  return { type: "session.created", data: { sessionID: sessionId } }
}

describe("per-session bookkeeping lifecycle", () => {
  const FOUND_NAMED_EVENTS: ReadonlyArray<{ name: string; event: (id: string) => Record<string, unknown> }> = [
    { name: "updated", event: bareRenamed },
    { name: "created", event: createdBare },
  ]

  for (const kind of FOUND_NAMED_EVENTS) {
    test(`${kind.name}: a session-describe-failed session found named leaves the set, clears the condition and its counters; a new streak recurs from zero`, async () => {
      const h = makeHarness()
      seedRegistry({ ses_other: { name: "other", summary: "other" } })
      const lookups = failingLookup(h, 1)

      assert.equal(await handleSessionEvent(kind.event("ses_nm"), h.deps), null)
      assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])
      assert.equal(h.health.lookupFailureCount("ses_nm"), 1)
      assert.equal(logsOf(h.logs, "sync:fail").length, 1)
      assert.equal(logsOf(h.logs, "describe:exhausted").length, 1)
      assert.equal(h.stderr.length, 1)

      // Another writer registers the session with a name; the next event finds it named.
      seedRegistry({
        ses_other: { name: "other", summary: "other" },
        ses_nm: { name: "named-elsewhere", summary: "kept" },
      })
      const found = await handleSessionEvent(kind.event("ses_nm"), h.deps)

      assert.equal(found?.action, "skipped")
      assert.equal(lookups.calls(), 1, "a session found named is not looked up")
      assert.deepEqual(codes(h.health), [], "the set is empty, so the condition clears")
      assert.equal(h.health.lookupFailureCount("ses_nm"), 0, "the lookup count is reset")
      assert.equal((await entryOf("ses_nm"))?.name, "named-elsewhere")

      // The entry disappears again: a new streak is logged and raised again, and the host is asked again.
      seedRegistry({ ses_other: { name: "other", summary: "other" } })
      assert.equal(await handleSessionEvent(kind.event("ses_nm"), h.deps), null)
      assert.equal(lookups.calls(), 2, "the reset count lets the host be asked again")
      assert.equal(logsOf(h.logs, "sync:fail").length, 2, "sync:fail is logged again for the new streak")
      assert.equal(logsOf(h.logs, "describe:exhausted").length, 2, "describe:exhausted is logged again for the new streak")
      assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])
      assert.equal(h.stderr.length, 2, "the recurring condition is reported again")
    })
  }

  test("the lookup count and the auto-title attempt counter are independent: a lookup success resets only the lookup count, so describe:lookup-failed is logged again for the new streak but autotitle:exhausted is not", async () => {
    const h = makeHarness()
    seedRegistry({ ses_two: { summary: "kept" } })
    let lookupHealthy = false
    let lookups = 0
    h.deps.describe = {
      maxFailures: 2,
      lookup: async () => {
        lookups += 1
        if (!lookupHealthy) throw new Error(`host lookup exploded ${MARKER}`)
        return { title: "", directory: "/d", projectId: "p" }
      },
    }
    let claims = 0
    const attempts = useClaim(h, 1, async () => {
      claims += 1
      throw new Error(`claim exploded ${MARKER}`)
    })

    // Event 1: the lookup fails (count 1 of 2) and the claim fails (spends its budget of 1).
    await handleSessionEvent(bareRenamed("ses_two"), h.deps)
    assert.equal(h.health.lookupFailureCount("ses_two"), 1)
    assert.equal(attempts.get("ses_two"), 1)
    assert.equal(logsOf(h.logs, "describe:lookup-failed").length, 1)
    assert.equal(logsOf(h.logs, "autotitle:exhausted").length, 1)

    // Event 2: the lookup succeeds, which resets only the lookup count; the spent claim budget makes no claim.
    lookupHealthy = true
    await handleSessionEvent(bareRenamed("ses_two"), h.deps)
    assert.equal(lookups, 2)
    assert.equal(h.health.lookupFailureCount("ses_two"), 0, "the lookup count was reset by the success")
    assert.equal(attempts.get("ses_two"), 1, "the attempt counter is untouched by the lookup success")
    assert.equal(claims, 1, "no claim is made while the claim budget is spent")

    // Event 3: a new lookup failure streak starts and is logged again; the claim streak is not.
    lookupHealthy = false
    await handleSessionEvent(bareRenamed("ses_two"), h.deps)
    assert.equal(h.health.lookupFailureCount("ses_two"), 1)
    assert.equal(logsOf(h.logs, "describe:lookup-failed").length, 2, "the lookup streak is logged again after its own reset")
    assert.equal(logsOf(h.logs, "autotitle:exhausted").length, 1, "the claim streak is not: its counter was never reset")
    assert.equal(claims, 1)
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])
  })

  test("the lookup budget does not draw on a spent claim budget: with both budgets at 2 and the claim counter spent, the lookup is still asked twice and exhausts exactly when its own count reaches 2", async () => {
    const h = makeHarness()
    seedRegistry({ ses_budget: { summary: "kept" } })
    let lookupHealthy = true
    let lookups = 0
    h.deps.describe = {
      maxFailures: 2,
      lookup: async () => {
        lookups += 1
        if (!lookupHealthy) throw new Error(`host lookup exploded ${MARKER}`)
        return { title: "", directory: "/d", projectId: "p" }
      },
    }
    let claims = 0
    const attempts = useClaim(h, 2, async () => {
      claims += 1
      throw new Error(`claim exploded ${MARKER}`)
    })

    // Events 1 and 2: the lookup succeeds and the claim fails twice, which spends the claim budget of 2.
    await handleSessionEvent(bareRenamed("ses_budget"), h.deps)
    await handleSessionEvent(bareRenamed("ses_budget"), h.deps)
    assert.equal(lookups, 2)
    assert.equal(claims, 2)
    assert.equal(attempts.get("ses_budget"), 2)
    assert.equal(h.health.lookupFailureCount("ses_budget"), 0)
    assert.equal(logsOf(h.logs, "autotitle:exhausted").length, 1)

    // Event 3: the lookup now fails; the spent claim counter must not count as a spent lookup budget.
    lookupHealthy = false
    await handleSessionEvent(bareRenamed("ses_budget"), h.deps)
    assert.equal(lookups, 3, "the host is still asked for the lookup although the claim budget is spent")
    assert.equal(h.health.lookupFailureCount("ses_budget"), 1, "one lookup failure, not two")
    assert.equal(logsOf(h.logs, "describe:lookup-failed").length, 1)
    assert.equal(logsOf(h.logs, "describe:exhausted").length, 0)
    assert.equal(claims, 2, "no claim is made while the claim budget is spent")

    // Event 4: the second lookup failure spends the lookup budget exactly at the lookup count reaching 2.
    await handleSessionEvent(bareRenamed("ses_budget"), h.deps)
    assert.equal(lookups, 4)
    assert.equal(h.health.lookupFailureCount("ses_budget"), 2)
    assert.equal(logsOf(h.logs, "describe:exhausted").length, 1)

    // Event 5: the lookup budget is spent, so the host is no longer asked.
    await handleSessionEvent(bareRenamed("ses_budget"), h.deps)
    assert.equal(lookups, 4)
    assert.equal(h.health.lookupFailureCount("ses_budget"), 2)
    assert.equal(attempts.get("ses_budget"), 2, "the claim counter is untouched by the lookup failures")
  })

  test("a session-describe-failed session leaves the set when an event for it is processed without error even though nothing is written", async () => {
    const h = makeHarness()
    failingLookup(h, DESCRIBE_BUDGET)
    assert.equal(await handleSessionEvent(bareRenamed("ses_w"), h.deps), null)
    assert.deepEqual(codes(h.health), [DESCRIBE_CONDITION])

    // Another writer registers an unnamed entry; the lookup still fails, but the event no longer needs it.
    const seed = seedRegistry({ ses_w: { summary: "kept" } })
    const outcome = await handleSessionEvent(bareRenamed("ses_w"), h.deps)

    assert.equal(outcome?.action, "skipped")
    assert.equal(readRegistryText(), seed, "nothing was written")
    assert.deepEqual(codes(h.health), [])
    assert.equal(
      logsOf(h.logs, "describe:lookup-failed").length,
      0,
      "a streak whose first failure skipped a registration logged sync:fail instead",
    )
  })

  const EXHAUSTED_FOUND_NAMED_EVENTS: ReadonlyArray<{ name: string; event: (id: string) => Record<string, unknown> }> = [
    { name: "updated", event: untitledUpdate },
    { name: "created", event: untitledCreated },
  ]

  for (const kind of EXHAUSTED_FOUND_NAMED_EVENTS) {
    test(`${kind.name}: an exhausted session found named leaves the autotitle-failed set and loses its counter; a new streak is exhausted and reported again`, async () => {
      const h = makeHarness()
      let claims = 0
      const attempts = useClaim(h, 1, async () => {
        claims += 1
        throw new Error(`claim exploded ${MARKER}`)
      })

      await handleSessionEvent(untitledCreated("ses_ex"), h.deps)
      assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])
      assert.equal(attempts.get("ses_ex"), 1)
      assert.equal(logsOf(h.logs, "autotitle:exhausted").length, 1)
      assert.equal(h.stderr.length, 1)

      // Another writer names the session; the next event finds it named.
      seedRegistry({ ses_ex: { name: "named-elsewhere", directory: DIRECTORY, projectId: "proj_test" } })
      await handleSessionEvent(kind.event("ses_ex"), h.deps)

      assert.equal(claims, 1, "no further claim for a named session")
      assert.equal(attempts.has("ses_ex"), false, "the counter is removed")
      assert.deepEqual(codes(h.health), [], "the set is empty, so the condition clears")
      assert.equal((await entryOf("ses_ex"))?.name, "named-elsewhere")

      // The name disappears again: the session gets a fresh budget, is exhausted again and reported again.
      seedRegistry({ ses_ex: { directory: DIRECTORY, projectId: "proj_test" } })
      await handleSessionEvent(kind.event("ses_ex"), h.deps)
      assert.equal(claims, 2)
      assert.equal(logsOf(h.logs, "autotitle:exhausted").length, 2, "autotitle:exhausted is logged again for the new streak")
      assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])
      assert.equal(h.stderr.length, 2, "the recurring condition is reported again")
    })
  }

  test("an exhausted session that receives a title from the live lookup leaves the autotitle-failed set and loses its counter", async () => {
    const h = makeHarness()
    let claims = 0
    const attempts = useClaim(h, 1, async () => {
      claims += 1
      throw new Error(`claim exploded ${MARKER}`)
    })
    let liveTitle = ""
    h.deps.describe = {
      maxFailures: DESCRIBE_BUDGET,
      lookup: async () => ({ title: liveTitle, directory: DIRECTORY, projectId: "proj_test" }),
    }

    await handleSessionEvent(bareRenamed("ses_lt"), h.deps)
    assert.equal((await entryOf("ses_lt"))?.name, undefined)
    assert.equal(attempts.get("ses_lt"), 1)
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])

    liveTitle = "live-title"
    const outcome = await handleSessionEvent(bareRenamed("ses_lt"), h.deps)

    assert.equal(outcome?.action, "renamed")
    assert.equal((await entryOf("ses_lt"))?.name, "live-title")
    assert.equal(claims, 1, "the lookup supplied the title, so no claim was made")
    assert.equal(attempts.has("ses_lt"), false, "the counter is removed")
    assert.deepEqual(codes(h.health), [], "the set is empty, so the condition clears")
  })

  test("created path: an exhausted session that receives a title from the live lookup leaves the autotitle-failed set and loses its counter", async () => {
    const h = makeHarness()
    let claims = 0
    const attempts = useClaim(h, 1, async () => {
      claims += 1
      throw new Error(`claim exploded ${MARKER}`)
    })
    let liveTitle = ""
    h.deps.describe = {
      maxFailures: DESCRIBE_BUDGET,
      lookup: async () => ({ title: liveTitle, directory: DIRECTORY, projectId: "proj_test" }),
    }

    await handleSessionEvent(createdBare("ses_ltc"), h.deps)
    assert.equal((await entryOf("ses_ltc"))?.name, undefined)
    assert.equal(attempts.get("ses_ltc"), 1)
    assert.deepEqual(codes(h.health), [AUTOTITLE_CONDITION])

    liveTitle = "live-title"
    const outcome = await handleSessionEvent(createdBare("ses_ltc"), h.deps)

    assert.equal(outcome?.action, "created")
    assert.equal(outcome?.name, "live-title")
    assert.equal((await entryOf("ses_ltc"))?.name, "live-title")
    assert.equal(claims, 1, "the lookup supplied the title, so no claim was made")
    assert.equal(attempts.has("ses_ltc"), false, "the counter is removed")
    assert.deepEqual(codes(h.health), [], "the set is empty, so the condition clears")
  })

  test("created path: a claim that succeeds after a failed attempt names the session and removes its counter", async () => {
    const h = makeHarness()
    let claims = 0
    const attempts = useClaim(h, DEFAULT_MAX_ATTEMPTS, async (_id, candidate) => {
      claims += 1
      if (claims === 1) throw new Error(`claim exploded ${MARKER}`)
      return candidate
    })

    await handleSessionEvent(untitledCreated("ses_cc"), h.deps)
    assert.equal(attempts.get("ses_cc"), 1)
    assert.equal((await entryOf("ses_cc"))?.name, undefined)

    const outcome = await handleSessionEvent(untitledCreated("ses_cc"), h.deps)

    const title = deriveAutoTitle(DIRECTORY, "ses_cc")
    assert.equal(outcome?.action, "created")
    assert.equal(outcome?.name, title)
    assert.equal((await entryOf("ses_cc"))?.name, title)
    assert.equal(claims, 2)
    assert.equal(attempts.has("ses_cc"), false, "the counter is removed once the session is titled")
  })

  // The same "lookup fails for a known entry" rule on the created path: the event proceeds, nothing is raised.
  test("created path: an unnamed EXISTING entry whose lookup fails is registered from its own fields; the failure is logged, no condition", async () => {
    const h = makeHarness()
    seedRegistry({ ses_known: { directory: "/kept/dir", projectId: "kept_proj", summary: "kept" } })
    const lookups = failingLookup(h, DESCRIBE_BUDGET)

    const outcome = await handleSessionEvent(createdBare("ses_known"), h.deps)

    assert.equal(outcome?.action, "created", "the event proceeds instead of being skipped as a hollow registration")
    assert.equal(lookups.calls(), 1)
    const entry = await entryOf("ses_known")
    assert.equal(entry?.directory, "/kept/dir")
    assert.equal(entry?.projectId, "kept_proj")
    assert.equal(entry?.name, undefined)
    const lookup = logsOf(h.logs, "describe:lookup-failed")
    assert.equal(lookup.length, 1)
    assert.equal(lookup[0]?.fields.sessionId, "ses_known")
    assert.equal(logsOf(h.logs, "sync:fail").length, 0)
    assert.deepEqual(codes(h.health), [])
    assert.equal(h.stderr.length, 0)
  })

  // An empty-string name is not a name: the claim must still run (hasName requires a non-empty name).
  const EMPTY_NAME_EVENTS: ReadonlyArray<{ name: string; event: (id: string) => Record<string, unknown> }> = [
    { name: "created", event: untitledCreated },
    { name: "updated", event: untitledUpdate },
  ]
  for (const kind of EMPTY_NAME_EVENTS) {
    test(`${kind.name}: an entry whose name is the empty string is unnamed, so an auto-title claim is attempted and names it`, async () => {
      const h = makeHarness()
      seedRegistry({ ses_empty: { name: "", directory: DIRECTORY, projectId: "proj_test" } })
      const claimed: string[] = []
      useClaim(h, DEFAULT_MAX_ATTEMPTS, async (id, candidate) => {
        claimed.push(id)
        return candidate
      })

      await handleSessionEvent(kind.event("ses_empty"), h.deps)

      assert.deepEqual(claimed, ["ses_empty"])
      assert.equal((await entryOf("ses_empty"))?.name, deriveAutoTitle(DIRECTORY, "ses_empty"))
    })
  }

  const LOOKUP_RESET_STEPS: ReadonlyArray<{ name: string; step: (h: Harness) => Promise<void> }> = [
    {
      name: "found named",
      step: async (h) => {
        seedRegistry({ ses_l: { name: "named-elsewhere", summary: "kept" } })
        await handleSessionEvent(bareRenamed("ses_l"), h.deps)
      },
    },
    {
      name: "renamed with a title",
      step: async (h) => {
        await handleSessionEvent(renamedEvent("ses_l", "new-name"), h.deps)
      },
    },
  ]

  for (const reset of LOOKUP_RESET_STEPS) {
    test(`describe:lookup-failed dedupe and the lookup count reset when the session is ${reset.name}`, async () => {
      const h = makeHarness()
      seedRegistry({ ses_l: { summary: "kept" } })
      failingLookup(h, DESCRIBE_BUDGET)

      await handleSessionEvent(bareRenamed("ses_l"), h.deps)
      assert.equal(logsOf(h.logs, "describe:lookup-failed").length, 1)
      assert.equal(h.health.lookupFailureCount("ses_l"), 1)

      await reset.step(h)
      assert.equal(h.health.lookupFailureCount("ses_l"), 0, "the lookup count is reset")

      // The session is unnamed again: its next failure streak is logged once more.
      seedRegistry({ ses_l: { summary: "kept" } })
      await handleSessionEvent(bareRenamed("ses_l"), h.deps)
      assert.equal(logsOf(h.logs, "describe:lookup-failed").length, 2)
      assert.equal(h.health.lookupFailureCount("ses_l"), 1)
    })
  }
})

// ---------------------------------------------------------------------------
// Knob and setup() wiring
// ---------------------------------------------------------------------------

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

  test("setup wires a budget of 1: exactly one claim, then the session is exhausted and no further claim is made", async () => {
    process.env[MAX_ATTEMPTS_VAR] = "1"
    mock.method(process.stderr, "write", () => true)
    const drained = deferred()
    const getArgs: unknown[] = []
    const updateArgs: unknown[] = []
    const ctx = parkedCtx(
      undefined,
      {
        get: async (input) => {
          getArgs.push(input)
          return { title: "" }
        },
        update: async (input) => {
          updateArgs.push(input)
          throw new Error(`update exploded ${MARKER}`)
        },
      },
      Array.from({ length: 3 }, () => untitledUpdate("ses_one")),
      drained.resolve,
    )

    const dispose = await plugin.setup(ctx)
    try {
      await awaitReady(drained.promise, "event stream drained")
    } finally {
      await dispose()
    }

    assert.deepEqual(
      updateArgs,
      [{ sessionID: "ses_one", title: deriveAutoTitle(DIRECTORY, "ses_one") }],
      "session.update gets the session id and the derived title",
    )
    assert.deepEqual(
      getArgs,
      Array.from({ length: 4 }, () => ({ sessionID: "ses_one" })),
      "three registration lookups (one per event) plus one claim read, each passing the session id only",
    )
    const logText = readFileSync(join(stateDir, LOG_FILENAME), "utf8")
    assert.equal(logText.split("\n").filter((l) => l.includes('"autotitle:exhausted"')).length, 1)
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
    const drained = deferred()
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
      drained.resolve,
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
    const drained = deferred()
    const getArgs: unknown[] = []
    const ctx = parkedCtx(
      undefined,
      {
        get: async (input) => {
          getArgs.push(input)
          throw new Error(`get exploded ${MARKER}`)
        },
        update: async () => undefined,
      },
      Array.from({ length: 6 }, () => bareRenamed("ses_getfail")),
      drained.resolve,
    )

    const dispose = await plugin.setup(ctx)
    try {
      await awaitReady(drained.promise, "event stream drained")
    } finally {
      await dispose()
    }

    assert.deepEqual(
      getArgs,
      [{ sessionID: "ses_getfail" }, { sessionID: "ses_getfail" }],
      "each lookup calls session.get with the session id only",
    )
    const logText = readFileSync(join(stateDir, LOG_FILENAME), "utf8")
    assert.equal(logText.includes(MARKER), false)
    assert.equal(logText.split("\n").filter((l) => l.includes('"describe:exhausted"')).length, 1)
  })

  test("two independent per-session counters: a failing session.get on an unnamed session that has an entry costs up to twice the budget (the lookup and the claim each read the session)", async () => {
    process.env[MAX_ATTEMPTS_VAR] = "3"
    const stderrLines: string[] = []
    mock.method(process.stderr, "write", (chunk: unknown) => {
      const text = String(chunk)
      if (text.startsWith("session-registry-sync: DEGRADED")) stderrLines.push(text)
      return true
    })
    seedRegistry({ ses_twice: { summary: "kept" } })
    const drained = deferred()
    const getArgs: unknown[] = []
    let updates = 0
    const ctx = parkedCtx(
      undefined,
      {
        get: async (input) => {
          getArgs.push(input)
          throw new Error(`get exploded ${MARKER}`)
        },
        update: async () => {
          updates += 1
        },
      },
      Array.from({ length: 8 }, () => bareRenamed("ses_twice")),
      drained.resolve,
    )

    const dispose = await plugin.setup(ctx)
    try {
      await awaitReady(drained.promise, "event stream drained")
    } finally {
      await dispose()
    }

    assert.deepEqual(
      getArgs,
      Array.from({ length: 6 }, () => ({ sessionID: "ses_twice" })),
      "3 failed lookups plus 3 failed claim reads, each passing the session id only, then neither is asked again",
    )
    assert.equal(updates, 0, "a claim whose read fails never reaches session.update")
    const lines = readFileSync(join(stateDir, LOG_FILENAME), "utf8")
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    const of = (event: string) => lines.filter((l) => l.event === event)
    assert.equal(of("describe:exhausted").length, 1)
    assert.equal(of("describe:lookup-failed").length, 1, "the lookup streak logs its first failure only")
    assert.deepEqual(of("autotitle:fail").map((l) => l.attempt), [1, 2, 3])
    for (const l of of("autotitle:fail")) assert.equal(l.remediation, EXPECTED_AUTOTITLE_REMEDIATION)
    assert.equal(of("autotitle:exhausted").length, 1)
    assert.equal(stderrLines.length, 1)
    assert.ok(stderrLines[0]?.includes(`DEGRADED ${AUTOTITLE_CONDITION}`))
    assert.equal((await entryOf("ses_twice"))?.name, undefined)
    assert.equal(JSON.stringify(lines).includes(MARKER), false)
  })

  test("restarting resets the budgets: a new setup asks the host again for a session whose lookup budget was spent and retries a spent auto-title claim", async () => {
    process.env[MAX_ATTEMPTS_VAR] = "1"
    mock.method(process.stderr, "write", () => true)
    let gets = 0
    let updates = 0
    const run = async (events: ReadonlyArray<Record<string, unknown>>, session: Partial<SyncPluginContext["session"]>) => {
      const drained = deferred()
      const dispose = await plugin.setup(parkedCtx(undefined, session, events, drained.resolve))
      try {
        await awaitReady(drained.promise, "event stream drained")
      } finally {
        await dispose()
      }
    }
    const failingGet: Partial<SyncPluginContext["session"]> = {
      get: async () => {
        gets += 1
        throw new Error(`get exploded ${MARKER}`)
      },
      update: async () => undefined,
    }
    const failingUpdate: Partial<SyncPluginContext["session"]> = {
      get: async () => ({ title: "" }),
      update: async () => {
        updates += 1
        throw new Error(`update exploded ${MARKER}`)
      },
    }
    const lookupEvents = Array.from({ length: 3 }, () => bareRenamed("ses_restart_get"))
    const claimEvents = Array.from({ length: 3 }, () => untitledUpdate("ses_restart_claim"))

    await run(lookupEvents, failingGet)
    assert.equal(gets, 1, "the budget of 1 is spent within one run")
    await run(lookupEvents, failingGet)
    assert.equal(gets, 2, "a restart resets the lookup budget")

    await run(claimEvents, failingUpdate)
    assert.equal(updates, 1, "the budget of 1 is spent within one run")
    await run(claimEvents, failingUpdate)
    assert.equal(updates, 2, "a restart resets the auto-title budget")
  })

  test("setup claim never overwrites a title the host already has (session.update is not called)", async () => {
    const drained = deferred()
    let gets = 0
    let updates = 0
    const getArgs: unknown[] = []
    const ctx = parkedCtx(
      undefined,
      {
        // Call 1 is the registration lookup (still untitled); call 2 is the claim, by which time
        // the host session has been titled by someone else.
        get: async (input) => {
          getArgs.push(input)
          gets += 1
          return gets === 1 ? { title: "" } : { title: "host-title" }
        },
        update: async () => {
          updates += 1
          return undefined
        },
      },
      [untitledCreated("ses_host")],
      drained.resolve,
    )

    const dispose = await plugin.setup(ctx)
    try {
      await awaitReady(drained.promise, "event stream drained")
    } finally {
      await dispose()
    }

    assert.equal(gets, 2)
    assert.deepEqual(getArgs, [{ sessionID: "ses_host" }, { sessionID: "ses_host" }], "both reads pass the session id only")
    assert.equal(updates, 0)
    assert.equal((await entryOf("ses_host"))?.name, "host-title")
  })

  test("setup claim treats a whitespace-only host title as untitled: session.update is called once and the entry gets the derived title", async () => {
    const drained = deferred()
    const getArgs: unknown[] = []
    const updates: Array<{ sessionID: string; title?: string }> = []
    const ctx = parkedCtx(
      undefined,
      {
        get: async (input) => {
          getArgs.push(input)
          return { title: "   " }
        },
        update: async (input) => {
          updates.push(input)
          return undefined
        },
      },
      [untitledCreated("ses_blank")],
      drained.resolve,
    )

    const dispose = await plugin.setup(ctx)
    try {
      await awaitReady(drained.promise, "event stream drained")
    } finally {
      await dispose()
    }

    const derived = deriveAutoTitle(DIRECTORY, "ses_blank")
    assert.deepEqual(
      getArgs,
      [{ sessionID: "ses_blank" }, { sessionID: "ses_blank" }],
      "the registration lookup and the claim each read the session, passing the session id only",
    )
    assert.deepEqual(updates, [{ sessionID: "ses_blank", title: derived }])
    assert.equal((await entryOf("ses_blank"))?.name, derived)
  })

  test("a host without session.get/update keeps the single autotitle:unavailable log", async () => {
    const dispose = await plugin.setup(parkedCtx())
    await dispose()

    const lines = readFileSync(join(stateDir, LOG_FILENAME), "utf8").trim().split("\n")
    const unavailable = lines.filter((l) => (JSON.parse(l) as { event: string }).event === "autotitle:unavailable")
    assert.equal(unavailable.length, 1)
  })

  // Auto-title and lookup are wired only when the host offers BOTH session.get and session.update.
  const PARTIAL_HOSTS: ReadonlyArray<{ name: string; method: "get" | "update" }> = [
    { name: "only session.get", method: "get" },
    { name: "only session.update", method: "update" },
  ]
  for (const host of PARTIAL_HOSTS) {
    test(`a host with ${host.name}: one autotitle:unavailable log, no host call, the session still registers unnamed`, async () => {
      mock.method(process.stderr, "write", () => true)
      const drained = deferred()
      let hostCalls = 0
      const dispose = await plugin.setup(
        parkedCtx(
          undefined,
          {
            [host.method]: async () => {
              hostCalls += 1
              return { title: "" }
            },
          },
          [untitledCreated("ses_partial_host")],
          drained.resolve,
        ),
      )
      try {
        await awaitReady(drained.promise, "event stream drained")
      } finally {
        await dispose()
      }

      const events = readFileSync(join(stateDir, LOG_FILENAME), "utf8")
        .trim()
        .split("\n")
        .map((l) => (JSON.parse(l) as { event: string }).event)
      assert.equal(events.filter((e) => e === "autotitle:unavailable").length, 1)
      assert.equal(events.includes("sync:fail"), false)
      assert.equal(events.filter((e) => e.startsWith("autotitle:") && e !== "autotitle:unavailable").length, 0)
      assert.equal(hostCalls, 0, "neither the claim nor the lookup is wired")
      const entry = await entryOf("ses_partial_host")
      assert.equal(entry?.directory, DIRECTORY)
      assert.equal(entry?.name, undefined)
    })
  }

  test("setup on a host without session.get/update: an untitled session registers unnamed, nothing degrades, one autotitle:unavailable log", async () => {
    const stderrLines: string[] = []
    mock.method(process.stderr, "write", (chunk: unknown) => {
      stderrLines.push(String(chunk))
      return true
    })
    const drained = deferred()
    const captured: { tool?: SyncToolDefinition } = {}
    const ctx = parkedCtx(captured, {}, [untitledCreated("ses_nohost"), untitledUpdate("ses_nohost")], drained.resolve)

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
