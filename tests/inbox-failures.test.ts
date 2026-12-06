/**
 * Inbox failure tests: the messages directory listing, request-file reads and
 * answer writes must never fail silently.
 *
 * - readdir failure other than ENOENT -> `inbox:readdir-fail` once per streak
 *   plus the `inbox-unreadable` health condition (stderr line + banner).
 * - torn / invalid request file -> `inbox:request-invalid` once per file
 *   signature, log-only (no stderr, no condition, no response file), never
 *   re-read while unchanged, never any file content in the output.
 * - answer write failure -> `inbox:response-write-fail` once per streak plus
 *   the `inbox-response-write-failed` condition; the answer is retried each
 *   tick until it lands or the request timeout elapses (`inbox:response-dropped`),
 *   and the target session is never asked twice.
 *
 * Isolation: a fresh temp state dir per test, injected stderr, deterministic
 * ticks (startInbox returns its tick), bounded readiness waits, an injected
 * clock for expiry. No sleeps.
 */

import assert from "node:assert/strict"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  promises as fsPromises,
} from "node:fs"
import { join } from "node:path"
import { afterEach, describe, mock, test } from "node:test"

import {
  createFindSessionTool,
  startInbox,
  type InboxOptions,
  type SyncPluginContext,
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

const MARKER = "SRS_INBOX_CONTENT_MARKER_5c1e"
const OWNED_SESSION = "ses_owned"
const FOREIGN_SESSION = "ses_foreign"
const REPLY_TEXT = "the target answered"
const QUESTION_TEXT = "what is your status?"
/** The harness daemon id; registry entries stamped with it are owned by the watcher under test. */
const OWN_DAEMON = "loud-test-daemon"
const REQUEST_TIMEOUT_MS = 60_000
const FIXED_MTIME_SECONDS = 1_700_000_000
/** Ticks driven per streak assertion: enough to show a streak logs once, not once per tick. */
const MANY_TICKS = 8

let stateDir = ""
installStateDirHooks("srs-inbox-", (dir) => {
  stateDir = dir
})

const messagesDir = (): string => join(stateDir, "messages")
const reqPath = (id: string): string => join(messagesDir(), `${id}.req.json`)
const resPath = (id: string): string => join(messagesDir(), `${id}.res.json`)

function writeRegistry(): void {
  const entry = (sessionId: string, daemonId: string): Record<string, unknown> => ({
    sessionId,
    name: sessionId,
    summary: "s",
    directory: "/d",
    projectId: "p",
    daemonId,
    registeredAt: 1,
    updatedAt: Date.now(),
  })
  writeFileSync(
    join(stateDir, "agents-registry.json"),
    JSON.stringify({
      version: 1,
      sessions: {
        [OWNED_SESSION]: entry(OWNED_SESSION, OWN_DAEMON),
        [FOREIGN_SESSION]: entry(FOREIGN_SESSION, "some-other-daemon"),
      },
    }),
  )
}

function writeRequest(id: string, toSessionId: string, question = QUESTION_TEXT): void {
  mkdirSync(messagesDir(), { recursive: true })
  writeFileSync(reqPath(id), JSON.stringify({ requestId: id, toSessionId, question }))
}

interface Answerer {
  ctx: SyncPluginContext
  prompts: string[]
}

/** Target session that records prompts and answers every one with REPLY_TEXT. */
function answeringCtx(onPrompt?: () => void): Answerer {
  const prompts: string[] = []
  const base = parkedCtx()
  return {
    prompts,
    ctx: {
      ...base,
      session: {
        prompt: async (input) => {
          prompts.push(input.text)
          onPrompt?.()
          return undefined
        },
        context: async () => [
          {
            type: "assistant",
            time: { created: Number.MAX_SAFE_INTEGER },
            content: [{ type: "text", text: REPLY_TEXT }],
          },
        ],
      },
    },
  }
}

interface Watcher extends Harness {
  tick: () => Promise<void>
  /** Resolves once at least `count` log lines named `event` exist (checks lines already logged). */
  waitFor: (event: string, count?: number) => Promise<void>
  logsNamed: (event: string) => LogRecord[]
}

const disposers: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((d) => d()))
})

