/**
 * Inbox failure tests: the messages directory listing, request-file reads and
 * answer writes must never fail silently.
 *
 * - readdir failure other than ENOENT -> `inbox:readdir-fail` once per streak
 *   plus the `inbox-unreadable` health condition (stderr line + banner).
 * - torn / invalid request file -> `inbox:request-invalid` once per file
 *   signature (the lstat's size + mtime), log-only (no stderr, no condition,
 *   no response file), never re-read while unchanged, never any file content
 *   in the output. A file is 'unreadable' when lstat, open, fstat, read or
 *   close fails with an error other than ENOENT (each of the five sources is
 *   exercised with EIO or EACCES/EMFILE); it is retried every tick and logged
 *   once per consecutive errno code per file (a change of code is logged
 *   again). ENOENT from any of the five sources drops the entry. A rewrite
 *   that changes size or mtime is judged again, including one that lands
 *   while the file is being read.
 * - every logged invalid-request line (including unreadable files) counts
 *   toward a per-streak cap (a cap, one suppressed line, one streak-end
 *   summary). Entries whose id is being asked, abandoned, waiting for a write
 *   retry or already answered (`<id>.res.json` listed) are neither lstat'ed,
 *   opened nor judged, even when their request file is invalid (one test per
 *   state). Entries the lstat identifies as non-regular (FIFO, symlink,
 *   directory; the open spy asserts zero opens of each) or oversize are never
 *   opened; any other entry is opened
 *   (O_NONBLOCK, O_NOFOLLOW), re-checked with fstat, and read for at most
 *   min(fstat size, cap) + 1 bytes, so content read beyond the cap is 'too
 *   large' while growth after the fstat of a file below the cap is judged as
 *   read; a non-regular entry swapped in after the lstat is rejected by the
 *   fstat check, and a symlink swapped in fails the open (ELOOP, or EMLINK on
 *   platforms that report it so) and is logged 'unreadable'. Overlapping
 *   ticks are skipped.
 * - answer write failure -> `inbox:response-write-fail` once per failed answer
 *   (request id); the DEGRADED stderr line and the
 *   `inbox-response-write-failed` condition are once per transition. The answer
 *   is retried each tick until it lands or the request timeout elapses
 *   (`inbox:response-dropped`). The target session is not asked a second time
 *   for the same request id while its answer is pending or after a drop,
 *   until the request file is removed (a re-created request file is a new
 *   request and is asked again).
 *
 * Isolation: a fresh temp state dir per test, injected stderr, deterministic
 * ticks (startInbox returns its tick), bounded readiness waits, an injected
 * clock for expiry. No sleeps.
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  promises as fsPromises,
} from "node:fs"
import { basename, join } from "node:path"
import { afterEach, describe, mock, test } from "node:test"

import plugin, {
  createFindSessionTool,
  startInbox,
  type InboxOptions,
  type SyncPluginContext,
} from "../src/index.js"
import {
  awaitReady,
  captureProcessStderr,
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
/** Ticks driven per dedupe assertion: enough to show a failure is logged once, not once per tick. */
const MANY_TICKS = 8

let stateDir = ""
installStateDirHooks("srs-inbox-", (dir) => {
  stateDir = dir
})

const messagesDir = (): string => join(stateDir, "messages")
const reqPath = (id: string): string => join(messagesDir(), `${id}.req.json`)
const resPath = (id: string): string => join(messagesDir(), `${id}.res.json`)

/** Registry with the owned and foreign sessions plus any `extraOwned` ids stamped with this watcher's daemon id. */
function writeRegistry(...extraOwned: string[]): void {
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
        ...Object.fromEntries(extraOwned.map((id) => [id, entry(id, OWN_DAEMON)])),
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

/** A real remediation sentence: a string, not the text of a missing field. */
function assertRemediation(fields: Record<string, unknown>): void {
  assert.ok(typeof fields.remediation === "string" && fields.remediation.length > 0, "remediation present")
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
    assert.equal(fields.error, "Error", "allowlisted error name present")
    assertRemediation(fields)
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

/** Spy on every open of a request file (the only way request content is read); returns opens per request id. */
function spyRequestReads(): (id: string) => number {
  const original = fsPromises.open.bind(fsPromises)
  const opened: string[] = []
  mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
    opened.push(String(path))
    return original(path, ...(rest as []))
  })
  return (id) => opened.filter((p) => p === reqPath(id)).length
}

type RequestFileSource = "lstat" | "open" | "fstat" | "read" | "close"

/**
 * Make one source of the lstat -> open -> fstat -> read -> close sequence fail for `target` with the errno
 * currently in `failure.code` (undefined = pass through). The real call still happens for the handle
 * sources, so no descriptor leaks. `hits()` counts the injected failures.
 */
function failRequestSource(
  source: RequestFileSource,
  target: string,
  failure: { code: string | undefined },
): { hits: () => number } {
  let hits = 0
  const failing = (): Error => {
    hits += 1
    return Object.assign(new Error(`simulated ${source} failure`), { code: failure.code })
  }
  const active = (path: unknown): boolean => String(path) === target && failure.code !== undefined
  const originalLstat = fsPromises.lstat.bind(fsPromises)
  mock.method(fsPromises, "lstat", async (path: string, ...rest: unknown[]) => {
    if (source === "lstat" && active(path)) throw failing()
    return originalLstat(path, ...(rest as []))
  })
  const originalOpen = fsPromises.open.bind(fsPromises)
  mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
    if (source === "open" && active(path)) throw failing()
    const handle = await originalOpen(path, ...(rest as []))
    if (String(path) !== target) return handle
    const realStat = handle.stat.bind(handle)
    const realRead = handle.read.bind(handle) as (...args: unknown[]) => Promise<unknown>
    const realClose = handle.close.bind(handle)
    Object.assign(handle, {
      stat: async () => {
        if (source === "fstat" && failure.code !== undefined) throw failing()
        return realStat()
      },
      read: async (...args: unknown[]) => {
        if (source === "read" && failure.code !== undefined) throw failing()
        return realRead(...args)
      },
      close: async () => {
        await realClose()
        if (source === "close" && failure.code !== undefined) throw failing()
      },
    })
    return handle
  })
  return { hits: () => hits }
}