function startWatcher(ctx: SyncPluginContext, options?: InboxOptions): Watcher {
  const waiters: Array<{ event: string; count: number; resolve: () => void }> = []
  const harness = makeHarness(() => {
    for (const w of waiters) if (harness.logs.filter((l) => l.event === w.event).length >= w.count) w.resolve()
  })
  const env = { ...process.env, SESSION_REGISTRY_SYNC_STATE_DIR: stateDir }
  const tick = startInbox(ctx, harness.deps, env, (task) => disposers.push(task), {
    responsePollMs: 0,
    ...options,
  })
  const logsNamed = (event: string): LogRecord[] => harness.logs.filter((l) => l.event === event)
  const waitFor = (event: string, count = 1): Promise<void> => {
    const ready = deferred()
    waiters.push({ event, count, resolve: ready.resolve })
    if (logsNamed(event).length >= count) ready.resolve()
    return awaitReady(ready.promise, `${count} x ${event} log line(s)`)
  }
  return { ...harness, tick, waitFor, logsNamed }
}

async function ticks(watcher: Watcher, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await watcher.tick()
}

function readResponse(id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resPath(id), "utf8")) as Record<string, unknown>
}

function fakeClock(): { now: () => number; advance: (ms: number) => void } {
  let t = 1_000_000
  return { now: () => t, advance: (ms) => void (t += ms) }
}

// ---------------------------------------------------------------------------
// Row 06: messages directory listing
// ---------------------------------------------------------------------------

describe("inbox readdir failures", () => {
  test("a missing messages dir is the normal not-yet-created state: no log, no stderr, no condition", async () => {
    const w = startWatcher(parkedCtx())
    await ticks(w, MANY_TICKS)
    assert.deepEqual(w.logs, [])
    assert.deepEqual(w.stderr, [])
    assert.deepEqual(w.health.snapshot(), [])
  })

  test("an unreadable messages dir logs once per streak, is loud, shows in the banner, and a good read clears it", async () => {
    writeFileSync(messagesDir(), `${MARKER} not a directory`)
    const w = startWatcher(parkedCtx())
    await ticks(w, MANY_TICKS)

    assert.equal(w.logsNamed("inbox:readdir-fail").length, 1, "one log line for the whole streak")
    const fields = w.logsNamed("inbox:readdir-fail")[0]?.fields ?? {}
    assert.equal(fields.code, "ENOTDIR")
    assert.equal(fields.component, "session-registry-sync")
    assert.equal(fields.path, messagesDir())
    assert.ok(String(fields.error).length > 0, "error name present")
    assert.ok(String(fields.remediation).length > 0, "remediation present")
    assert.equal(w.stderr.length, 1, "one stderr line for the whole streak")
    assert.ok(w.stderr[0]?.startsWith("session-registry-sync: DEGRADED inbox-unreadable: "), w.stderr[0])
    assert.ok(w.stderr[0]?.includes(messagesDir()))
    assert.ok(w.stderr[0]?.includes("ENOTDIR"))
    assert.deepEqual(codes(w.health), ["inbox-unreadable"])

    const banner = await createFindSessionTool(w.deps).execute({ name: "anything" }, { sessionID: "ses_self" })
    assert.ok(
      banner.content.startsWith("WARNING: session-registry-sync degraded (inbox-unreadable, since "),
      banner.content,
    )

    rmSync(messagesDir())
    mkdirSync(messagesDir())
    await w.tick()
    assert.deepEqual(w.health.snapshot(), [], "a successful listing clears the condition")
    assert.equal(w.logsNamed("inbox:readdir-fail").length, 1)

    rmSync(messagesDir(), { recursive: true })
    writeFileSync(messagesDir(), "broken again")
    await ticks(w, 2)
    assert.equal(w.logsNamed("inbox:readdir-fail").length, 2, "a new streak logs again")
    assert.equal(w.stderr.length, 2, "a new transition is reported again")
  })

  test("ENOENT after a failure streak clears the condition quietly and a later failure reports again", async () => {
    writeFileSync(messagesDir(), "broken")
    const w = startWatcher(parkedCtx())
    await ticks(w, 2)
    assert.deepEqual(codes(w.health), ["inbox-unreadable"])

    rmSync(messagesDir())
    await w.tick()
    assert.deepEqual(w.health.snapshot(), [], "ENOENT is the normal state and clears the condition")
    assert.equal(w.logsNamed("inbox:readdir-fail").length, 1, "ENOENT itself logs nothing")
    assert.equal(w.stderr.length, 1)

    writeFileSync(messagesDir(), "broken once more")
    await ticks(w, 2)
    assert.equal(w.logsNamed("inbox:readdir-fail").length, 2)
    assert.equal(w.stderr.length, 2)
  })
})