describe("invalid request files are logged once per signature, not re-read while unchanged, never content-leaking", () => {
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
      assertRemediation(fields)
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

  test("a rewrite that changes size or mtime is re-judged: a completed valid request owned by this daemon is processed normally", async () => {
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
    const ends = w.logsNamed("inbox:request-invalid-streak-end")
    assert.equal(ends.length, 1, "a file that became valid ends the invalid streak")
    assert.equal(ends[0]?.fields.logged, 1)
    assert.equal(ends[0]?.fields.suppressed, 0)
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

  test("a request file whose open fails with an error other than ENOENT is unreadable: logged once per consecutive errno code, log-only", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("locked"), JSON.stringify({ toSessionId: OWNED_SESSION, question: QUESTION_TEXT }))
    const original = fsPromises.open.bind(fsPromises)
    mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
      if (String(path) === reqPath("locked")) {
        throw Object.assign(new Error("denied"), { code: "EACCES" })
      }
      return original(path, ...(rest as []))
    })
    const w = startWatcher(parkedCtx())
    await ticks(w, MANY_TICKS)

    const records = w.logsNamed("inbox:request-invalid")
    assert.equal(records.length, 1, "one log line across all ticks")
    assert.equal(records[0]?.fields.file, "locked.req.json")
    assert.equal(records[0]?.fields.causeClass, "unreadable")
    assert.equal(records[0]?.fields.code, "EACCES")
    assert.deepEqual(w.stderr, [])
    assert.deepEqual(w.health.snapshot(), [])

    writeFileSync(reqPath("locked"), "{ torn")
    mock.restoreAll()
    await w.tick()
    assert.equal(w.logsNamed("inbox:request-invalid").length, 2, "a changed judgement of the same file is logged again")
    assert.equal(w.logsNamed("inbox:request-invalid")[1]?.fields.causeClass, "invalid JSON")
  })

  test("a file that vanishes between listing and read is not itself logged as invalid: its entry is dropped, which ends the streak with one streak-end line", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("bad"), "{ torn")
    const w = startWatcher(parkedCtx())
    await ticks(w, 2)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1)
    assert.equal(w.logsNamed("inbox:request-invalid-streak-end").length, 0, "the streak is open while the file is tracked")

    const original = fsPromises.lstat.bind(fsPromises)
    let vanished = false
    mock.method(fsPromises, "lstat", async (path: string, ...rest: unknown[]) => {
      if (!vanished && String(path) === reqPath("bad")) {
        vanished = true
        throw Object.assign(new Error("gone"), { code: "ENOENT" })
      }
      return original(path, ...(rest as []))
    })
    await w.tick()
    assert.equal(vanished, true, "the spy fired")
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1, "ENOENT adds no request-invalid line")
    assert.equal(
      w.logs.filter((l) => l.fields.causeClass === "unreadable").length,
      0,
      "ENOENT is not an unreadable file",
    )
    const ends = w.logsNamed("inbox:request-invalid-streak-end")
    assert.equal(ends.length, 1, "dropping the last tracked invalid file ends the streak")
    assert.equal(ends[0]?.fields.logged, 1, "the streak-end line reports the one line logged in the streak")
    assert.equal(ends[0]?.fields.suppressed, 0)

    await w.tick()
    assert.equal(w.logsNamed("inbox:request-invalid").length, 2, "its entry was dropped: the file is judged afresh")
  })

  for (const source of ["lstat", "fstat", "read", "close"] as const) {
    test(`a ${source} failure with EIO makes a request file unreadable: retried every tick, logged once, log-only, delivered once the failure is gone`, async () => {
      writeRegistry()
      writeRequest("flaky", OWNED_SESSION)
      const failure: { code: string | undefined } = { code: "EIO" }
      const injected = failRequestSource(source, reqPath("flaky"), failure)
      const answerer = answeringCtx()
      const w = startWatcher(answerer.ctx)
      await ticks(w, MANY_TICKS)

      const records = w.logsNamed("inbox:request-invalid")
      assert.equal(records.length, 1, "one log line across all ticks")
      assert.equal(records[0]?.fields.file, "flaky.req.json")
      assert.equal(records[0]?.fields.causeClass, "unreadable")
      assert.equal(records[0]?.fields.code, "EIO")
      assert.equal(injected.hits(), MANY_TICKS, "no signature is stored: the file is retried on every tick")
      assert.deepEqual(answerer.prompts, [], "an unreadable request is not delivered")
      assert.deepEqual(w.stderr, [], "log-only: no stderr line")
      assert.deepEqual(w.health.snapshot(), [], "log-only: no health condition")

      failure.code = undefined
      await w.tick()
      await w.waitFor("inbox:response-written")
      assert.deepEqual(answerer.prompts, [QUESTION_TEXT])
      assert.equal(w.logsNamed("inbox:request-invalid-streak-end").length, 1, "a file that became readable ends the streak")
    })
  }

  for (const source of ["open", "fstat", "read", "close"] as const) {
    test(`ENOENT from the ${source} of a tracked invalid file drops its entry without logging it as invalid: the streak ends and the file is judged afresh`, async () => {
      mkdirSync(messagesDir(), { recursive: true })
      writeFileSync(reqPath("gone"), "{ torn")
      utimesSync(reqPath("gone"), FIXED_MTIME_SECONDS, FIXED_MTIME_SECONDS)
      const failure: { code: string | undefined } = { code: undefined }
      const injected = failRequestSource(source, reqPath("gone"), failure)
      const w = startWatcher(parkedCtx())
      await ticks(w, 2)
      assert.equal(w.logsNamed("inbox:request-invalid").length, 1)
      assert.equal(w.logsNamed("inbox:request-invalid-streak-end").length, 0, "the streak is open while the file is tracked")

      failure.code = "ENOENT"
      bumpMtime("gone", 10)
      await w.tick()
      assert.equal(injected.hits(), 1, "the injected failure was reached")
      assert.equal(w.logsNamed("inbox:request-invalid").length, 1, "ENOENT adds no request-invalid line")
      assert.equal(w.logs.filter((l) => l.fields.causeClass === "unreadable").length, 0, "ENOENT is not an unreadable file")
      const ends = w.logsNamed("inbox:request-invalid-streak-end")
      assert.equal(ends.length, 1, "dropping the last tracked invalid file ends the streak")
      assert.equal(ends[0]?.fields.logged, 1)

      failure.code = undefined
      await w.tick()
      assert.equal(w.logsNamed("inbox:request-invalid").length, 2, "its entry was dropped: the file is judged afresh")
    })
  }

  test("a rewrite that lands while the file is being read is judged on the next tick: the stat taken before the read keeps the stale judgement from hiding it", async () => {
    writeRegistry()
    mkdirSync(messagesDir(), { recursive: true })
    const target = reqPath("racing")
    const half = `{"toSessionId":"${OWNED_SESSION}","question":"half`
    writeFileSync(target, half)
    const original = fsPromises.open.bind(fsPromises)
    let rewritten = false
    mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
      const handle = await original(path, ...(rest as []))
      if (String(path) !== target) return handle
      const realRead = handle.read.bind(handle) as (...args: unknown[]) => Promise<{ bytesRead: number }>
      Object.assign(handle, {
        read: async (...args: unknown[]) => {
          const result = await realRead(...args)
          if (result.bytesRead === 0 && !rewritten) {
            // The writer finishes the file after the lstat and after the content was read.
            rewritten = true
            writeRequest("racing", OWNED_SESSION)
          }
          return result
        },
      })
      return handle
    })
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await w.tick()
    assert.equal(rewritten, true, "the rewrite happened during the first read")
    assert.equal(causeOf(w, "racing.req.json"), "invalid JSON", "the content read was the unfinished one")
    assert.deepEqual(answerer.prompts, [])

    await w.tick()
    await w.waitFor("inbox:response-written")
    assert.deepEqual(answerer.prompts, [QUESTION_TEXT], "the completed file was judged on the next tick and delivered")
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1, "the valid rewrite is not logged invalid")
  })
})

// ---------------------------------------------------------------------------
// Bounded invalid-request logging
// ---------------------------------------------------------------------------

const LOG_CAP = 3

function writeInvalid(id: string): void {
  mkdirSync(messagesDir(), { recursive: true })
  writeFileSync(reqPath(id), `{ torn ${id}`)
}

function bumpMtime(id: string, step: number): void {
  const t = FIXED_MTIME_SECONDS + step
  utimesSync(reqPath(id), t, t)
}

describe("invalid-request logging is bounded per streak", () => {
  test("a flood of invalid files logs exactly the cap, one suppressed line, and a streak-end summary; a new streak logs again", async () => {
    const flood = 7
    for (let i = 0; i < flood; i += 1) writeInvalid(`flood_${i}`)
    const w = startWatcher(parkedCtx(), { invalidLogMax: LOG_CAP })
    await ticks(w, 4)
    assert.equal(w.logsNamed("inbox:request-invalid").length, LOG_CAP)
    assert.equal(w.logsNamed("inbox:request-invalid-suppressed").length, 1)
    assert.equal(w.logsNamed("inbox:request-invalid-suppressed")[0]?.fields.cap, LOG_CAP)
    assert.equal(w.logsNamed("inbox:request-invalid-streak-end").length, 0, "the streak is still running")

    const bumps = 5
    for (let i = 1; i <= bumps; i += 1) {
      bumpMtime("flood_6", i)
      await w.tick()
    }
    assert.equal(w.logsNamed("inbox:request-invalid").length, LOG_CAP, "mtime bumps stay within the cap")
    assert.equal(w.logsNamed("inbox:request-invalid-suppressed").length, 1, "one suppressed line per streak")

    for (let i = 0; i < flood; i += 1) rmSync(reqPath(`flood_${i}`))
    await w.tick()
    const ends = w.logsNamed("inbox:request-invalid-streak-end")
    assert.equal(ends.length, 1)
    assert.equal(ends[0]?.fields.logged, LOG_CAP)
    assert.equal(ends[0]?.fields.suppressed, flood - LOG_CAP + bumps)

    writeInvalid("second_streak")
    await ticks(w, 2)
    assert.equal(w.logsNamed("inbox:request-invalid").length, LOG_CAP + 1, "a later streak logs again")
    assert.equal(w.logsNamed("inbox:request-invalid-suppressed").length, 1)
    rmSync(reqPath("second_streak"))
    await w.tick()
    assert.equal(w.logsNamed("inbox:request-invalid-streak-end").length, 2)
    assert.equal(w.logsNamed("inbox:request-invalid-streak-end")[1]?.fields.logged, 1)
    assert.equal(w.logsNamed("inbox:request-invalid-streak-end")[1]?.fields.suppressed, 0)

    for (let i = 0; i < flood; i += 1) writeInvalid(`third_${i}`)
    await ticks(w, 2)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 2 * LOG_CAP + 1)
    assert.equal(w.logsNamed("inbox:request-invalid-suppressed").length, 2, "the third streak announces its own suppression")
    assert.deepEqual(w.stderr, [], "bounded logging stays log-only")
  })

  test("one file whose mtime is bumped repeatedly is bounded too", async () => {
    writeInvalid("hot")
    bumpMtime("hot", 0)
    const w = startWatcher(parkedCtx(), { invalidLogMax: LOG_CAP })
    await w.tick()
    const bumps = 6
    for (let i = 1; i <= bumps; i += 1) {
      bumpMtime("hot", i)
      await w.tick()
    }
    assert.equal(w.logsNamed("inbox:request-invalid").length, LOG_CAP)
    assert.equal(w.logsNamed("inbox:request-invalid-suppressed").length, 1)
    rmSync(reqPath("hot"))
    await w.tick()
    assert.equal(w.logsNamed("inbox:request-invalid-streak-end")[0]?.fields.suppressed, bumps + 1 - LOG_CAP)
  })

  test("an unchanged invalid file is still skipped unread while the cap is exceeded", async () => {
    for (let i = 0; i < LOG_CAP + 2; i += 1) writeInvalid(`f_${i}`)
    const readsOf = spyRequestReads()
    const w = startWatcher(parkedCtx(), { invalidLogMax: LOG_CAP })
    await ticks(w, MANY_TICKS)
    for (let i = 0; i < LOG_CAP + 2; i += 1) assert.equal(readsOf(`f_${i}`), 1, `f_${i} read once`)
  })
})

// ---------------------------------------------------------------------------
// File handling: non-regular files, size cap, overlapping ticks
// ---------------------------------------------------------------------------

function causeOf(w: Watcher, file: string): unknown {
  return w.logsNamed("inbox:request-invalid").find((l) => l.fields.file === file)?.fields.causeClass
}

describe("only small regular files are accepted as requests", () => {
  test("a FIFO entry is 'not a regular file' (the lstat sees it, so it is never opened) and the tick returns", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    const made = spawnSync("mkfifo", [reqPath("fifo")])
    assert.equal(made.status, 0, "mkfifo must succeed")
    const opensOf = spyRequestReads()
    const w = startWatcher(parkedCtx())
    await awaitReady(ticks(w, 3), "ticks to return despite a FIFO request file")
    assert.equal(causeOf(w, "fifo.req.json"), "not a regular file")
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1, "logged once")
    assert.equal(opensOf("fifo"), 0, "the FIFO is never opened")
  })

  test("an entry the lstat sees as a symlink (even to a valid request) or a directory is 'not a regular file' and never opened", async () => {
    writeRegistry()
    writeRequest("real", FOREIGN_SESSION)
    symlinkSync(reqPath("real"), reqPath("link"))
    mkdirSync(reqPath("dir"))
    const opensOf = spyRequestReads()
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await ticks(w, 3)
    assert.equal(causeOf(w, "link.req.json"), "not a regular file")
    assert.equal(causeOf(w, "dir.req.json"), "not a regular file")
    assert.equal(opensOf("link"), 0, "the symlink is never opened")
    assert.equal(opensOf("dir"), 0, "the directory is never opened")
    assert.deepEqual(answerer.prompts, [])
  })

  test("a file the lstat sees as oversize is 'too large' without being opened or read", async () => {
    const cap = 64
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("big"), JSON.stringify({ toSessionId: OWNED_SESSION, question: "x".repeat(cap * 4) }))
    const opensOf = spyRequestReads()
    const w = startWatcher(parkedCtx(), { maxRequestBytes: cap })
    await ticks(w, 3)
    assert.equal(causeOf(w, "big.req.json"), "too large")
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1)
    assert.equal(opensOf("big"), 0, "an oversize file is never opened")
  })

  test("a request exactly at the cap is read normally", async () => {
    writeRegistry()
    writeRequest("fits", OWNED_SESSION)
    const cap = statSync(reqPath("fits")).size
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx, { maxRequestBytes: cap })
    await w.tick()
    await w.waitFor("inbox:response-written")
    assert.deepEqual(answerer.prompts, [QUESTION_TEXT])
    assert.equal(w.logsNamed("inbox:request-invalid").length, 0)
  })

  for (const handleStatLies of [true, false]) {
    test(`a file whose lstat size fits but whose content exceeds the cap is read for at most cap + 1 bytes and is 'too large' (fstat ${handleStatLies ? "reports exactly the cap" : "reports the real size"})`, async () => {
      const cap = 64
      mkdirSync(messagesDir(), { recursive: true })
      writeFileSync(reqPath("grow"), "x".repeat(cap * 8))
      const target = reqPath("grow")
      const claimCap = <T extends object>(stats: T): T => Object.create(stats, { size: { value: cap } }) as T
      const originalLstat = fsPromises.lstat.bind(fsPromises)
      mock.method(fsPromises, "lstat", async (path: string, ...rest: unknown[]) => {
        const st = await originalLstat(path, ...(rest as []))
        return String(path) === target ? claimCap(st) : st
      })
      let bytesRead = 0
      const originalOpen = fsPromises.open.bind(fsPromises)
      mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
        const handle = await originalOpen(path, ...(rest as []))
        if (String(path) !== target) return handle
        const realStat = handle.stat.bind(handle)
        const realRead = handle.read.bind(handle) as (...args: unknown[]) => Promise<{ bytesRead: number }>
        Object.assign(handle, {
          stat: async () => (handleStatLies ? claimCap(await realStat()) : realStat()),
          read: async (...args: unknown[]) => {
            const result = await realRead(...args)
            bytesRead += result.bytesRead
            return result
          },
        })
        return handle
      })
      const w = startWatcher(parkedCtx(), { maxRequestBytes: cap })
      await ticks(w, 2)
      assert.equal(causeOf(w, "grow.req.json"), "too large")
      assert.ok(bytesRead > 0 && bytesRead <= cap + 1, `read ${bytesRead} bytes, limit ${cap + 1}`)
    })
  }

  test("growth after the fstat of a file below the cap is not 'too large': at most fstat size + 1 bytes are read and judged as read (a prefix that cuts the object short is 'invalid JSON')", async () => {
    const cap = 64
    const claimedSize = 8
    mkdirSync(messagesDir(), { recursive: true })
    const target = reqPath("grew")
    writeFileSync(target, JSON.stringify({ toSessionId: OWNED_SESSION, question: "x".repeat(cap * 4) }))
    assert.ok(statSync(target).size > cap, "the real file is over the cap")
    const claimSize = <T extends object>(stats: T): T => Object.create(stats, { size: { value: claimedSize } }) as T
    const originalLstat = fsPromises.lstat.bind(fsPromises)
    mock.method(fsPromises, "lstat", async (path: string, ...rest: unknown[]) => {
      const st = await originalLstat(path, ...(rest as []))
      return String(path) === target ? claimSize(st) : st
    })
    let bytesRead = 0
    const originalOpen = fsPromises.open.bind(fsPromises)
    mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
      const handle = await originalOpen(path, ...(rest as []))
      if (String(path) !== target) return handle
      const realStat = handle.stat.bind(handle)
      const realRead = handle.read.bind(handle) as (...args: unknown[]) => Promise<{ bytesRead: number }>
      Object.assign(handle, {
        stat: async () => claimSize(await realStat()),
        read: async (...args: unknown[]) => {
          const result = await realRead(...args)
          bytesRead += result.bytesRead
          return result
        },
      })
      return handle
    })
    const w = startWatcher(parkedCtx(), { maxRequestBytes: cap })
    await ticks(w, 2)
    assert.equal(causeOf(w, "grew.req.json"), "invalid JSON", "the bytes read are judged as read, not rejected as too large")
    assert.equal(bytesRead, claimedSize + 1, "exactly fstat size + 1 bytes are read")
  })
})

// ---------------------------------------------------------------------------
// readBounded race-window defences: the lstat is made to lie, as if the entry
// had been swapped after the lstat but before the open.
// ---------------------------------------------------------------------------

/** The errnos open(2) with O_NOFOLLOW reports for a symlink: ELOOP (POSIX; Linux, macOS), EMLINK (FreeBSD). */
const SYMLINK_NOFOLLOW_ERRNOS: readonly string[] = ["ELOOP", "EMLINK"]