// ---------------------------------------------------------------------------
// Row 07: torn / invalid request files
// ---------------------------------------------------------------------------

const INVALID_REQUESTS: ReadonlyArray<{ name: string; file: string; content: string; causeClass: string }> = [
  { name: "truncated JSON", file: "torn", content: `{"toSessionId":"${OWNED_SESSION}","question":"${MARKER} part`, causeClass: "invalid JSON" },
  { name: "missing question", file: "noq", content: JSON.stringify({ toSessionId: OWNED_SESSION, note: MARKER }), causeClass: "missing question" },
  { name: "non-string question", file: "numq", content: JSON.stringify({ toSessionId: OWNED_SESSION, question: 42, note: MARKER }), causeClass: "missing question" },
  { name: "empty question", file: "emptyq", content: JSON.stringify({ toSessionId: OWNED_SESSION, question: "", note: MARKER }), causeClass: "missing question" },
  { name: "missing toSessionId", file: "nosid", content: JSON.stringify({ question: MARKER }), causeClass: "missing toSessionId" },
  { name: "empty toSessionId", file: "emptysid", content: JSON.stringify({ toSessionId: "", question: MARKER }), causeClass: "missing toSessionId" },
  { name: "array root", file: "arr", content: JSON.stringify([MARKER]), causeClass: "root is not an object" },
  { name: "null root", file: "nul", content: "null", causeClass: "root is not an object" },
  { name: "string root", file: "str", content: JSON.stringify(MARKER), causeClass: "root is not an object" },
]

/** Spy on every file read under the messages dir (the registry file is not counted). */
function spyRequestReads(): (id: string) => number {
  const original = fsPromises.readFile.bind(fsPromises)
  const reads: string[] = []
  mock.method(fsPromises, "readFile", (...args: Parameters<typeof fsPromises.readFile>) => {
    reads.push(String(args[0]))
    return original(...args)
  })
  return (id) => reads.filter((p) => p === reqPath(id)).length
}