/** Make lstat report a regular file for `target` while the real entry is something else. */
function lstatClaimsRegularFile(target: string): void {
  const original = fsPromises.lstat.bind(fsPromises)
  mock.method(fsPromises, "lstat", async (path: string, ...rest: unknown[]) => {
    const st = await original(path, ...(rest as []))
    return String(path) === target ? Object.create(st, { isFile: { value: () => true } }) : st
  })
}

describe("an entry swapped after the lstat is still never blocked on, followed, or delivered", () => {
  test("a FIFO that lstat claims is a regular file does not block the open and is 'not a regular file' (pins O_NONBLOCK and the fstat isFile check)", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    const fifo = reqPath("swapped_fifo")
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0, "mkfifo must succeed")
    lstatClaimsRegularFile(fifo)
    const w = startWatcher(parkedCtx())
    let finished = false
    const run = ticks(w, 3).then(() => {
      finished = true
    })
    try {
      await awaitReady(run, "ticks to return despite a FIFO swapped in after the lstat")
    } finally {
      if (!finished) {
        // A blocked open(2) for reading completes once a writer opens the FIFO: release it so the runner can exit.
        await (await fsPromises.open(fifo, "w")).close()
        await run
      }
    }
    assert.equal(causeOf(w, "swapped_fifo.req.json"), "not a regular file")
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1, "logged once")
  })

  test("a symlink that lstat claims is a regular file is never followed, so its valid target is not delivered (pins O_NOFOLLOW)", async () => {
    writeRegistry()
    mkdirSync(messagesDir(), { recursive: true })
    // The target is not named *.req.json, so only the link is a request candidate.
    const target = join(messagesDir(), "target.json")
    writeFileSync(target, JSON.stringify({ toSessionId: OWNED_SESSION, question: QUESTION_TEXT }))
    symlinkSync(target, reqPath("swapped_link"))
    lstatClaimsRegularFile(reqPath("swapped_link"))
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await awaitReady(ticks(w, 3), "ticks to return")
    // open(2) with O_NOFOLLOW on a symlink fails (the errno is platform-specific), which is reported as 'unreadable'.
    assert.deepEqual(answerer.prompts, [], "the symlink target must not be delivered")
    assert.equal(existsSync(resPath("swapped_link")), false)
    const records = w.logsNamed("inbox:request-invalid")
    assert.equal(records.length, 1, "logged once as invalid")
    assert.equal(records[0]?.fields.file, "swapped_link.req.json")
    assert.equal(records[0]?.fields.causeClass, "unreadable")
    assert.ok(
      SYMLINK_NOFOLLOW_ERRNOS.includes(String(records[0]?.fields.code)),
      `open(O_NOFOLLOW) on a symlink fails with one of ${SYMLINK_NOFOLLOW_ERRNOS.join(", ")}, saw ${String(records[0]?.fields.code)}`,
    )
  })
})

describe("overlapping ticks are skipped, not queued", () => {
  test("a second tick while the first is blocked does nothing", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    const gate = deferred()
    const original = fsPromises.readdir.bind(fsPromises)
    let listings = 0
    mock.method(fsPromises, "readdir", async (path: string, ...rest: unknown[]) => {
      listings += 1
      await gate.promise
      return original(path, ...(rest as []))
    })
    const w = startWatcher(parkedCtx())
    const first = w.tick()
    try {
      await awaitReady(w.tick(), "the overlapping tick to return immediately")
      assert.equal(listings, 1, "the overlapping tick did not list the dir")
    } finally {
      gate.resolve()
    }
    await awaitReady(first, "the first tick to finish")
    await w.tick()
    assert.equal(listings, 2, "ticks run again once the previous one has finished")
  })
})

// ---------------------------------------------------------------------------
// Row 04: answer write failures
// ---------------------------------------------------------------------------

/** Make the `.res.json` rename of every id in `blocked` fail with EIO; other renames pass through. */
function blockResponseRenames(...ids: string[]): { blocked: Set<string>; attempts: number; code: string } {
  const state = { blocked: new Set(ids), attempts: 0, code: "EIO" }
  const original = fsPromises.rename.bind(fsPromises)
  mock.method(fsPromises, "rename", async (from: string, to: string) => {
    if (String(to).endsWith(".res.json")) {
      state.attempts += 1
      if (state.blocked.has(basename(String(to), ".res.json"))) {
        throw Object.assign(new Error("simulated write failure"), { code: state.code })
      }
    }
    return original(from, to)
  })
  return state
}

describe("a failed answer write is retried, loud, and does not re-ask the target for the same request", () => {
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
    assert.equal(w.logsNamed("inbox:processing")[0]?.fields.requestId, "req_ok")
    assert.equal(w.logsNamed("inbox:processing")[0]?.fields.toSessionId, OWNED_SESSION)
    assert.equal(w.logsNamed("inbox:responded")[0]?.fields.replyChars, REPLY_TEXT.length)
    assert.deepEqual(w.stderr, [])
    assert.deepEqual(w.health.snapshot(), [])
    await ticks(w, 3)
    assert.equal(answerer.prompts.length, 1, "an answered request is not re-asked while its response file is listed")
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

  test("write failure: one log line for the failed answer, one stderr line, banner, one prompt, retry each tick, success clears", async () => {
    writeRegistry()
    writeRequest("req_1", OWNED_SESSION)
    const renames = blockResponseRenames("req_1")
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await w.tick()
    await w.waitFor("inbox:response-write-fail")
    await ticks(w, MANY_TICKS)

    assert.equal(w.logsNamed("inbox:response-write-fail").length, 1, "one log line for the failed answer, not one per retry")
    const fields = w.logsNamed("inbox:response-write-fail")[0]?.fields ?? {}
    assert.equal(fields.requestId, "req_1")
    assert.equal(fields.code, "EIO")
    assert.equal(fields.error, "Error", "allowlisted error name present")
    assert.equal(fields.component, "session-registry-sync")
    assert.equal(fields.path, resPath("req_1"))
    assertRemediation(fields)
    assert.equal(w.stderr.length, 1, "one stderr line for the transition")
    assert.ok(w.stderr[0]?.startsWith("session-registry-sync: DEGRADED inbox-response-write-failed: "), w.stderr[0])
    assert.ok(w.stderr[0]?.includes("for request req_1 (EIO)"), w.stderr[0])
    assert.ok(w.stderr[0]?.includes(resPath("req_1")), "the stderr line names the response file path")
    assert.deepEqual(codes(w.health), ["inbox-response-write-failed"])
    const banner = await createFindSessionTool(w.deps).execute({ name: "anything" }, { sessionID: "ses_self" })
    assert.ok(
      banner.content.startsWith("WARNING: session-registry-sync degraded (inbox-response-write-failed, since "),
      banner.content,
    )
    assert.equal(answerer.prompts.length, 1, "the target is prompted exactly once across many ticks")
    assert.equal(renames.attempts, 1 + MANY_TICKS, "the write is retried on each following tick")
    assert.equal(existsSync(resPath("req_1")), false)

    renames.blocked.clear()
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

  test("two answers failing concurrently: one log line each, ONE stderr line and ONE condition", async () => {
    writeRegistry()
    writeRequest("req_a", OWNED_SESSION)
    writeRequest("req_b", OWNED_SESSION)
    blockResponseRenames("req_a", "req_b")
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await w.tick()
    await w.waitFor("inbox:response-write-fail", 2)
    await ticks(w, MANY_TICKS)
    const logged = w.logsNamed("inbox:response-write-fail").map((l) => l.fields.requestId)
    assert.deepEqual([...logged].sort(), ["req_a", "req_b"], "one log line per failed answer, none repeated per tick")
    assert.equal(w.stderr.length, 1, "the DEGRADED stderr line is once per transition")
    assert.deepEqual(codes(w.health), ["inbox-response-write-failed"])
    assert.equal(answerer.prompts.length, 2, "each target question was asked once")
  })

  test("the condition clears only when no other write is pending", async () => {
    writeRegistry()
    writeRequest("req_a", OWNED_SESSION)
    writeRequest("req_b", OWNED_SESSION)
    const renames = blockResponseRenames("req_a", "req_b")
    const w = startWatcher(answeringCtx().ctx)
    await w.tick()
    await w.waitFor("inbox:response-write-fail", 2)

    renames.blocked.delete("req_a")
    await w.tick()
    assert.equal(readResponse("req_a").reply, REPLY_TEXT, "the recovered write landed")
    assert.equal(existsSync(resPath("req_b")), false)
    assert.deepEqual(codes(w.health), ["inbox-response-write-failed"], "still degraded: req_b is pending")

    renames.blocked.delete("req_b")
    await w.tick()
    assert.equal(readResponse("req_b").reply, REPLY_TEXT)
    assert.deepEqual(w.health.snapshot(), [], "cleared once the last pending write landed")
    assert.equal(w.stderr.length, 1)
  })

  test("expiry: the answer is dropped loudly after the request timeout and the target is still not re-asked", async () => {
    writeRegistry()
    writeRequest("req_exp", OWNED_SESSION)
    const renames = blockResponseRenames("req_exp")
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
    assert.ok(w.stderr[1]?.includes(`dropped after ${REQUEST_TIMEOUT_MS}ms`), w.stderr[1])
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
    renames.blocked.clear()
    writeRequest("req_exp", OWNED_SESSION)
    await w.tick()
    await w.waitFor("inbox:response-written")
    assert.equal(answerer.prompts.length, 2, "a re-created request is processed again after pruning")
    assert.deepEqual(w.health.snapshot(), [], "the next successful response write clears the condition")
  })
})

// ---------------------------------------------------------------------------
// Further pins: name escaping, defaults, wiring, partial reads
// ---------------------------------------------------------------------------

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/

/** Poll `read` until `done` holds (event-loop yields, no sleeps); a deadline or a stop flag ends the loop. */
async function pollUntil<T>(read: () => T, done: (value: T) => boolean, what: string): Promise<T> {
  let stop = false
  try {
    await awaitReady(
      (async () => {
        while (!done(read()) && !stop) await new Promise<void>((resolve) => setImmediate(resolve))
      })(),
      what,
    )
  } finally {
    stop = true
  }
  return read()
}

describe("request names cannot forge log fields or stderr lines", () => {
  test("control characters in request ids and file names are escaped in every loud output", async () => {
    writeRegistry()
    const badId = "ctl\u0001id"
    const okId = "ctl\u0002ok"
    writeRequest(badId, OWNED_SESSION)
    writeRequest(okId, OWNED_SESSION)
    writeFileSync(reqPath("ctl\u0003torn"), "{ torn")
    blockResponseRenames(badId)
    const clock = fakeClock()
    const w = startWatcher(answeringCtx().ctx, { now: clock.now, requestTimeoutMs: REQUEST_TIMEOUT_MS })
    await w.tick()
    await w.waitFor("inbox:response-write-fail")
    await w.waitFor("inbox:response-written")
    clock.advance(REQUEST_TIMEOUT_MS)
    await w.tick()

    const failFields = w.logsNamed("inbox:response-write-fail")[0]?.fields ?? {}
    assert.equal(failFields.requestId, "ctl\\u0001id")
    assert.ok(String(failFields.path).endsWith("ctl\\u0001id.res.json"), String(failFields.path))
    assert.equal(w.logsNamed("inbox:response-written")[0]?.fields.requestId, "ctl\\u0002ok")
    assert.equal(w.logsNamed("inbox:response-dropped")[0]?.fields.requestId, "ctl\\u0001id")
    assert.equal(w.logsNamed("inbox:request-invalid")[0]?.fields.file, "ctl\\u0003torn.req.json")
    assert.ok(w.stderr.length >= 2 && w.stderr.every((line) => !CONTROL_CHARS.test(line)), "stderr lines are single-line")
    assert.ok(w.stderr[1]?.includes("ctl\\u0001id"), "the drop line names the escaped id")
    for (const event of [
      "inbox:response-write-fail",
      "inbox:response-written",
      "inbox:response-dropped",
      "inbox:request-invalid",
    ]) {
      for (const record of w.logsNamed(event)) {
        assert.ok(!CONTROL_CHARS.test(JSON.stringify(Object.values(record.fields))), `${event} carries a raw control character`)
      }
    }
  })
})

/** Characters of a host-supplied id kept in a delivery log line before escaping (the same cap as the title field). */
const LOG_FIELD_MAX_CHARS = 200

describe("delivery log lines cannot be forged through request ids or the target session id", () => {
  test("inbox:processing, inbox:responded and inbox:process-error escape the request id; inbox:processing caps then escapes the target session id", async () => {
    const hostileTarget = `tgt\u0007${"y".repeat(LOG_FIELD_MAX_CHARS + 100)}`
    writeRegistry(hostileTarget)
    const okId = "ctl\u0001ok"
    const errId = "ctl\u0002err"
    const failingQuestion = "make the target fail"
    writeRequest(okId, hostileTarget)
    writeRequest(errId, hostileTarget, failingQuestion)
    const answerer = answeringCtx()
    const ctx: SyncPluginContext = {
      ...answerer.ctx,
      session: {
        ...answerer.ctx.session,
        prompt: async (input) => {
          if (input.text === failingQuestion) throw new Error("target session is gone")
          return answerer.ctx.session.prompt(input)
        },
      },
    }
    const w = startWatcher(ctx)
    await w.tick()
    await w.waitFor("inbox:response-written", 2)

    const expectedTarget = `tgt\\u0007${"y".repeat(LOG_FIELD_MAX_CHARS - "tgt\u0007".length)}`
    const processing = w.logsNamed("inbox:processing")
    assert.deepEqual(
      processing.map((l) => l.fields.requestId).sort(),
      ["ctl\\u0001ok", "ctl\\u0002err"],
      "the request id is escaped in inbox:processing",
    )
    for (const record of processing) assert.equal(record.fields.toSessionId, expectedTarget, "capped, then escaped")
    assert.equal(w.logsNamed("inbox:responded")[0]?.fields.requestId, "ctl\\u0001ok")
    assert.equal(w.logsNamed("inbox:process-error")[0]?.fields.requestId, "ctl\\u0002err")
    for (const event of ["inbox:processing", "inbox:responded", "inbox:process-error"]) {
      for (const record of w.logsNamed(event)) {
        assert.ok(!CONTROL_CHARS.test(JSON.stringify(Object.values(record.fields))), `${event} carries a raw control character`)
      }
    }
  })
})

describe("answer failure details", () => {
  test("the drop reports the last failure code, not the first", async () => {
    writeRegistry()
    writeRequest("req_code", OWNED_SESSION)
    const renames = blockResponseRenames("req_code")
    const clock = fakeClock()
    const w = startWatcher(answeringCtx().ctx, { now: clock.now, requestTimeoutMs: REQUEST_TIMEOUT_MS })
    await w.tick()
    await w.waitFor("inbox:response-write-fail")
    assert.equal(w.logsNamed("inbox:response-write-fail")[0]?.fields.code, "EIO")
    renames.code = "ENOSPC"
    await w.tick()
    clock.advance(REQUEST_TIMEOUT_MS)
    await w.tick()
    assert.equal(w.logsNamed("inbox:response-dropped")[0]?.fields.code, "ENOSPC")
    assert.ok(w.stderr[1]?.includes("last cause ENOSPC"), w.stderr[1])
  })

  test("a target that cannot be prompted yields an error response, not silence", async () => {
    writeRegistry()
    writeRequest("req_err", OWNED_SESSION)
    const base = parkedCtx()
    const ctx: SyncPluginContext = {
      ...base,
      session: {
        prompt: async () => {
          throw new Error("target session is gone")
        },
        context: async () => [],
      },
    }
    const w = startWatcher(ctx)
    await w.tick()
    await w.waitFor("inbox:response-written")
    const response = readResponse("req_err")
    assert.equal(response.error, "target session is gone")
    assert.equal(response.reply, undefined)
    assert.equal(w.logsNamed("inbox:process-error")[0]?.fields.requestId, "req_err")
    assert.equal(w.logsNamed("inbox:process-error")[0]?.fields.error, "target session is gone")
  })

  test("a request still waiting for the target's reply is asked once across ticks", async () => {
    writeRegistry()
    writeRequest("req_slow", OWNED_SESSION)
    const gate = deferred()
    const answerer = answeringCtx()
    const innerContext = answerer.ctx.session.context.bind(answerer.ctx.session)
    const ctx: SyncPluginContext = {
      ...answerer.ctx,
      session: {
        prompt: answerer.ctx.session.prompt,
        context: async (input) => {
          await gate.promise
          return innerContext(input)
        },
      },
    }
    const w = startWatcher(ctx)
    try {
      await ticks(w, 4)
      assert.equal(answerer.prompts.length, 1, "no re-ask while the reply is awaited")
    } finally {
      gate.resolve()
    }
    await w.waitFor("inbox:response-written")
    assert.equal(readResponse("req_slow").reply, REPLY_TEXT)
  })

  test("a disposed watcher does nothing", async () => {
    writeRegistry()
    writeRequest("req_late", OWNED_SESSION)
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await Promise.all(disposers.splice(0).map((d) => d()))
    await w.tick()
    assert.deepEqual(answerer.prompts, [])
    assert.deepEqual(w.logs, [])
  })
})

describe("inbox option defaults", () => {
  test("without options: at most 20 invalid lines per streak", async () => {
    const files = 25
    for (let i = 0; i < files; i += 1) writeInvalid(`dflt_${i}`)
    const w = startWatcher(parkedCtx())
    await ticks(w, 2)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 20)
    assert.equal(w.logsNamed("inbox:request-invalid-suppressed")[0]?.fields.cap, 20)
  })

  test("without options: a request over 1 MiB is 'too large'", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("megabyte"), "x".repeat(1024 * 1024 + 1))
    writeFileSync(reqPath("justfits"), "x".repeat(1024 * 1024))
    const w = startWatcher(parkedCtx())
    await ticks(w, 2)
    assert.equal(causeOf(w, "megabyte.req.json"), "too large")
    assert.equal(causeOf(w, "justfits.req.json"), "invalid JSON", "exactly 1 MiB is still read")
  })

  test("without options: a failed answer is dropped at 5 minutes on the default clock (Date.now)", async () => {
    writeRegistry()
    writeRequest("req_def", OWNED_SESSION)
    blockResponseRenames("req_def")
    let nowMs = 5_000_000
    mock.method(Date, "now", () => nowMs)
    const w = startWatcher(answeringCtx().ctx)
    await w.tick()
    await w.waitFor("inbox:response-write-fail")
    nowMs += 5 * 60_000 - 1
    await w.tick()
    assert.equal(w.logsNamed("inbox:response-dropped").length, 0, "one millisecond early: still retrying")
    nowMs += 1
    await w.tick()
    assert.equal(w.logsNamed("inbox:response-dropped").length, 1)
  })
})