describe("invalid request files are logged once, never re-read, never content-leaking", () => {
  test("every invalid shape: one request-invalid log per file with the right cause class, log-only", async () => {
    writeRegistry()
    mkdirSync(messagesDir(), { recursive: true })
    for (const c of INVALID_REQUESTS) writeFileSync(reqPath(c.file), c.content)
    const readsOf = spyRequestReads()
    const w = startWatcher(parkedCtx())
    await ticks(w, MANY_TICKS)

    const invalidLogs = w.logsNamed("inbox:request-invalid")
    assert.equal(invalidLogs.length, INVALID_REQUESTS.length, "exactly one log per file over many ticks")
    for (const c of INVALID_REQUESTS) {
      const records = invalidLogs.filter((l) => l.fields.file === `${c.file}.req.json`)
      assert.equal(records.length, 1, `${c.name}: one log line`)
      const fields = records[0]?.fields ?? {}
      assert.equal(fields.causeClass, c.causeClass, c.name)
      assert.equal(fields.component, "session-registry-sync")
      assert.ok(String(fields.remediation).length > 0, "remediation present")
      assert.equal(readsOf(c.file), 1, `${c.name}: read once, not once per tick`)
    }
    const everything = JSON.stringify(w.logs) + w.stderr.join("\n")
    assert.ok(!everything.includes(MARKER), "no file content in logs or stderr")
    assert.ok(!everything.includes("Unexpected"), "no raw JSON.parse message")
    assert.deepEqual(w.stderr, [], "log-only: no stderr line")
    assert.deepEqual(w.health.snapshot(), [], "log-only: no health condition")
    assert.deepEqual(
      readdirSync(messagesDir()).filter((f) => f.endsWith(".res.json")),
      [],
      "no response file is written for an unparseable request",
    )
  })

  test("a rewritten file is re-judged: a completed valid request owned by this daemon is processed normally", async () => {
    writeRegistry()
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("torn"), `{"toSessionId":"${OWNED_SESSION}","question":"half`)
    const answerer = answeringCtx()
    const readsOf = spyRequestReads()
    const w = startWatcher(answerer.ctx)
    await ticks(w, 3)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1)
    assert.equal(readsOf("torn"), 1)
    assert.deepEqual(answerer.prompts, [])

    writeRequest("torn", OWNED_SESSION)
    await w.tick()
    await w.waitFor("inbox:response-written")
    assert.deepEqual(answerer.prompts, [QUESTION_TEXT])
    assert.equal(readResponse("torn").reply, REPLY_TEXT)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1, "the valid rewrite is not logged invalid")
  })

  test("a rewrite that is still invalid is re-judged and logged again; a changed mtime alone is a new signature", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("bad"), "{ torn")
    utimesSync(reqPath("bad"), FIXED_MTIME_SECONDS, FIXED_MTIME_SECONDS)
    const readsOf = spyRequestReads()
    const w = startWatcher(parkedCtx())
    await ticks(w, 3)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1)
    assert.equal(readsOf("bad"), 1)

    utimesSync(reqPath("bad"), FIXED_MTIME_SECONDS + 10, FIXED_MTIME_SECONDS + 10)
    await ticks(w, 3)
    assert.equal(readsOf("bad"), 2, "same size, new mtime: re-read once")
    assert.equal(w.logsNamed("inbox:request-invalid").length, 2, "a changed signature is logged again")

    writeFileSync(reqPath("bad"), "{ torn, and longer now")
    await ticks(w, 3)
    assert.equal(readsOf("bad"), 3, "new size: re-read once")
    assert.equal(w.logsNamed("inbox:request-invalid").length, 3)
  })

  test("a deleted invalid file is pruned: an identically re-created one is judged and logged again", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    const create = (): void => {
      writeFileSync(reqPath("bad"), "{ torn")
      utimesSync(reqPath("bad"), FIXED_MTIME_SECONDS, FIXED_MTIME_SECONDS)
    }
    create()
    const w = startWatcher(parkedCtx())
    await ticks(w, 3)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1)

    rmSync(reqPath("bad"))
    await w.tick()
    create()
    assert.equal(statSync(reqPath("bad")).mtimeMs, FIXED_MTIME_SECONDS * 1000, "identical signature on re-creation")
    await ticks(w, 3)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 2, "pruned entry: the same-named file is judged afresh")
  })

  test("a present but unreadable request file logs once per streak with the errno code, log-only", async () => {
    mkdirSync(reqPath("dirreq"), { recursive: true })
    const w = startWatcher(parkedCtx())
    await ticks(w, MANY_TICKS)

    const records = w.logsNamed("inbox:request-invalid")
    assert.equal(records.length, 1, "one log line for the whole streak")
    assert.equal(records[0]?.fields.file, "dirreq.req.json")
    assert.equal(records[0]?.fields.causeClass, "unreadable")
    assert.equal(records[0]?.fields.code, "EISDIR")
    assert.deepEqual(w.stderr, [])
    assert.deepEqual(w.health.snapshot(), [])

    rmSync(reqPath("dirreq"), { recursive: true })
    writeFileSync(reqPath("dirreq"), "{ torn")
    await w.tick()
    assert.equal(w.logsNamed("inbox:request-invalid").length, 2, "the new condition is a new streak")
    assert.equal(w.logsNamed("inbox:request-invalid")[1]?.fields.causeClass, "invalid JSON")
  })
})

// ---------------------------------------------------------------------------
// Row 04: answer write failures
// ---------------------------------------------------------------------------

/** Make every `.res.json` rename fail with EIO while `state.blocked` is true; other renames pass through. */
function blockResponseRenames(): { blocked: boolean; attempts: number } {
  const state = { blocked: true, attempts: 0 }
  const original = fsPromises.rename.bind(fsPromises)
  mock.method(fsPromises, "rename", async (from: string, to: string) => {
    if (String(to).endsWith(".res.json")) {
      state.attempts += 1
      if (state.blocked) throw Object.assign(new Error("simulated write failure"), { code: "EIO" })
    }
    return original(from, to)
  })
  return state
}

describe("a failed answer write is retried, loud, and never re-asks the target", () => {
  test("happy path: an owned request is answered and the response file carries the reply", async () => {
    writeRegistry()
    writeRequest("req_ok", OWNED_SESSION)
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await w.tick()
    await w.waitFor("inbox:response-written")
    assert.deepEqual(answerer.prompts, [QUESTION_TEXT])
    const response = readResponse("req_ok")
    assert.equal(response.requestId, "req_ok")
    assert.equal(response.reply, REPLY_TEXT)
    assert.equal(w.logsNamed("inbox:response-written")[0]?.fields.retry, false)
    assert.deepEqual(w.stderr, [])
    assert.deepEqual(w.health.snapshot(), [])
    await ticks(w, 3)
    assert.equal(answerer.prompts.length, 1, "an answered request is never re-asked")
  })

  test("a request for another daemon's session is ignored", async () => {
    writeRegistry()
    writeRequest("req_foreign", FOREIGN_SESSION)
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await ticks(w, MANY_TICKS)
    assert.deepEqual(answerer.prompts, [])
    assert.equal(existsSync(resPath("req_foreign")), false)
    assert.deepEqual(w.logs, [])
  })

  test("write failure: one log + one stderr line per streak, banner, one prompt, retry each tick, success clears", async () => {
    writeRegistry()
    writeRequest("req_1", OWNED_SESSION)
    const renames = blockResponseRenames()
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await w.tick()
    await w.waitFor("inbox:response-write-fail")
    await ticks(w, MANY_TICKS)

    assert.equal(w.logsNamed("inbox:response-write-fail").length, 1, "one log line for the whole streak")
    const fields = w.logsNamed("inbox:response-write-fail")[0]?.fields ?? {}
    assert.equal(fields.requestId, "req_1")
    assert.equal(fields.code, "EIO")
    assert.equal(fields.component, "session-registry-sync")
    assert.equal(fields.path, resPath("req_1"))
    assert.ok(String(fields.remediation).length > 0)
    assert.equal(w.stderr.length, 1, "one stderr line for the whole streak")
    assert.ok(w.stderr[0]?.startsWith("session-registry-sync: DEGRADED inbox-response-write-failed: "), w.stderr[0])
    assert.ok(w.stderr[0]?.includes("req_1"))
    assert.ok(w.stderr[0]?.includes("EIO"))
    assert.deepEqual(codes(w.health), ["inbox-response-write-failed"])
    const banner = await createFindSessionTool(w.deps).execute({ name: "anything" }, { sessionID: "ses_self" })
    assert.ok(
      banner.content.startsWith("WARNING: session-registry-sync degraded (inbox-response-write-failed, since "),
      banner.content,
    )
    assert.equal(answerer.prompts.length, 1, "the target is prompted exactly once across many ticks")
    assert.equal(renames.attempts, 1 + MANY_TICKS, "the write is retried on each following tick")
    assert.equal(existsSync(resPath("req_1")), false)

    renames.blocked = false
    await w.tick()
    assert.equal(readResponse("req_1").reply, REPLY_TEXT, "the retained answer is written once the blocker is gone")
    assert.deepEqual(w.health.snapshot(), [], "a successful response write clears the condition")
    assert.equal(w.logsNamed("inbox:response-written").length, 1)
    assert.equal(w.logsNamed("inbox:response-written")[0]?.fields.retry, true)
    await ticks(w, 3)
    assert.equal(answerer.prompts.length, 1)
    assert.equal(w.stderr.length, 1, "recovery adds no stderr line")
  })

  test("a real filesystem blocker (a directory at the response path) fails with EISDIR and recovers when removed", async () => {
    writeRegistry()
    writeRequest("req_dir", OWNED_SESSION)
    const answerer = answeringCtx(() => {
      mkdirSync(join(resPath("req_dir"), "keep"), { recursive: true })
    })
    const w = startWatcher(answerer.ctx)
    await w.tick()
    await w.waitFor("inbox:response-write-fail")
    assert.equal(w.logsNamed("inbox:response-write-fail")[0]?.fields.code, "EISDIR")
    await ticks(w, 3)
    assert.equal(w.logsNamed("inbox:response-write-fail").length, 1)
    assert.equal(answerer.prompts.length, 1)

    rmSync(resPath("req_dir"), { recursive: true })
    await w.tick()
    assert.equal(readResponse("req_dir").reply, REPLY_TEXT)
    assert.deepEqual(w.health.snapshot(), [])
  })

  test("expiry: the answer is dropped loudly after the request timeout and the target is still not re-asked", async () => {
    writeRegistry()
    writeRequest("req_exp", OWNED_SESSION)
    const renames = blockResponseRenames()
    const clock = fakeClock()
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx, { now: clock.now, requestTimeoutMs: REQUEST_TIMEOUT_MS })
    await w.tick()
    await w.waitFor("inbox:response-write-fail")

    clock.advance(REQUEST_TIMEOUT_MS - 1)
    await w.tick()
    assert.equal(w.logsNamed("inbox:response-dropped").length, 0, "still within the timeout: keep retrying")
    clock.advance(1)
    await w.tick()
    assert.equal(w.logsNamed("inbox:response-dropped").length, 1)
    assert.equal(w.logsNamed("inbox:response-dropped")[0]?.fields.requestId, "req_exp")
    assert.equal(w.stderr.length, 2, "the permanent loss is one more loud stderr line")
    assert.ok(w.stderr[1]?.startsWith("session-registry-sync: ERROR "), w.stderr[1])
    assert.ok(w.stderr[1]?.includes("req_exp"))
    assert.ok(w.stderr[1]?.includes("dropped"))
    assert.deepEqual(codes(w.health), ["inbox-response-write-failed"], "stays degraded until a response write succeeds")

    const attemptsAtDrop = renames.attempts
    await ticks(w, MANY_TICKS)
    assert.equal(renames.attempts, attemptsAtDrop, "a dropped answer is not written again")
    assert.equal(answerer.prompts.length, 1, "the still-present request is not re-asked")
    assert.equal(w.logsNamed("inbox:response-dropped").length, 1)
    assert.equal(w.stderr.length, 2)

    // Pruning: once the request file leaves the listing, the same id is a fresh request.
    rmSync(reqPath("req_exp"))
    await w.tick()
    renames.blocked = false
    writeRequest("req_exp", OWNED_SESSION)
    await w.tick()
    await w.waitFor("inbox:response-written")
    assert.equal(answerer.prompts.length, 2, "a re-created request is processed again after pruning")
    assert.deepEqual(w.health.snapshot(), [], "the next successful response write clears the condition")
  })
})