describe("invalid-file bookkeeping details", () => {
  test("a rewrite with a restored mtime but a different size is judged again", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("sz"), "{ torn")
    utimesSync(reqPath("sz"), FIXED_MTIME_SECONDS, FIXED_MTIME_SECONDS)
    const w = startWatcher(parkedCtx())
    await ticks(w, 2)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1)
    writeFileSync(reqPath("sz"), "{ torn, and longer")
    utimesSync(reqPath("sz"), FIXED_MTIME_SECONDS, FIXED_MTIME_SECONDS)
    await ticks(w, 2)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 2, "size alone is part of the signature")
  })

  test("an unreadable file is logged once per consecutive errno code: a change of code (and a flap back) is a new line", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("locked"), "{}")
    const original = fsPromises.open.bind(fsPromises)
    let code = "EACCES"
    mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
      if (String(path) === reqPath("locked")) throw Object.assign(new Error("denied"), { code })
      return original(path, ...(rest as []))
    })
    const w = startWatcher(parkedCtx())
    await ticks(w, 3)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1)
    code = "EMFILE"
    await ticks(w, 3)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 2)
    code = "EACCES"
    await ticks(w, 3)
    const records = w.logsNamed("inbox:request-invalid")
    assert.deepEqual(
      records.map((r) => r.fields.code),
      ["EACCES", "EMFILE", "EACCES"],
      "only the last judgement per file is remembered, so a flap is logged each time the code changes",
    )
  })

  test("unreadable files count toward the cap and keep the streak open until they are gone", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("locked"), "{}")
    writeInvalid("torn")
    const original = fsPromises.open.bind(fsPromises)
    mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
      if (String(path) === reqPath("locked")) throw Object.assign(new Error("denied"), { code: "EACCES" })
      return original(path, ...(rest as []))
    })
    const w = startWatcher(parkedCtx(), { invalidLogMax: 1 })
    await ticks(w, 3)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1, "the cap covers both kinds")
    assert.equal(w.logsNamed("inbox:request-invalid-suppressed").length, 1)
    rmSync(reqPath("torn"))
    await w.tick()
    assert.equal(w.logsNamed("inbox:request-invalid-streak-end").length, 0, "the unreadable file keeps the streak open")
    rmSync(reqPath("locked"))
    await w.tick()
    const ends = w.logsNamed("inbox:request-invalid-streak-end")
    assert.equal(ends.length, 1)
    assert.equal(ends[0]?.fields.logged, 1)
    assert.equal(ends[0]?.fields.suppressed, 1)
  })

  test("every opened request handle is closed, including rejected and invalid ones", async () => {
    writeRegistry()
    writeRequest("fine", OWNED_SESSION)
    writeInvalid("torn")
    const fifo = reqPath("swapped_fifo")
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0, "mkfifo must succeed")
    lstatClaimsRegularFile(fifo)
    const original = fsPromises.open.bind(fsPromises)
    const handles = { opened: 0, closed: 0 }
    mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
      const handle = await original(path, ...(rest as []))
      if (!String(path).endsWith(".req.json")) return handle
      handles.opened += 1
      const realClose = handle.close.bind(handle)
      Object.assign(handle, {
        close: async () => {
          handles.closed += 1
          return realClose()
        },
      })
      return handle
    })
    const w = startWatcher(answeringCtx().ctx)
    await awaitReady(w.tick(), "the tick to return")
    await w.waitFor("inbox:response-written")
    assert.equal(handles.opened, 3, "valid, torn and swapped-FIFO files were each opened")
    assert.equal(handles.closed, handles.opened, "every handle was closed")
  })
})

// ---------------------------------------------------------------------------
// setup() wiring: the interval, its disposal, and the operator knobs
// ---------------------------------------------------------------------------

interface FakeTimer {
  fn: () => unknown
  delay: unknown
  unrefCalls: number
  unref: () => FakeTimer
}

/** Replace setInterval/clearInterval with recorders; restore() must run before the test ends. */
function recordIntervals(): { timers: FakeTimer[]; cleared: unknown[]; restore: () => void } {
  const timers: FakeTimer[] = []
  const cleared: unknown[] = []
  const setMock = mock.method(globalThis, "setInterval", (fn: () => unknown, delay: unknown) => {
    const timer: FakeTimer = {
      fn,
      delay,
      unrefCalls: 0,
      unref() {
        timer.unrefCalls += 1
        return timer
      },
    }
    timers.push(timer)
    return timer
  })
  const clearMock = mock.method(globalThis, "clearInterval", (timer: unknown) => {
    cleared.push(timer)
  })
  return {
    timers,
    cleared,
    restore: () => {
      setMock.mock.restore()
      clearMock.mock.restore()
    },
  }
}

function readLogLines(): Array<Record<string, unknown>> {
  const path = join(stateDir, "session-registry-sync.log")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

describe("setup wires the inbox interval and its knobs", () => {
  test("the inbox poll timer is unref'd, runs the tick with the env knobs, and is cleared on dispose", async () => {
    process.env.SESSION_REGISTRY_SYNC_INBOX_INVALID_LOG_MAX = "1"
    writeInvalid("one")
    writeInvalid("two")
    const intervals = recordIntervals()
    try {
      const dispose = await plugin.setup(parkedCtx())
      assert.equal(intervals.timers.length, 1, "exactly one inbox poll timer")
      const timer = intervals.timers[0]
      assert.equal(timer?.delay, 1000, "the documented once-a-second poll")
      assert.equal(timer?.unrefCalls, 1, "the timer must not keep the host process alive")
      timer?.fn()
      const lines = await pollUntil(
        readLogLines,
        (all) => all.some((l) => l.event === "inbox:request-invalid-suppressed"),
        "the setup-driven tick to log the suppression",
      )
      assert.equal(lines.filter((l) => l.event === "inbox:request-invalid").length, 1, "the env cap reached the inbox")
      assert.equal(lines.find((l) => l.event === "inbox:request-invalid-suppressed")?.cap, 1)
      await dispose()
      assert.deepEqual(intervals.cleared, [timer], "dispose clears the poll timer")
    } finally {
      intervals.restore()
    }
  })

  test("the env size cap reaches the inbox through setup", async () => {
    process.env.SESSION_REGISTRY_SYNC_INBOX_MAX_REQUEST_BYTES = "64"
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("big"), JSON.stringify({ toSessionId: OWNED_SESSION, question: "x".repeat(200) }))
    const intervals = recordIntervals()
    try {
      const dispose = await plugin.setup(parkedCtx())
      intervals.timers[0]?.fn()
      const lines = await pollUntil(
        readLogLines,
        (all) => all.some((l) => l.event === "inbox:request-invalid"),
        "the setup-driven tick to log the oversize request",
      )
      assert.equal(lines.find((l) => l.event === "inbox:request-invalid")?.causeClass, "too large")
      await dispose()
    } finally {
      intervals.restore()
    }
  })
})

describe("an interval-driven tick never leaves an unhandled rejection", () => {
  interface TickFailure {
    name: string
    arrange: () => { calls: () => number }
    logName: string
    condition: string
  }
  const FAILURES: readonly TickFailure[] = [
    {
      name: "the messages dir listing throws an unexpected non-errno error",
      arrange: () => {
        let calls = 0
        mock.method(fsPromises, "readdir", async (path: string) => {
          if (String(path) === messagesDir()) {
            calls += 1
            throw new TypeError("unexpected listing failure")
          }
          return []
        })
        return { calls: () => calls }
      },
      logName: "inbox:readdir-fail",
      condition: "inbox-unreadable",
    },
    {
      name: "the registry read throws an unexpected non-errno error",
      arrange: () => {
        writeRegistry()
        writeRequest("req_x", OWNED_SESSION)
        let calls = 0
        const original = fsPromises.readFile.bind(fsPromises)
        mock.method(fsPromises, "readFile", async (path: string, ...rest: unknown[]) => {
          if (String(path) === join(stateDir, "agents-registry.json")) {
            calls += 1
            throw new TypeError("unexpected registry failure")
          }
          return original(path, ...(rest as []))
        })
        return { calls: () => calls }
      },
      logName: "inbox:registry-read-fail",
      condition: "registry-unreadable",
    },
  ]

  for (const failure of FAILURES) {
    test(`${failure.name}: the interval handler leaves no unhandled rejection and the failure is logged once per streak and reported loudly`, async () => {
      const intervals = recordIntervals()
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason)
      }
      process.on("unhandledRejection", onUnhandled)
      try {
        const injected = failure.arrange()
        const w = startWatcher(parkedCtx())
        const fire = intervals.timers[0]?.fn
        assert.ok(fire, "startInbox registered its poll timer")
        const firings = 3
        for (let i = 1; i <= firings; i += 1) {
          fire()
          await pollUntil(injected.calls, (n) => n >= i, `interval firing ${i} to reach the failing call`)
          // One macrotask turn drains the tick's remaining microtask continuations.
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        assert.equal(injected.calls(), firings, "every firing ran a tick")
        assert.equal(w.logsNamed(failure.logName).length, 1, "one log line for the whole failure streak")
        assert.deepEqual(codes(w.health), [failure.condition], "reported through the health channel")
        assert.equal(w.stderr.length, 1, "one DEGRADED stderr line for the transition")
        assert.deepEqual(unhandled, [], "no unhandled rejection from the interval handler")
      } finally {
        process.off("unhandledRejection", onUnhandled)
        intervals.restore()
      }
    })
  }
})

describe("reply poll interval", () => {
  /** Record every setTimeout delay while passing through to the real timer. */
  function recordTimeoutDelays(): number[] {
    const original = globalThis.setTimeout
    const delays: number[] = []
    mock.method(globalThis, "setTimeout", (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      delays.push(Number(ms))
      return original(fn, ms, ...args)
    })
    return delays
  }

  for (const [label, injected, expected] of [
    ["the injected interval is used between reply polls", 7, 7],
    ["the default interval is 500 ms", undefined, 500],
  ] as const) {
    test(label, async () => {
      writeRegistry()
      writeRequest("req_poll", OWNED_SESSION)
      const delays = recordTimeoutDelays()
      const w = startWatcher(answeringCtx().ctx, { responsePollMs: injected })
      await w.tick()
      await w.waitFor("inbox:response-written")
      assert.ok(delays.includes(expected), `expected a ${expected} ms poll delay, saw ${JSON.stringify(delays)}`)
    })
  }
})

describe("request reads", () => {
  test("a request delivered in several short reads is assembled in order", async () => {
    writeRegistry()
    writeRequest("req_short", OWNED_SESSION)
    const original = fsPromises.open.bind(fsPromises)
    mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
      const handle = await original(path, ...(rest as []))
      if (String(path) !== reqPath("req_short")) return handle
      const realRead = handle.read.bind(handle) as (...args: unknown[]) => Promise<unknown>
      Object.assign(handle, {
        read: (buffer: Buffer, offset: number, length: number, position: null) =>
          realRead(buffer, offset, Math.min(length, 3), position),
      })
      return handle
    })
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await w.tick()
    await w.waitFor("inbox:response-written")
    assert.deepEqual(answerer.prompts, [QUESTION_TEXT])
    assert.equal(w.logsNamed("inbox:request-invalid").length, 0)
  })

  test("the injected env, not the process env, decides which state dir the inbox uses", async () => {
    writeRegistry()
    writeRequest("req_env", OWNED_SESSION)
    const answerer = answeringCtx()
    process.env.SESSION_REGISTRY_SYNC_STATE_DIR = join(stateDir, "elsewhere")
    const w = startWatcher(answerer.ctx)
    await w.tick()
    await w.waitFor("inbox:response-written")
    assert.deepEqual(answerer.prompts, [QUESTION_TEXT])
    assert.equal(readResponse("req_env").reply, REPLY_TEXT)
  })
})

// ---------------------------------------------------------------------------
// Stderr fallback, reply timeout, per-signature dedupe, exact request names
// ---------------------------------------------------------------------------

describe("a throwing stderr writer cannot break the tick", () => {
  test("dropping an expired answer while stderr throws still resolves, logs the drop, and uses the last resort line", async () => {
    writeRegistry()
    writeRequest("req_throw", OWNED_SESSION)
    blockResponseRenames("req_throw")
    const clock = fakeClock()
    const w = startWatcher(answeringCtx().ctx, { now: clock.now, requestTimeoutMs: REQUEST_TIMEOUT_MS })
    w.deps.stderr = () => {
      throw new Error("stderr is closed")
    }
    const lastResort = captureProcessStderr("session-registry-sync: ERROR stderr writer failed")
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      await w.tick()
      await w.waitFor("inbox:response-write-fail")
      assert.equal(lastResort.lines.length, 1, "the DEGRADED transition line fell back to the last resort")
      clock.advance(REQUEST_TIMEOUT_MS)
      await awaitReady(w.tick(), "the drop tick to resolve despite a throwing stderr writer")
      assert.equal(w.logsNamed("inbox:response-dropped").length, 1, "the drop is still logged")
      assert.equal(lastResort.lines.length, 2, "the drop's ERROR line fell back to the last resort too")
      assert.deepEqual(unhandled, [], "no unhandled rejection")
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })
})

describe("the injected request timeout governs the reply wait", () => {
  test("a target that never replies yields a 'did not respond within <injected>ms' error response", async () => {
    writeRegistry()
    writeRequest("req_silent", OWNED_SESSION)
    const timeoutMs = 4321
    let nowMs = 7_000_000
    mock.method(Date, "now", () => nowMs)
    const w = startWatcher(parkedCtx(), { requestTimeoutMs: timeoutMs })
    await w.tick()
    await w.waitFor("inbox:processing")
    nowMs += timeoutMs
    await w.waitFor("inbox:response-written")
    const error = readResponse("req_silent").error
    assert.ok(
      typeof error === "string" && error.includes(`did not respond within ${timeoutMs}ms`),
      `unexpected error ${String(error)}`,
    )
  })
})

describe("non-regular and oversize entries are deduplicated by signature", () => {
  const CAP = 64

  test("an oversize file is logged once while unchanged and again when its size or only its mtime changes", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    const write = (size: number): void => {
      writeFileSync(reqPath("big"), "x".repeat(size))
      utimesSync(reqPath("big"), FIXED_MTIME_SECONDS, FIXED_MTIME_SECONDS)
    }
    write(CAP * 2)
    const w = startWatcher(parkedCtx(), { maxRequestBytes: CAP })
    await ticks(w, MANY_TICKS)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1, "unchanged signature: logged once")

    write(CAP * 3)
    await ticks(w, 3)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 2, "a different size is a new signature")

    bumpMtime("big", 10)
    await ticks(w, 3)
    const records = w.logsNamed("inbox:request-invalid")
    assert.equal(records.length, 3, "only a new mtime is a new signature")
    assert.ok(records.every((r) => r.fields.causeClass === "too large"))
  })

  test("a non-regular entry is logged once while unchanged and again when its signature changes", async () => {
    mkdirSync(reqPath("dir"), { recursive: true })
    utimesSync(reqPath("dir"), FIXED_MTIME_SECONDS, FIXED_MTIME_SECONDS)
    const w = startWatcher(parkedCtx())
    await ticks(w, MANY_TICKS)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1, "unchanged signature: logged once")

    utimesSync(reqPath("dir"), FIXED_MTIME_SECONDS + 10, FIXED_MTIME_SECONDS + 10)
    await ticks(w, 3)
    const records = w.logsNamed("inbox:request-invalid")
    assert.equal(records.length, 2, "a new mtime is a new signature")
    assert.ok(records.every((r) => r.fields.causeClass === "not a regular file"))
  })
})

describe("only exact request names are requests", () => {
  test("neighbouring names are ignored and a request whose id prefixes another id is still answered", async () => {
    writeRegistry()
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(join(messagesDir(), "notes.txt"), "{ torn")
    writeFileSync(join(messagesDir(), "x.req.json.tmp"), "{ torn")
    writeFileSync(join(messagesDir(), "x.req.json.bak"), "{ torn")
    // A response for another id whose name starts with this id and also contains "req".
    writeFileSync(join(messagesDir(), "req_ab.res.json"), JSON.stringify({ requestId: "req_ab", reply: "other" }))
    writeRequest("req_a", OWNED_SESSION)
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await w.tick()
    await w.waitFor("inbox:response-written")
    assert.deepEqual(answerer.prompts, [QUESTION_TEXT], "req_a is answered despite req_ab.res.json")
    assert.equal(readResponse("req_a").reply, REPLY_TEXT)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 0, "no neighbour is judged as a request")
    await ticks(w, 3)
    assert.equal(answerer.prompts.length, 1)
  })

  test("the request id is the file name minus the final suffix only", async () => {
    writeRegistry()
    const id = "x.req.jsonb"
    writeRequest(id, OWNED_SESSION)
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await w.tick()
    await w.waitFor("inbox:response-written")
    assert.deepEqual(answerer.prompts, [QUESTION_TEXT], "delivered exactly once")
    assert.deepEqual(
      readdirSync(messagesDir()).filter((f) => f.endsWith(".res.json")),
      [`${id}.res.json`],
      "the response is written under the exact id and nowhere else",
    )
    assert.equal(readResponse(id).requestId, id)
    assert.equal(readResponse(id).reply, REPLY_TEXT)
  })
})

// ---------------------------------------------------------------------------
// Entries the poll skips before touching the file. Each state below is held
// while the request file is rewritten to something invalid: were the skip
// moved after the read, the file would be lstat'ed and judged.
// ---------------------------------------------------------------------------

/** Count every lstat and open of a request file (the only calls that touch it); returns touches per request id. */
function spyRequestTouches(): (id: string) => number {
  const touched: string[] = []
  const originalLstat = fsPromises.lstat.bind(fsPromises)
  mock.method(fsPromises, "lstat", async (path: string, ...rest: unknown[]) => {
    touched.push(String(path))
    return originalLstat(path, ...(rest as []))
  })
  const originalOpen = fsPromises.open.bind(fsPromises)
  mock.method(fsPromises, "open", async (path: string, ...rest: unknown[]) => {
    touched.push(String(path))
    return originalOpen(path, ...(rest as []))
  })
  return (id) => touched.filter((p) => p === reqPath(id)).length
}

/** Assert that ticks left the skipped request file untouched and judged nothing. */
function assertSkippedUntouched(w: Watcher, touchesOf: (id: string) => number, id: string): void {
  assert.equal(touchesOf(id), 0, "a skipped entry is neither lstat'ed nor opened")
  assert.equal(w.logsNamed("inbox:request-invalid").length, 0, "a skipped entry is not judged")
  assert.equal(w.logsNamed("inbox:request-invalid-suppressed").length, 0)
  assert.equal(w.logsNamed("inbox:request-invalid-streak-end").length, 0)
}

describe("entries whose id is in flight, pending, abandoned or answered are skipped untouched", () => {
  test("an id being asked is skipped untouched while its reply is awaited", async () => {
    writeRegistry()
    writeRequest("req_ask", OWNED_SESSION)
    const gate = deferred()
    const answerer = answeringCtx()
    const innerContext = answerer.ctx.session.context.bind(answerer.ctx.session)
    const ctx: SyncPluginContext = {
      ...answerer.ctx,
      session: {
        prompt: answerer.ctx.session.prompt,
        context: async (input) => {
          await gate.promise
          return innerContext(input)
        },
      },
    }
    const w = startWatcher(ctx)
    try {
      await w.tick()
      await w.waitFor("inbox:processing")
      writeFileSync(reqPath("req_ask"), "{ torn")
      const touchesOf = spyRequestTouches()
      await ticks(w, MANY_TICKS)
      assertSkippedUntouched(w, touchesOf, "req_ask")
      assert.equal(answerer.prompts.length, 1, "asked once")
    } finally {
      gate.resolve()
    }
    await w.waitFor("inbox:response-written")
    assert.equal(readResponse("req_ask").reply, REPLY_TEXT)
  })

  test("an id waiting for a response-write retry is skipped untouched and is still retried", async () => {
    writeRegistry()
    writeRequest("req_pend", OWNED_SESSION)
    const renames = blockResponseRenames("req_pend")
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx)
    await w.tick()
    await w.waitFor("inbox:response-write-fail")
    writeFileSync(reqPath("req_pend"), "{ torn")
    const touchesOf = spyRequestTouches()
    await ticks(w, MANY_TICKS)
    assertSkippedUntouched(w, touchesOf, "req_pend")
    assert.equal(answerer.prompts.length, 1, "not asked again")
    renames.blocked.clear()
    await w.tick()
    assert.equal(readResponse("req_pend").reply, REPLY_TEXT, "the pending answer is still written")
  })

  test("an id abandoned after a dropped answer is skipped untouched while its request file remains", async () => {
    writeRegistry()
    writeRequest("req_gone", OWNED_SESSION)
    blockResponseRenames("req_gone")
    const clock = fakeClock()
    const answerer = answeringCtx()
    const w = startWatcher(answerer.ctx, { now: clock.now, requestTimeoutMs: REQUEST_TIMEOUT_MS })
    await w.tick()
    await w.waitFor("inbox:response-write-fail")
    clock.advance(REQUEST_TIMEOUT_MS)
    await w.tick()
    assert.equal(w.logsNamed("inbox:response-dropped").length, 1, "the answer was dropped")
    writeFileSync(reqPath("req_gone"), "{ torn")
    const touchesOf = spyRequestTouches()
    await ticks(w, MANY_TICKS)
    assertSkippedUntouched(w, touchesOf, "req_gone")
    assert.equal(answerer.prompts.length, 1, "not asked again")
  })

  test("an id with a response file listed is skipped untouched, even when its request file is invalid", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("done"), "{ torn")
    writeFileSync(resPath("done"), JSON.stringify({ requestId: "done", reply: REPLY_TEXT, createdAt: 1 }))
    const touchesOf = spyRequestTouches()
    const w = startWatcher(parkedCtx())
    await ticks(w, MANY_TICKS)
    assertSkippedUntouched(w, touchesOf, "done")
  })

  test("an invalid file that gains a response is never judged again but stays tracked, keeping the streak open until the request file leaves", async () => {
    mkdirSync(messagesDir(), { recursive: true })
    writeFileSync(reqPath("late"), "{ torn")
    const w = startWatcher(parkedCtx())
    await ticks(w, 2)
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1, "judged once before the response appears")
    writeFileSync(resPath("late"), JSON.stringify({ requestId: "late", reply: REPLY_TEXT, createdAt: 1 }))
    const touchesOf = spyRequestTouches()
    await ticks(w, MANY_TICKS)
    assert.equal(touchesOf("late"), 0, "no longer lstat'ed or opened")
    assert.equal(w.logsNamed("inbox:request-invalid").length, 1)
    assert.equal(w.logsNamed("inbox:request-invalid-streak-end").length, 0, "the tracked file keeps the streak open")
    rmSync(reqPath("late"))
    await w.tick()
    const ends = w.logsNamed("inbox:request-invalid-streak-end")
    assert.equal(ends.length, 1, "the streak ends when the request file leaves the directory")
    assert.equal(ends[0]?.fields.logged, 1)
  })
})
