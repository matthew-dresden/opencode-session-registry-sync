/**
 * session-registry-sync: local opencode plugin (V2 `{ id, setup }` shape,
 * the only default-export shape opencode 2.3.x accepts for configured plugins).
 *
 * Standard implemented (owner-approved):
 * 1. Every opencode session auto-registers in the shared cross-session
 *    registry (`~/.local/state/opencode/agents-registry.json`) as soon as the
 *    session exists, no manual step.
 * 2. The registration is identified by the session NAME (`session.title`),
 *    stored in the additive `name` field.
 * 3. Session renames auto-sync: `session.renamed`/`session.updated` refresh
 *    `name`, and the previous name is appended to the capped additive
 *    `renamedFrom` trail so peers holding a stale name can re-resolve.
 * 4. Session deletion auto-removes the registry entry (`session.deleted`).
 * 5. Peers reference each other by name through the `find_session` tool,
 *    which fails with candidate lists on ambiguous or missing names and
 *    never guesses.
 * 6. Untitled sessions are auto-titled AT REGISTRATION TIME (first sync):
 *    the plugin derives `<project-dir-basename>-<session-id-short>` and sets
 *    it at the opencode level through the SDK session surface
 *    (`session.get` / `session.update`), so the entry is addressable by name
 *    from birth. An existing non-empty title is never overwritten; a manual
 *    rename always wins over the derived title and is recorded in
 *    `renamedFrom`. Attempts are made on session.created and on
 *    session.updated/renamed events while the session has no name (the first
 *    attempt usually happens at creation). A failed attempt is retried on
 *    later such events within a bounded per-session budget
 *    (`autoTitle.attempts` counts failed attempts across both event kinds;
 *    SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS, default 3), so events
 *    cannot storm the API. A counter is removed on session deletion, when
 *    the session is found already named (an event arrives for a session whose
 *    registry entry already has a name), and whenever an event leaves the
 *    session with a title and is processed without error (a successful
 *    auto-title, a manual rename, or a title from the live lookup); only an
 *    exhausted session that never gets a title keeps its counter, so the
 *    budget is not re-spent, and any other counter lives until process exit.
 *    `autotitle:exhausted` is therefore logged once per streak: again only
 *    after the counter was removed and the budget is spent anew. Counters,
 *    condition sets and lookup
 *    counts are kept only for session ids that match the allowlist (at most
 *    64 chars of [A-Za-z0-9_.-]); for any
 *    other id nothing is kept: its claim is attempted once per event, a
 *    failure is logged but never counted, and no condition is raised.
 * 7. Manual renames are the primary naming flow: the rename event itself is
 *    the authoritative name change; the trail is re-resolution support, not
 *    a second identity.
 *
 * Compatibility contract with the git plugin
 * (`opencode-cross-session-messaging@1.0.0`):
 * - Same registry file, same `{ version: 1, sessions }` shape, same atomic
 *   tmp+rename write discipline and stale-entry TTL. Extra per-entry fields
 *   (`name`) are ignored by that plugin's readers, so both writers coexist.
 * - Manual `register_session` keeps working and stays authoritative for
 *   `summary`; this plugin merges event data around it and never clobbers
 *   routing fields (`daemonId`, `serverUrl`) written by the other plugin.
 * - Registry entries written by this plugin carry THIS plugin's `daemonId`,
 *   and this plugin runs its own inbox watcher for them, so `ask_session`
 *   delivery works for auto-registered sessions without touching the git
 *   plugin's routing. Exactly one watcher owns each entry because each
 *   writer stamps a distinct daemonId.
 *
 * Event wire shapes (VERIFIED against the live opencode 2.3.2 HTTP event
 * feed by capturing raw SSE during a create/rename/delete cycle):
 * - `session.created` -> `{ type, data: { sessionID, slug, version, projectID,
 *   location: { directory }, subpath, title } }` (flat fields, no `info`)
 * - `session.renamed` -> `{ type, data: { sessionID, title } }` (renames are a
 *   dedicated event, not `session.updated`; the TUI rename and the CLI/SDK
 *   `session.update` both surface as this event)
 * - `session.deleted` -> `{ type, data: { sessionID } }`
 * - `session.updated` also handled (other mutable-session changes), same flat
 *   shape. The nested `info: Session` payload from the 2.0.x SDK types and
 *   the V1 `properties.info` shape are tolerated as fallbacks.
 *
 * Failure discipline: runtime failures never throw into the host
 * (handleSessionEvent returns null and logs `sync:fail`; tool-level failures
 * return readable error strings). The one exception is configuration: an
 * invalid operator-supplied environment value (heartbeat, stream or auto-title knobs)
 * fails plugin startup with a ConfigError; startup also fails, with a plain
 * Error, when no state dir can be resolved (neither XDG_STATE_HOME nor HOME
 * set). Conditions that impair sync or its diagnostics are also surfaced
 * loudly to the operator: one
 * `session-registry-sync: DEGRADED <code>: <detail>` stderr line per
 * transition and a WARNING banner prepended to every `find_session` result
 * (SyncHealth keeps the active conditions in process; its snapshot is
 * internal, used for the banner and tests). The conditions are
 * `event-stream-dead` (the event subscription failed more than the retry
 * budget allows, or the loop crashed unexpectedly; never clears until the
 * opencode session restarts), `registry-unreadable` (the registry file is
 * corrupt or cannot be read during event sync, find_session or the inbox
 * read; the plugin never overwrites it; clears on the next successful
 * registry read), `log-sink-failed` (the diagnostic log cannot be written;
 * clears on the next successful append), `session-describe-failed` (the host
 * session lookup failed for a NEW session whose event lacks directory or
 * projectId, so its registration was skipped instead of creating a hollow
 * entry) and `autotitle-failed` (a session could not be auto-titled within
 * its attempt budget and is unaddressable by find_session until it gets a
 * title another way). Both are per-session: SyncHealth keeps the set of
 * sessions behind each and the condition clears only when its set is empty,
 * so one session recovering never masks another. A session leaves the
 * `session-describe-failed` set when an event for it is processed without
 * error (finishRegistration runs after the registry update, including one
 * that wrote nothing, and including an event that carries directory and
 * projectId itself or a title), when it is found named (an event arrives for
 * a session whose registry entry already has a name), and when it is
 * deleted. It leaves the `autotitle-failed` set when an event leaves it with
 * a title and is processed without error (a manual rename, or a title from
 * the live lookup), when it is found named, and when it is deleted (an
 * exhausted session is never auto-titled again until its counter is
 * removed). Their details are generic and carry no session id. The sanitized
 * session id is scoped to exactly these places: the typed errors
 * (SessionDescribeError and AutoTitleError: message and fields) and the
 * `sessionId` field of the `autotitle:ok`, `autotitle:fail`,
 * `autotitle:exhausted`, `describe:exhausted`, `describe:lookup-failed` and
 * `sync:fail` log lines. That value is an allowlisted token (at most 64 chars
 * of [A-Za-z0-9_.-]) or the fixed placeholder `invalid-session-id`;
 * `autotitle:exhausted` and `describe:exhausted` are logged only for
 * allowlisted ids (an id outside the allowlist is never tracked), so they
 * never carry the placeholder. The `title` field of `autotitle:ok` is
 * escaped and capped at 200 chars. Other log lines (the `event:<action>`
 * lines and the inbox lines) carry host values as received and are outside
 * this guarantee. The `sync:fail` line of a skipped registration is logged
 * once per session while it stays in the `session-describe-failed` set (it
 * is logged again if the session left the set and later fails anew). Failed
 * lookups are counted per session against the same budget as auto-title
 * (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS: it bounds both auto-title
 * attempts and lookup failures per session); once the count reaches it the
 * host is no longer asked for that session (`describe:exhausted`, with the
 * number of suppressed repeats), the session stays unregistered and keeps
 * its set membership until an event carrying its own directory and
 * projectId registers it, it is found named, it is deleted, or the opencode
 * session restarts (the counts are process memory, so a restart resets the
 * budget). The lookup count is reset when a lookup succeeds, when the
 * session is found named, when an event leaves it with a title and is
 * processed without error, and when it is deleted; `describe:exhausted` is
 * therefore logged once per streak, and again only after a reset and a
 * newly spent budget. A lookup failure that does not skip a registration
 * (the session already has an entry, or the event carries directory and
 * projectId) is logged as `describe:lookup-failed` when it is the first
 * failure of a streak (until the lookup count is reset as above; a streak
 * whose first failure skipped a registration logged `sync:fail` instead),
 * and the event proceeds with its own fields, so a title-bearing update is
 * never lost. A dropped event
 * stream is
 * resubscribed with backoff before it is declared dead. If a loud channel
 * itself fails (a throwing stderr writer or log sink handler) a last-resort
 * `session-registry-sync: ERROR ...` line goes straight to process stderr.
 *
 * Not yet covered by the loud channels (best-effort, a later change
 * addresses them): registry write failures during event sync are logged only;
 * the inbox directory listing, request-file read and response write failures
 * are not surfaced.
 * Cause tokens and embedded paths in loud output are sanitized (allowlisted
 * tokens, escaped control characters) so no value can forge or split a line.
 */

import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import { hostname } from "node:os"
import { basename, dirname, join } from "node:path"

// ---------------------------------------------------------------------------
// Constants (mirroring opencode-cross-session-messaging src/constants.ts).
// Operational knobs are env-overridable; no other hard-coded environment.
// ---------------------------------------------------------------------------

const REGISTRY_SCHEMA_VERSION = 1 as const
const REGISTRY_FILENAME = "agents-registry.json"
const MESSAGES_DIR_NAME = "messages"
const LOG_FILENAME = "session-registry-sync.log"

/** Entries older than this in `updatedAt` are treated as stale. */
const STALE_ENTRY_TTL_MS = 24 * 60 * 60 * 1000

/** File-inbox poll interval (same cadence as the git plugin's watcher). */
const INBOX_POLL_MS = 1_000

/** Reply-wait budget for a delivered inbox question. */
const INBOX_REQUEST_TIMEOUT_MS = 5 * 60_000

/** Poll interval while waiting for the target session's reply. */
const RESPONSE_POLL_MS = 500

/**
 * Minimum gap between `updatedAt` heartbeats for live-but-unchanged
 * sessions, so long-running sessions do not drift past the 24h stale
 * cutoff. Override with SESSION_REGISTRY_SYNC_HEARTBEAT_MS (integer >= 1;
 * an invalid value fails plugin startup with a ConfigError).
 */
const DEFAULT_HEARTBEAT_MS = 60 * 60 * 1000

/**
 * Consecutive failed event-stream attempts tolerated before the stream is
 * declared dead. Override with SESSION_REGISTRY_SYNC_STREAM_MAX_RETRIES
 * (integer >= 0; an invalid value fails plugin startup with a ConfigError).
 */
const DEFAULT_STREAM_MAX_RETRIES = 5

/**
 * Base backoff (ms) between event-stream resubscribe attempts; attempt N
 * waits N * this value. Override with SESSION_REGISTRY_SYNC_STREAM_RETRY_MS
 * (integer >= 0; an invalid value fails plugin startup with a ConfigError).
 */
const DEFAULT_STREAM_RETRY_MS = 1000

/**
 * Health window (ms): a stream that stayed alive at least this long before
 * failing resets the consecutive-failure counter; a shorter-lived stream
 * (even one that delivered events) keeps accumulating, so a flapping stream
 * is eventually declared dead instead of hot-looping. Override with
 * SESSION_REGISTRY_SYNC_STREAM_HEALTHY_MS (integer >= 1; an invalid value
 * fails plugin startup with a ConfigError).
 */
const DEFAULT_STREAM_HEALTHY_MS = 60_000

/**
 * Per-session budget of failed host calls: auto-title attempts per untitled
 * session (the `autotitle-failed` condition is reported when it is spent) and
 * failed session lookups per session (`describe:exhausted` is logged and the
 * host is no longer asked for that session). Override with
 * SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS (integer >= 1; an invalid
 * value fails plugin startup with a ConfigError).
 */
const DEFAULT_AUTOTITLE_MAX_ATTEMPTS = 3

const AUTOTITLE_MAX_ATTEMPTS_VAR = "SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS"
const STREAM_MAX_RETRIES_VAR = "SESSION_REGISTRY_SYNC_STREAM_MAX_RETRIES"
const STREAM_RETRY_MS_VAR = "SESSION_REGISTRY_SYNC_STREAM_RETRY_MS"
const STREAM_HEALTHY_MS_VAR = "SESSION_REGISTRY_SYNC_STREAM_HEALTHY_MS"

/** renamedFrom trail is capped; oldest names fall off first. */
const RENAMED_FROM_LIMIT = 10

/** Chars of the session id used for the derived auto-title suffix. */
const AUTO_TITLE_ID_CHARS = 8

/** Cap (chars) on a host-supplied session title written to a log field. */
const LOG_TITLE_MAX_CHARS = 200

/** Derived auto-title format: <project-dir-basename>-<session-id-short>. */
export function deriveAutoTitle(directory: string, sessionId: string): string {
  const rawBase = basename(directory ?? "").toLowerCase()
  const base = rawBase.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)
  const idShort = sessionId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(-AUTO_TITLE_ID_CHARS)
  return `${base.length > 0 ? base : "session"}-${idShort}`
}

/** Plugin identity: the default export id and the component stamped on every typed error. */
const PLUGIN_ID = "session-registry-sync"

/**
 * Typed configuration failure: an operator-supplied environment value is
 * invalid. Carries the component, the variable name, the rejected raw value
 * (non-secret numeric config only; never use this for secrets) and a
 * remediation sentence. The message always embeds all of them.
 */
export class ConfigError extends Error {
  readonly component = PLUGIN_ID
  readonly variable: string
  readonly value: string
  readonly remediation: string

  constructor(variable: string, value: string, remediation: string) {
    super(
      `${PLUGIN_ID}: invalid configuration ${variable}=${JSON.stringify(value)}. ${remediation}`,
    )
    this.name = "ConfigError"
    this.variable = variable
    this.value = value
    this.remediation = remediation
  }
}

/**
 * Shared reader for integer environment knobs (reuse it for every numeric
 * knob so validation stays uniform).
 *
 * - Unset, empty or whitespace-only: returns `defaultValue` (the caller's
 *   named constant).
 * - Otherwise the value, trimmed of surrounding whitespace, must be a plain
 *   base-10 non-negative integer (digits only: no sign, decimal point,
 *   exponent, separators, "NaN"/"Infinity") within the safe-integer range and
 *   >= `min`; anything else throws ConfigError. There is no silent fallback.
 */
export function readIntegerEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  options: { defaultValue: number; min: number },
): number {
  const raw = env[name]
  if (raw === undefined || raw.trim().length === 0) return options.defaultValue
  const remediation = `Unset ${name} to use the default (${options.defaultValue}) or set it to an integer >= ${options.min}.`
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) throw new ConfigError(name, raw, remediation)
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < options.min) {
    throw new ConfigError(name, raw, remediation)
  }
  return parsed
}

/** Heartbeat gap; an invalid SESSION_REGISTRY_SYNC_HEARTBEAT_MS throws ConfigError. */
export function heartbeatMs(env: NodeJS.ProcessEnv = process.env): number {
  return readIntegerEnv(env, "SESSION_REGISTRY_SYNC_HEARTBEAT_MS", {
    defaultValue: DEFAULT_HEARTBEAT_MS,
    min: 1,
  })
}

/** Event-stream retry budget; an invalid SESSION_REGISTRY_SYNC_STREAM_MAX_RETRIES throws ConfigError. */
export function streamMaxRetries(env: NodeJS.ProcessEnv = process.env): number {
  return readIntegerEnv(env, STREAM_MAX_RETRIES_VAR, {
    defaultValue: DEFAULT_STREAM_MAX_RETRIES,
    min: 0,
  })
}

/** Event-stream base backoff; an invalid SESSION_REGISTRY_SYNC_STREAM_RETRY_MS throws ConfigError. */
export function streamRetryMs(env: NodeJS.ProcessEnv = process.env): number {
  return readIntegerEnv(env, STREAM_RETRY_MS_VAR, {
    defaultValue: DEFAULT_STREAM_RETRY_MS,
    min: 0,
  })
}

/** Auto-title attempt budget; an invalid SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS throws ConfigError. */
export function autoTitleMaxAttempts(env: NodeJS.ProcessEnv = process.env): number {
  return readIntegerEnv(env, AUTOTITLE_MAX_ATTEMPTS_VAR, {
    defaultValue: DEFAULT_AUTOTITLE_MAX_ATTEMPTS,
    min: 1,
  })
}

/** Stream health window; an invalid SESSION_REGISTRY_SYNC_STREAM_HEALTHY_MS throws ConfigError. */
export function streamHealthyMs(env: NodeJS.ProcessEnv = process.env): number {
  return readIntegerEnv(env, STREAM_HEALTHY_MS_VAR, {
    defaultValue: DEFAULT_STREAM_HEALTHY_MS,
    min: 1,
  })
}

/**
 * Registry/message/log root. Default follows the git plugin's XDG layout
 * (`$XDG_STATE_HOME/opencode` else `$HOME/.local/state/opencode`).
 * SESSION_REGISTRY_SYNC_STATE_DIR redirects everything for isolated tests.
 */
export function getStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SESSION_REGISTRY_SYNC_STATE_DIR?.trim()
  if (override && override.length > 0) return override
  const xdg = env.XDG_STATE_HOME?.trim()
  if (xdg && xdg.length > 0) return join(xdg, "opencode")
  const home = env.HOME?.trim()
  if (!home || home.length === 0) {
    throw new Error("session-registry-sync: neither XDG_STATE_HOME nor HOME is set")
  }
  return join(home, ".local", "state", "opencode")
}

export function getRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getStateDir(env), REGISTRY_FILENAME)
}

export function getMessagesDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(getStateDir(env), MESSAGES_DIR_NAME)
}

function getLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getStateDir(env), LOG_FILENAME)
}

// ---------------------------------------------------------------------------
// Types (structural, zero runtime dependencies on the host or the git plugin).
// ---------------------------------------------------------------------------

/** Mirrors the git plugin's RegistryEntry plus the additive fields. */
export interface RegistryEntry {
  sessionId: string
  name?: string
  /** Previous names, most recent last, capped at RENAMED_FROM_LIMIT. */
  renamedFrom?: string[]
  summary: string
  directory: string
  projectId: string
  serverUrl?: string
  daemonId?: string
  deviceName?: string
  registeredAt: number
  updatedAt: number
}

export interface Registry {
  version: typeof REGISTRY_SCHEMA_VERSION
  sessions: Record<string, RegistryEntry>
}

interface SessionEventLike {
  type?: unknown
  data?: unknown
  properties?: unknown
}

/**
 * Session-identifying fields as extracted from a wire event. On opencode 2.3.x
 * the HTTP event feed serializes session payloads FLAT on `data`
 * (`{ sessionID, title, projectID, location: { directory } }`), and renames
 * arrive as a dedicated `session.renamed` event; the `info` nested shape from
 * earlier 2.0.x SDKs is tolerated as a fallback.
 */
export interface ExtractedSessionEvent {
  kind: "created" | "updated" | "deleted"
  sessionId: string
  title: string
  directory: string
  projectId: string
}

/** Structural subset of the V2 plugin context this plugin uses. */
export interface SyncPluginContext {
  readonly session: {
    prompt(input: { sessionID: string; text: string }): Promise<unknown>
    context(input: { sessionID: string }): Promise<readonly unknown[]>
    get?(input: { sessionID: string }): Promise<unknown>
    update?(input: { sessionID: string; title?: string }): Promise<unknown>
  }
  readonly tool: {
    transform(callback: (editor: ToolEditor) => void | Promise<void>): Promise<unknown>
  }
  readonly event: {
    subscribe(options?: { signal?: AbortSignal }): AsyncIterable<SessionEventLike>
  }
}

export interface ToolEditor {
  add(tool: SyncToolDefinition): void
}

export interface SyncToolContext {
  readonly sessionID: string
  readonly signal?: AbortSignal
}

export interface SyncToolDefinition {
  readonly name: string
  readonly description: string
  readonly input: {
    readonly type: "object"
    readonly properties: Record<string, Record<string, unknown>>
    readonly required?: readonly string[]
    readonly additionalProperties: false
  }
  readonly execute: (
    input: Record<string, unknown>,
    context: SyncToolContext,
  ) => Promise<{ content: string }>
}

// ---------------------------------------------------------------------------
// Sync health: the loud channels for conditions that impair sync or its diagnostics.
// ---------------------------------------------------------------------------

export type DegradedCode =
  | "event-stream-dead"
  | "registry-unreadable"
  | "log-sink-failed"
  | "session-describe-failed"
  | "autotitle-failed"

export interface DegradedCondition {
  code: DegradedCode
  /** Epoch ms when the condition first became degraded. */
  since: number
  /** Component, failing path/input, cause and remediation only (never content or secrets). */
  detail: string
}

/**
 * In-process registry of active degraded conditions. `report` is idempotent
 * per code and returns true only when the condition newly becomes degraded,
 * so callers emit exactly one stderr line per transition.
 *
 * The two per-session conditions (`session-describe-failed`,
 * `autotitle-failed`) also keep the set of sessions behind them
 * (`addSubject`); `removeSubject` and `forgetSession` clear such a condition
 * only when its set becomes empty, so one session recovering never masks
 * another that is still failing. `addSubject` returning true also serves as
 * the once-per-session gate for the `sync:fail` line of a skipped
 * registration. SyncHealth additionally counts host lookup failures per
 * session (the lookup budget). The sets and counters hold session ids only,
 * and callers keep them only for allowlisted ids (see isTrackedSessionId).
 * A session leaves the `session-describe-failed` set when an event for it is
 * processed without error, and leaves every set and the counter when an event
 * leaves it with a title (processed without error), it is found named, or it
 * is deleted; a successful lookup only resets the lookup count.
 */
export class SyncHealth {
  private readonly active = new Map<DegradedCode, { since: number; detail: string }>()
  private readonly subjects = new Map<DegradedCode, Set<string>>()
  private readonly lookupFailures = new Map<string, number>()

  report(code: DegradedCode, detail: string): boolean {
    if (this.active.has(code)) return false
    this.active.set(code, { since: Date.now(), detail })
    return true
  }

  /** Clears a condition that has no per-session set (the three global conditions). */
  clear(code: DegradedCode): void {
    this.active.delete(code)
  }

  /** Adds a session to a condition's set; true when it was not a member before. */
  addSubject(code: DegradedCode, sessionId: string): boolean {
    const members = this.subjects.get(code) ?? new Set<string>()
    const added = !members.has(sessionId)
    members.add(sessionId)
    this.subjects.set(code, members)
    return added
  }

  /** Removes a session from a condition's set; an emptied set clears the condition. */
  removeSubject(code: DegradedCode, sessionId: string): void {
    const members = this.subjects.get(code)
    if (!members) return
    members.delete(sessionId)
    if (members.size > 0) return
    this.subjects.delete(code)
    this.active.delete(code)
  }

  /** Counts one failed host lookup for a session and returns the new count. */
  countLookupFailure(sessionId: string): number {
    const next = (this.lookupFailures.get(sessionId) ?? 0) + 1
    this.lookupFailures.set(sessionId, next)
    return next
  }

  /** Failed host lookups counted for a session since its last success or forget. */
  lookupFailureCount(sessionId: string): number {
    return this.lookupFailures.get(sessionId) ?? 0
  }

  /** A host lookup for the session succeeded: its failure count starts over. */
  resetLookupFailures(sessionId: string): void {
    this.lookupFailures.delete(sessionId)
  }

  /** Removes a session from every set and counter (left with a title, found named, or deleted). */
  forgetSession(sessionId: string): void {
    for (const code of [...this.subjects.keys()]) this.removeSubject(code, sessionId)
    this.lookupFailures.delete(sessionId)
  }

  snapshot(): DegradedCondition[] {
    return [...this.active].map(([code, state]) => ({ code, since: state.since, detail: state.detail }))
  }
}

/** Writes one line (no trailing newline in `line`) to the operator-visible stderr. */
export type StderrWriter = (line: string) => void

export const defaultStderr: StderrWriter = (line) => {
  process.stderr.write(`${line}\n`)
}

export interface HealthChannels {
  health: SyncHealth
  stderr: StderrWriter
}

// Sanitizer shared by every string that reaches a stderr line, a health
// detail, the banner or a log cause field: cause tokens must match an
// allowlist (otherwise the fixed token), and embedded paths have control
// characters escaped so no value can forge or split a loud line.
const CAUSE_TOKEN_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/
const UNKNOWN_CAUSE_TOKEN = "unknown"
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g

/** Allowlisted cause token, or `unknown`. */
function causeToken(raw: unknown): string {
  return typeof raw === "string" && CAUSE_TOKEN_PATTERN.test(raw) ? raw : UNKNOWN_CAUSE_TOKEN
}

const SESSION_ID_PLACEHOLDER = "invalid-session-id"

/**
 * Host-controlled session id as it appears in the typed errors
 * (SessionDescribeError, AutoTitleError) and in the `sessionId` field of the
 * `autotitle:ok`, `autotitle:fail`, `describe:lookup-failed` and `sync:fail`
 * log lines: the allowlisted token (at most 64 chars of `[A-Za-z0-9_.-]`) or
 * a fixed placeholder, so an id there can neither be unbounded nor carry
 * quotes, control characters or anything that could forge a line. (The
 * `autotitle:exhausted` and `describe:exhausted` lines log only ids that
 * already match the allowlist; other log lines are not covered.)
 */
function sessionToken(raw: unknown): string {
  return typeof raw === "string" && CAUSE_TOKEN_PATTERN.test(raw) ? raw : SESSION_ID_PLACEHOLDER
}

/**
 * Only allowlisted session ids get per-session bookkeeping (attempt counters,
 * condition sets, lookup-failure counts): a host-controlled id outside the
 * allowlist (or longer than 64 chars) must not become an unbounded map key.
 */
function isTrackedSessionId(raw: string): boolean {
  return CAUSE_TOKEN_PATTERN.test(raw)
}

/** Escape control characters as \uXXXX so the text stays on one line. */
function escapeControl(text: string): string {
  return text.replace(CONTROL_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

/** errno code when present (EACCES, EISDIR...), otherwise the error class name; always allowlisted. */
function errnoOrName(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === "string" && code.length > 0) return causeToken(code)
  return causeToken(err instanceof Error ? err.name : typeof err)
}

const LAST_RESORT_REMEDIATION =
  "diagnostics or alerts may be lost; check the stderr stream and the log sink of the opencode process"

/**
 * Last-resort direct stderr line for when a loud channel itself fails. It
 * carries the component, an allowlisted cause token and a remediation only.
 * If process stderr itself throws there is no channel left to report to, so
 * that final failure is the one place it cannot be surfaced.
 */
function lastResortStderr(what: string, cause: unknown): void {
  try {
    process.stderr.write(
      `${PLUGIN_ID}: ERROR ${what} (cause ${errnoOrName(cause)}); ${LAST_RESORT_REMEDIATION}\n`,
    )
  } catch {
    // Nothing is left to report to: stderr is the last channel.
  }
}

/**
 * Mark a condition degraded; emits the stderr line only on a new transition.
 * The detail is forced onto one line (control characters escaped) and a
 * throwing stderr writer is reported through the last resort instead of
 * propagating into the caller; the health condition is recorded first so the
 * banner channel still shows it.
 */
function reportDegraded(channels: HealthChannels, code: DegradedCode, detail: string): void {
  const safeDetail = escapeControl(detail)
  if (!channels.health.report(code, safeDetail)) return
  try {
    channels.stderr(`${PLUGIN_ID}: DEGRADED ${code}: ${safeDetail}`)
  } catch (err: unknown) {
    lastResortStderr("stderr writer failed", err)
  }
}

/** One WARNING line per active condition plus a blank line; empty when healthy. */
function degradedBanner(health: SyncHealth): string {
  const lines = health
    .snapshot()
    .map(
      (c) =>
        `WARNING: ${PLUGIN_ID} degraded (${c.code}, since ${new Date(c.since).toISOString()}): ${c.detail}`,
    )
  return lines.length > 0 ? `${lines.join("\n")}\n\n` : ""
}

// ---------------------------------------------------------------------------
// Structured log (append-only, never throws into the host, never silent).
// ---------------------------------------------------------------------------

export type LogFn = (event: string, fields?: Record<string, unknown>) => void

/** Receives log-write outcomes so a dead log is reported instead of swallowed. */
export interface LogSink {
  onFailure(err: unknown, path: string): void
  onSuccess?(): void
}

export type Logger = LogFn & {
  /** Resolves when every queued append has settled (deterministic test seam). */
  idle(): Promise<void>
}

/**
 * Appends are serialized on one chain so lines keep call order and a failure
 * streak is well defined. A failed mkdir/append invokes `sink.onFailure`; a
 * successful append invokes `sink.onSuccess`. The logger never throws into
 * the caller, and a sink handler that throws is caught (last-resort stderr
 * line, chain stays alive) so later writes still land and `idle()` resolves.
 */
export function createLogger(stateDir: string, sink: LogSink): Logger {
  const path = join(stateDir, LOG_FILENAME)
  let tail: Promise<void> = Promise.resolve()
  // True while the sink's own handlers keep throwing: the last-resort stderr
  // line is emitted once per such streak, not once per log line.
  let handlerFailing = false
  const write = async (event: string, fields: Record<string, unknown> | undefined): Promise<void> => {
    let writeFailure: { err: unknown } | undefined
    try {
      const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + "\n"
      await fs.mkdir(stateDir, { recursive: true })
      await fs.appendFile(path, line, "utf8")
    } catch (err: unknown) {
      writeFailure = { err }
    }
    try {
      if (writeFailure) sink.onFailure(writeFailure.err, path)
      else sink.onSuccess?.()
      handlerFailing = false
    } catch (handlerErr: unknown) {
      // A throwing sink must neither poison the chain nor be silent.
      if (!handlerFailing) {
        handlerFailing = true
        lastResortStderr("log sink handler failed", handlerErr)
      }
    }
  }
  const log: LogFn = (event, fields) => {
    tail = tail.then(() => write(event, fields))
  }
  return Object.assign(log, { idle: () => tail })
}

/** Sink that reports a failed log write through stderr + health, once per failure streak. */
export function createLogSink(channels: HealthChannels): LogSink {
  return {
    onFailure(err, path) {
      reportDegraded(
        channels,
        "log-sink-failed",
        `${PLUGIN_ID}: cannot write log file ${path} (${errnoOrName(err)}); diagnostics are being lost. ` +
          "Check permissions and free disk space of the state dir.",
      )
    },
    onSuccess() {
      channels.health.clear("log-sink-failed")
    },
  }
}

// ---------------------------------------------------------------------------
// Registry I/O (same file, same atomic tmp+rename discipline as the git
// plugin; in-process writes serialized through one promise chain).
// ---------------------------------------------------------------------------

let writeChain: Promise<unknown> = Promise.resolve()

function emptyRegistry(): Registry {
  return { version: REGISTRY_SCHEMA_VERSION, sessions: {} }
}

export type RegistryCorruptCause =
  | "invalid JSON"
  | "root is not an object"
  | "unknown schema version"
  | "sessions is not an object"

const REGISTRY_CORRUPT_REMEDIATION =
  "inspect or repair the file, or remove it to start from an empty registry; the plugin never overwrites a corrupt registry"

const REGISTRY_READ_REMEDIATION =
  "check that the path is a readable regular file and that this process has permission to read it; the plugin does not modify it"

/**
 * The registry file exists but is not a valid `{ version: 1, sessions }`
 * document. Carries path and cause class only: never file content, never the
 * JSON.parse message, never the file's version value.
 */
export class RegistryCorruptError extends Error {
  readonly component = PLUGIN_ID
  readonly path: string
  readonly causeClass: RegistryCorruptCause
  readonly remediation = REGISTRY_CORRUPT_REMEDIATION

  constructor(path: string, causeClass: RegistryCorruptCause) {
    super(
      `${PLUGIN_ID}: registry file ${escapeControl(path)} is corrupt (${causeClass}). ${REGISTRY_CORRUPT_REMEDIATION}`,
    )
    this.name = "RegistryCorruptError"
    this.path = path
    this.causeClass = causeClass
  }
}

/** The registry file could not be read for a reason other than not existing. */
export class RegistryReadError extends Error {
  readonly component = PLUGIN_ID
  readonly path: string
  readonly code: string
  readonly remediation = REGISTRY_READ_REMEDIATION

  constructor(path: string, code: string) {
    const safeCode = causeToken(code)
    super(
      `${PLUGIN_ID}: registry file ${escapeControl(path)} cannot be read (${safeCode}). ${REGISTRY_READ_REMEDIATION}`,
    )
    this.name = "RegistryReadError"
    this.path = path
    this.code = safeCode
  }
}

const SESSION_DESCRIBE_REMEDIATION =
  "the host session lookup failed; a registration that needed it is skipped. The host is asked again on later events only until the per-session failure budget (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS) is spent; after that this plugin registers the session only from an event that carries its own directory and project id, until the opencode session restarts and resets the budget"

/**
 * The host session lookup needed to complete a registration failed. Carries
 * the session id and an allowlisted cause token only: never the host's error
 * message.
 */
export class SessionDescribeError extends Error {
  readonly component = PLUGIN_ID
  /** Allowlisted session id token (see sessionToken). */
  readonly sessionId: string
  readonly cause: string
  readonly remediation = SESSION_DESCRIBE_REMEDIATION

  constructor(sessionId: string, hostError: unknown) {
    const cause = errnoOrName(hostError)
    const token = sessionToken(sessionId)
    super(
      `${PLUGIN_ID}: cannot look up session ${token} in the host (${cause}). ${SESSION_DESCRIBE_REMEDIATION}`,
    )
    this.name = "SessionDescribeError"
    this.sessionId = token
    this.cause = cause
  }
}

const AUTOTITLE_REMEDIATION =
  "the host could not set the session title; the claim is retried on later created or updated events while the session has no name, until the attempt budget is spent"

/**
 * One failed auto-title attempt. Carries the session id, the attempt number
 * and an allowlisted cause token only: never the host's error message.
 */
export class AutoTitleError extends Error {
  readonly component = PLUGIN_ID
  /** Allowlisted session id token (see sessionToken). */
  readonly sessionId: string
  readonly attempt: number
  readonly maxAttempts: number
  readonly cause: string
  readonly remediation = AUTOTITLE_REMEDIATION

  constructor(sessionId: string, attempt: number, maxAttempts: number, hostError: unknown) {
    const cause = errnoOrName(hostError)
    const token = sessionToken(sessionId)
    super(
      `${PLUGIN_ID}: auto-title attempt ${attempt} of ${maxAttempts} failed for session ${token} (${cause}). ${AUTOTITLE_REMEDIATION}`,
    )
    this.name = "AutoTitleError"
    this.sessionId = token
    this.attempt = attempt
    this.maxAttempts = maxAttempts
    this.cause = cause
  }
}

/**
 * ENOENT -> empty registry; other read errors -> RegistryReadError; invalid
 * JSON / wrong shape -> RegistryCorruptError.
 */
export async function readRegistry(env: NodeJS.ProcessEnv = process.env): Promise<Registry> {
  const path = getRegistryPath(env)
  let raw: string
  try {
    raw = await fs.readFile(path, "utf8")
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === "ENOENT") return emptyRegistry()
    throw new RegistryReadError(path, errnoOrName(err))
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new RegistryCorruptError(path, "invalid JSON")
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new RegistryCorruptError(path, "root is not an object")
  }
  const candidate = parsed as { version?: unknown; sessions?: unknown }
  if (candidate.version !== REGISTRY_SCHEMA_VERSION) {
    throw new RegistryCorruptError(path, "unknown schema version")
  }
  if (typeof candidate.sessions !== "object" || candidate.sessions === null) {
    throw new RegistryCorruptError(path, "sessions is not an object")
  }
  return {
    version: REGISTRY_SCHEMA_VERSION,
    sessions: candidate.sessions as Registry["sessions"],
  }
}

async function writeRegistry(next: Registry, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const path = getRegistryPath(env)
  await fs.mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const json = JSON.stringify(next, null, 2)
  try {
    await fs.writeFile(tmp, json, "utf8")
    await fs.rename(tmp, path)
  } catch (err) {
    await fs.unlink(tmp).catch(() => {})
    throw err
  }
}

/** Serialized read-modify-write; the mutator returns undefined to skip writing. */
function mutate(mutator: (file: Registry) => Promise<Registry | undefined>): Promise<void> {
  const run = async (): Promise<void> => {
    const file = await readRegistry()
    const next = await mutator(file)
    if (next) await writeRegistry(next)
  }
  const next: Promise<void> = writeChain.then(run, run)
  writeChain = next
  return next
}

// ---------------------------------------------------------------------------
// Event -> registry sync core (exported for the isolated validation harness).
// ---------------------------------------------------------------------------

/**
 * Auto-title wiring. The failed-attempt counters, the attempt budget and the
 * claim function only make sense together, so they travel as one object: a
 * SyncDeps either has all of them or none (the pure-core harness and hosts
 * without session.get/update).
 */
export interface AutoTitleDeps {
  /** Failed attempts per session id. */
  attempts: Map<string, number>
  /** Attempt budget per session (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS). */
  maxAttempts: number
  /**
   * Claim an addressable title for an untitled session: returns the session's
   * authoritative title if it already has one, otherwise sets `candidate` at
   * the opencode level and returns it. Installed by setup() from the plugin
   * context.
   */
  claim: (sessionId: string, candidate: string) => Promise<string>
}

/**
 * Live session lookup wiring: the lookup function and its per-session budget
 * of failed calls travel together (absent in the pure-core validation harness
 * and on hosts without session.get/update).
 */
export interface DescribeDeps {
  /**
   * Authoritative session info for the registration path: wire events may be
   * partial (session.renamed carries only sessionID+title), so registration
   * fills missing directory/projectId/title from the live session.
   */
  lookup: (sessionId: string) => Promise<{
    title?: string
    directory?: string
    projectId?: string
  }>
  /** Failed lookups per session before the host is no longer asked (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS). */
  maxFailures: number
}

export interface SyncDeps extends HealthChannels {
  daemonId: string
  deviceName: string
  log: LogFn
  heartbeat: number
  /** Auto-title wiring; absent in the pure-core validation harness and on hosts without session.get/update. */
  autoTitle?: AutoTitleDeps
  /** Live session lookup wiring; absent in the pure-core validation harness and on hosts without session.get/update. */
  describe?: DescribeDeps
}

export interface SyncEventOutcome {
  action: "created" | "renamed" | "touched" | "updated-fields" | "removed" | "skipped"
  sessionId: string
  name?: string
}

function fieldString(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function payloadDirectory(payload: Record<string, unknown>): string {
  const location = payload.location
  if (location && typeof location === "object") {
    const dir = fieldString((location as Record<string, unknown>).directory)
    if (dir.length > 0) return dir
  }
  return fieldString(payload.directory)
}

/**
 * Extract session fields from a wire event. Verified shapes:
 * - opencode 2.3.x HTTP feed (flat): `session.created` ->
 *   `{ sessionID, slug, version, projectID, location: { directory }, title }`,
 *   `session.renamed` -> `{ sessionID, title }`, `session.deleted` ->
 *   `{ sessionID }`.
 * - earlier 2.0.x SDK shape (nested, tolerated): `{ sessionID, info: Session }`.
 * - V1 legacy (tolerated): `properties: { sessionID, info: Session }`.
 * Returns null for events this plugin does not own or malformed payloads.
 */
export function extractSessionEvent(event: SessionEventLike): ExtractedSessionEvent | null {
  const type = typeof event.type === "string" ? event.type : ""
  let kind: ExtractedSessionEvent["kind"]
  if (type === "session.created") kind = "created"
  else if (type === "session.renamed" || type === "session.updated") kind = "updated"
  else if (type === "session.deleted") kind = "deleted"
  else return null
  const payload = (event.data ?? event.properties ?? {}) as Record<string, unknown>
  const info = (payload.info ?? {}) as Record<string, unknown>
  const sessionId =
    fieldString(payload.sessionID) ||
    fieldString(info.id)
  if (!sessionId) return null
  return {
    kind,
    sessionId,
    title: fieldString(payload.title) || fieldString(info.title),
    directory: payloadDirectory(payload) || fieldString(info.directory),
    projectId: fieldString(payload.projectID) || fieldString(info.projectID),
  }
}

function mergedEntry(
  existing: RegistryEntry | undefined,
  extracted: ExtractedSessionEvent,
  deps: SyncDeps,
  now: number,
): RegistryEntry {
  const keptSummary =
    typeof existing?.summary === "string" && existing.summary.trim().length > 0
      ? existing.summary
      : extracted.title
  return {
    sessionId: extracted.sessionId,
    name: extracted.title.length > 0 ? extracted.title : undefined,
    renamedFrom: existing?.renamedFrom,
    summary: keptSummary,
    directory: extracted.directory.length > 0 ? extracted.directory : (existing?.directory ?? ""),
    projectId: extracted.projectId.length > 0 ? extracted.projectId : (existing?.projectId ?? ""),
    // Preserve the owning writer's routing fields; stamp ours only when absent.
    serverUrl: existing?.serverUrl,
    daemonId: existing?.daemonId ?? deps.daemonId,
    deviceName: existing?.deviceName ?? deps.deviceName,
    registeredAt: existing?.registeredAt ?? now,
    updatedAt: now,
  }
}

/**
 * Current registry entry for a session. Registry read failures propagate (a
 * missing file is already an empty registry), so an unreadable registry
 * stops the event before any title claiming or session enrichment runs.
 */
async function existingEntry(sessionId: string): Promise<RegistryEntry | undefined> {
  const file = await readRegistry()
  return file.sessions[sessionId]
}

function hasName(entry: RegistryEntry | undefined): boolean {
  return typeof entry?.name === "string" && entry.name.length > 0
}

/**
 * Drop everything the per-session failure bookkeeping holds for a session:
 * its auto-title attempt counter, its lookup-failure count and its
 * memberships in the per-session condition sets (a condition clears when its
 * set becomes empty). Called when the session is deleted, is found named, or
 * an event leaves it with a title.
 */
function forgetSession(deps: SyncDeps, sessionId: string): void {
  deps.autoTitle?.attempts.delete(sessionId)
  deps.health.forgetSession(sessionId)
}

/**
 * Bookkeeping after an event's registry update completed without error (the
 * session has an entry; the update may have written nothing): it leaves the
 * `session-describe-failed` set, and an event that left it with a title
 * forgets it entirely (attempt counter, lookup failures and every set).
 */
function finishRegistration(deps: SyncDeps, sessionId: string, effectiveTitle: string): void {
  deps.health.removeSubject("session-describe-failed", sessionId)
  if (effectiveTitle.length > 0) forgetSession(deps, sessionId)
}

const AUTOTITLE_FAILED_DETAIL =
  `${PLUGIN_ID}: one or more sessions could not be auto-titled within the attempt budget and are ` +
  "unaddressable by find_session until each gets a title (a rename, or found named); " +
  "restarting the opencode session resets the attempt budget so a later event retries the claim; " +
  "the autotitle:exhausted log lines carry the session ids."

const SESSION_DESCRIBE_FAILED_DETAIL =
  `${PLUGIN_ID}: the host session lookup failed for one or more sessions, so their registration was skipped; ` +
  "the host is asked again on later events only until each session's failure budget (SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS) is spent; " +
  "after that a session registers only from an event that carries its own directory and project id, until the opencode session restarts and resets the budget; " +
  "the sync:fail log lines (error SessionDescribeError) and describe:exhausted lines carry the session ids."

/**
 * Auto-title an untitled session within its bounded attempt budget
 * (`autoTitle.attempts` counts failed attempts per session). A counter is
 * removed on deletion, when the session is found named, and whenever an event
 * leaves the session with a title and is processed without error (a
 * successful auto-title, a manual rename or a title from the live lookup: the
 * effective title makes the caller forget the session); only an exhausted
 * session that never gets a title keeps its counter, so the budget is not
 * re-spent. A failed claim is
 * counted and logged and yields '' for this event so a later created or
 * updated event retries; the attempt that spends the budget logs
 * `autotitle:exhausted` once and adds the session to the `autotitle-failed`
 * set. A session id outside the allowlist gets no bookkeeping: its claim is
 * attempted once per event, a failure is logged but never counted, and no
 * condition is raised.
 */
async function resolveUntitledName(
  extracted: ExtractedSessionEvent,
  deps: SyncDeps,
): Promise<string> {
  if (!deps.autoTitle) return ""
  const { attempts, maxAttempts, claim } = deps.autoTitle
  const sessionId = extracted.sessionId
  const token = sessionToken(sessionId)
  const tracked = isTrackedSessionId(sessionId)
  const spent = attempts.get(sessionId) ?? 0
  if (spent >= maxAttempts) return ""
  const attempt = spent + 1
  const candidate = deriveAutoTitle(extracted.directory, sessionId)
  try {
    const effective = await claim(sessionId, candidate)
    deps.log("autotitle:ok", {
      sessionId: token,
      title: escapeControl(effective.slice(0, LOG_TITLE_MAX_CHARS)),
    })
    return effective
  } catch (err: unknown) {
    if (tracked) attempts.set(sessionId, attempt)
    // errorFields carries the session id token, the attempt and the budget.
    deps.log("autotitle:fail", {
      title: candidate,
      ...errorFields(new AutoTitleError(sessionId, attempt, maxAttempts, err)),
    })
    if (tracked && attempt >= maxAttempts) {
      // Tracked ids are allowlisted tokens already.
      deps.log("autotitle:exhausted", { sessionId, attempts: attempt })
      deps.health.addSubject("autotitle-failed", sessionId)
      reportDegraded(deps, "autotitle-failed", AUTOTITLE_FAILED_DETAIL)
    }
    return ""
  }
}

const DESCRIBE_BUDGET_SPENT_CODE = "DESCRIBE_BUDGET_SPENT"

/**
 * Fill missing title/directory/projectId from the live session. Registration
 * must never create a hollow entry because a lookup failed: when the session
 * has no registry entry yet and the event lacks directory or projectId, the
 * failure throws SessionDescribeError and the event is skipped (reported
 * through `session-describe-failed`). Otherwise the event proceeds with the
 * fields it has (an existing entry keeps its fields; an event that carries
 * directory and projectId needs nothing more) and the first failure of a
 * streak is logged as `describe:lookup-failed` (a streak that began with a
 * skipped registration logged `sync:fail` instead); the streak ends when the
 * lookup succeeds or the session is found named, leaves with a title, or is
 * deleted. Failed lookups are counted per session; once the count reaches
 * the budget the host is no longer asked (`describe:exhausted` is logged
 * once per streak, with the number of suppressed repeats) and the same
 * decision is made from the event's own fields. A lookup that completes
 * resets the count (the session leaves the failure set when an event for it
 * is processed without error, see finishRegistration). Session ids outside the allowlist get no counters or
 * sets.
 */
async function enrichFromLiveSession(
  extracted: ExtractedSessionEvent,
  deps: SyncDeps,
  existing: RegistryEntry | undefined,
): Promise<ExtractedSessionEvent> {
  const describe = deps.describe
  if (!describe) return extracted
  const missingFields =
    extracted.title.length === 0 ||
    extracted.directory.length === 0 ||
    extracted.projectId.length === 0
  if (!missingFields) return extracted
  const sessionId = extracted.sessionId
  const tracked = isTrackedSessionId(sessionId)
  const wouldBeHollow =
    existing === undefined && (extracted.directory.length === 0 || extracted.projectId.length === 0)
  // An untracked id has no count (always 0), so it is never spent.
  if (deps.health.lookupFailureCount(sessionId) >= describe.maxFailures) {
    if (wouldBeHollow) {
      throw new SessionDescribeError(
        sessionId,
        Object.assign(new Error("lookup budget spent"), { code: DESCRIBE_BUDGET_SPENT_CODE }),
      )
    }
    return extracted
  }
  let info: Awaited<ReturnType<typeof describe.lookup>>
  try {
    info = await describe.lookup(sessionId)
  } catch (err: unknown) {
    const failure = new SessionDescribeError(sessionId, err)
    const failures = tracked ? deps.health.countLookupFailure(sessionId) : 0
    if (tracked && failures >= describe.maxFailures) {
      // Tracked ids are allowlisted tokens already.
      deps.log("describe:exhausted", {
        sessionId,
        failures,
        suppressedRepeats: failures - 1,
      })
    }
    if (wouldBeHollow) throw failure
    if (!tracked || failures === 1) deps.log("describe:lookup-failed", errorFields(failure))
    return extracted
  }
  deps.health.resetLookupFailures(sessionId)
  return {
    ...extracted,
    title: extracted.title.length > 0 ? extracted.title : (info.title?.trim() ?? ""),
    directory: extracted.directory.length > 0 ? extracted.directory : (info.directory ?? ""),
    projectId: extracted.projectId.length > 0 ? extracted.projectId : (info.projectId ?? ""),
  }
}

async function applySessionCreated(
  extracted: ExtractedSessionEvent,
  deps: SyncDeps,
): Promise<SyncEventOutcome> {
  let effectiveTitle = extracted.title
  let claimedExtracted = extracted
  if (effectiveTitle.length === 0) {
    const existing = await existingEntry(extracted.sessionId)
    if (hasName(existing)) {
      forgetSession(deps, extracted.sessionId)
    } else {
      claimedExtracted = await enrichFromLiveSession(extracted, deps, existing)
      effectiveTitle = claimedExtracted.title
      if (effectiveTitle.length === 0) {
        effectiveTitle = await resolveUntitledName(claimedExtracted, deps)
      }
    }
  }
  const claimed: ExtractedSessionEvent = { ...claimedExtracted, title: effectiveTitle }
  let outcome: SyncEventOutcome | undefined
  await mutate(async (file) => {
    const now = Date.now()
    const existingEntry = file.sessions[claimed.sessionId]
    if (existingEntry && existingEntry.name !== undefined && existingEntry.name.length > 0) {
      // The entry already carries its name (another writer or a beat event);
      // leave it untouched so we never clobber the owning writer's fields.
      outcome = { action: "skipped", sessionId: claimed.sessionId }
      return undefined
    }
    file.sessions[claimed.sessionId] = mergedEntry(existingEntry, claimed, deps, now)
    outcome = {
      action: "created",
      sessionId: claimed.sessionId,
      name: effectiveTitle.length > 0 ? effectiveTitle : undefined,
    }
    return file
  })
  finishRegistration(deps, extracted.sessionId, effectiveTitle)
  return outcome ?? { action: "skipped", sessionId: extracted.sessionId }
}

async function applySessionUpdated(
  extracted: ExtractedSessionEvent,
  deps: SyncDeps,
): Promise<SyncEventOutcome> {
  let effectiveTitle = extracted.title
  const existing = await existingEntry(extracted.sessionId)
  let claimedExtracted = extracted
  if (hasName(existing)) {
    forgetSession(deps, extracted.sessionId)
  } else {
    claimedExtracted = await enrichFromLiveSession(extracted, deps, existing)
    effectiveTitle = claimedExtracted.title
    if (effectiveTitle.length === 0) {
      effectiveTitle = await resolveUntitledName(claimedExtracted, deps)
    }
  }
  const claimed: ExtractedSessionEvent = { ...claimedExtracted, title: effectiveTitle }
  let outcome: SyncEventOutcome | undefined
  await mutate(async (file) => {
    const now = Date.now()
    const existing = file.sessions[claimed.sessionId]
    const title = claimed.title
    if (!existing) {
      // Self-heal: sessions created before this plugin activated register on
      // their next update event.
      file.sessions[claimed.sessionId] = mergedEntry(undefined, claimed, deps, now)
      outcome = {
        action: "created",
        sessionId: claimed.sessionId,
        name: title.length > 0 ? title : undefined,
      }
      return file
    }
    const previousName = typeof existing.name === "string" ? existing.name : ""
    const dirty: string[] = []
    if (title.length > 0 && previousName !== title) {
      if (previousName.length > 0) {
        const trail = (existing.renamedFrom ?? []).filter((n) => n !== title)
        trail.push(previousName)
        existing.renamedFrom = trail.slice(-RENAMED_FROM_LIMIT)
        dirty.push("renamedFrom")
      }
      existing.name = title
      dirty.push("name")
    }
    if (typeof existing.summary !== "string" || existing.summary.trim().length === 0) {
      existing.summary = title
      dirty.push("summary")
    }
    if (claimed.directory.length > 0 && existing.directory !== claimed.directory) {
      existing.directory = claimed.directory
      dirty.push("directory")
    }
    if (claimed.projectId.length > 0 && existing.projectId !== claimed.projectId) {
      existing.projectId = claimed.projectId
      dirty.push("projectId")
    }
    if (dirty.length > 0) {
      existing.updatedAt = now
      outcome = {
        action: dirty.includes("name") ? "renamed" : "updated-fields",
        sessionId: claimed.sessionId,
        name: title.length > 0 ? title : undefined,
      }
      return file
    }
    if (now - existing.updatedAt >= deps.heartbeat) {
      existing.updatedAt = now
      outcome = {
        action: "touched",
        sessionId: claimed.sessionId,
        name: title.length > 0 ? title : undefined,
      }
      return file
    }
    outcome = { action: "skipped", sessionId: claimed.sessionId }
    return undefined
  })
  finishRegistration(deps, extracted.sessionId, effectiveTitle)
  return outcome ?? { action: "skipped", sessionId: extracted.sessionId }
}

async function applySessionDeleted(sessionId: string, deps: SyncDeps): Promise<SyncEventOutcome> {
  forgetSession(deps, sessionId)
  let outcome: SyncEventOutcome | undefined
  await mutate(async (file) => {
    if (!(sessionId in file.sessions)) {
      outcome = { action: "skipped", sessionId }
      return undefined
    }
    delete file.sessions[sessionId]
    outcome = { action: "removed", sessionId }
    return file
  })
  return outcome ?? { action: "skipped", sessionId }
}

/** Handle one wire event; per-event failures are logged, never thrown. */
export async function handleSessionEvent(
  event: SessionEventLike,
  deps: SyncDeps,
): Promise<SyncEventOutcome | null> {
  const extracted = extractSessionEvent(event)
  if (!extracted) return null
  try {
    const outcome = await applyExtractedEvent(extracted, deps)
    deps.health.clear("registry-unreadable")
    return outcome
  } catch (err: unknown) {
    // A skipped registration (SessionDescribeError) is logged once per
    // session while it stays in the session-describe-failed set; the session
    // id must be allowlisted to be tracked at all, otherwise every occurrence
    // is logged and no condition is raised.
    const tracked = isTrackedSessionId(extracted.sessionId)
    const describeSkip = err instanceof SessionDescribeError
    const firstSkip = describeSkip && tracked && deps.health.addSubject("session-describe-failed", extracted.sessionId)
    if (!describeSkip || !tracked || firstSkip) {
      deps.log("sync:fail", {
        kind: extracted.kind,
        sessionId: sessionToken(extracted.sessionId),
        ...errorFields(err),
      })
    }
    if (err instanceof RegistryCorruptError || err instanceof RegistryReadError) {
      reportDegraded(deps, "registry-unreadable", err.message)
    }
    if (describeSkip && tracked) {
      reportDegraded(deps, "session-describe-failed", SESSION_DESCRIBE_FAILED_DETAIL)
    }
    return null
  }
}

function applyExtractedEvent(
  extracted: ExtractedSessionEvent,
  deps: SyncDeps,
): Promise<SyncEventOutcome> {
  switch (extracted.kind) {
    case "created":
      return applySessionCreated(extracted, deps)
    case "updated":
      return applySessionUpdated(extracted, deps)
    case "deleted":
      return applySessionDeleted(extracted.sessionId, deps)
  }
}

/** Structured log fields for a failure: typed registry errors expose path + cause, never content. */
function errorFields(err: unknown): Record<string, unknown> {
  if (err instanceof RegistryCorruptError) {
    return {
      error: err.name,
      component: err.component,
      path: err.path,
      causeClass: err.causeClass,
      remediation: err.remediation,
    }
  }
  if (err instanceof RegistryReadError) {
    return {
      error: err.name,
      component: err.component,
      path: err.path,
      code: err.code,
      remediation: err.remediation,
    }
  }
  if (err instanceof SessionDescribeError) {
    return {
      error: err.name,
      component: err.component,
      sessionId: err.sessionId,
      cause: err.cause,
      remediation: err.remediation,
    }
  }
  if (err instanceof AutoTitleError) {
    return {
      error: err.name,
      component: err.component,
      sessionId: err.sessionId,
      attempt: err.attempt,
      maxAttempts: err.maxAttempts,
      cause: err.cause,
      remediation: err.remediation,
    }
  }
  return { error: err instanceof Error ? err.message : String(err) }
}

// ---------------------------------------------------------------------------
// Live-entry listing and name lookup (find_session core).
// ---------------------------------------------------------------------------

export async function listLiveEntries(env: NodeJS.ProcessEnv = process.env): Promise<RegistryEntry[]> {
  const file = await readRegistry(env)
  const cutoff = Date.now() - STALE_ENTRY_TTL_MS
  return Object.values(file.sessions)
    .filter((e) => e.updatedAt >= cutoff)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

export interface LookupResult {
  status: "ok" | "missing" | "ambiguous"
  /** How the ok match was made: current name, or the renamedFrom trail. */
  via?: "name" | "renamedFrom"
  entries: RegistryEntry[]
  near: RegistryEntry[]
  allNames: string[]
}

/**
 * Resolve a session NAME against live entries. Exact match on the current
 * name is case-insensitive; if no current name matches, the capped
 * `renamedFrom` trail is consulted so peers holding a stale name still
 * re-resolve (reported via `via: "renamedFrom"`). Anything else fails with
 * candidates, never guesses.
 */
export function lookupByName(entries: RegistryEntry[], rawName: string, selfSessionId?: string): LookupResult {
  const query = rawName.trim().toLowerCase()
  const pool = entries.filter((e) => selfSessionId === undefined || e.sessionId !== selfSessionId)
  const nameOf = (e: RegistryEntry) => (e.name ?? "").trim().toLowerCase()
  const exact = pool.filter((e) => query.length > 0 && nameOf(e) === query)
  if (exact.length === 1) return { status: "ok", via: "name", entries: exact, near: [], allNames: [] }
  const trail = pool.filter(
    (e) => query.length > 0 && (e.renamedFrom ?? []).some((n) => n.trim().toLowerCase() === query),
  )
  if (trail.length === 1) {
    return { status: "ok", via: "renamedFrom", entries: trail, near: [], allNames: [] }
  }
  const near = pool.filter(
    (e) =>
      query.length > 0 &&
      nameOf(e).length > 0 &&
      (nameOf(e).includes(query) || query.includes(nameOf(e))),
  )
  return {
    status: exact.length > 1 || trail.length > 1 ? "ambiguous" : "missing",
    entries: exact.length > 0 ? exact : trail,
    near: exact.length > 1 || trail.length > 1 ? [] : near,
    allNames: pool.map((e) => e.name ?? "(unnamed)"),
  }
}

function formatEntryBrief(e: RegistryEntry, now: number): string {
  const ageMin = Math.max(0, Math.floor((now - e.updatedAt) / 60_000))
  const lines = [
    `- sessionId: ${e.sessionId}`,
    `  name: ${e.name ?? "(unnamed)"}`,
    `  directory: ${e.directory}`,
    `  summary: ${e.summary}`,
    `  device: ${e.deviceName ?? "unknown"} | updated: ${ageMin}m ago`,
  ]
  if (e.renamedFrom && e.renamedFrom.length > 0) {
    lines.push(`  renamed from: ${e.renamedFrom.join(", ")}`)
  }
  return lines.join("\n")
}

/** Core lookup; throws on registry failures (the caller reports them). */
async function findSessionContent(
  rawName: string,
  includeSelf: boolean,
  selfSessionId: string,
): Promise<string> {
  const entries = await listLiveEntries()
  const result = lookupByName(entries, rawName, includeSelf ? undefined : selfSessionId)
  const now = Date.now()
  if (result.status === "ok") {
    const match = result.entries[0]
    if (!match) return "find_session failed: internal, ok status without a match entry"
    const prefix =
      result.via === "renamedFrom"
        ? `Match found (session was renamed; current name: "${match.name ?? "(unnamed)"}"):\n`
        : "Match found:\n"
    return `${prefix}${formatEntryBrief(match, now)}`
  }
  if (result.status === "ambiguous") {
    const list = result.entries.map((e) => formatEntryBrief(e, now)).join("\n")
    return (
      `Ambiguous name "${rawName}" matches ${result.entries.length} sessions. ` +
      `Pick one explicitly by sessionId, do not guess:\n${list}`
    )
  }
  const nearList = result.near.length
    ? result.near.map((e) => formatEntryBrief(e, now)).join("\n")
    : result.allNames.length
      ? result.allNames.slice(0, 20).map((n) => `- ${n}`).join("\n")
      : "(no live sessions registered)"
  return (
    `No session named "${rawName}". ` +
    (result.near.length ? "Near matches (verify before use):\n" : "Known live session names:\n") +
    nearList
  )
}

export function createFindSessionTool(
  deps: Pick<SyncDeps, "log" | "health" | "stderr">,
): SyncToolDefinition {
  return {
    name: "find_session",
    description:
      "Resolve ANOTHER session by its NAME (the session title) to its registry entry. " +
      "Returns the target's sessionId for use with `ask_session`. Exact name match, case-insensitive. " +
      "Sessions are auto-titled at birth (<project-dir>-<short-id>) when never named, so every " +
      "registered session is addressable. If the exact name matches only a session's rename trail " +
      "(it was renamed), the match is reported as renamed-from rather than failing. " +
      "Ambiguous or missing names fail with candidate lists, the tool never guesses.",
    input: {
      type: "object",
      properties: {
        name: {
          type: "string",
          minLength: 1,
          description: "The peer session's name (its title, as shown in `list_sessions` output).",
        },
        includeSelf: {
          type: "boolean",
          description: "If true, include this session's own entry. Default false.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async execute(input, context) {
      const rawName = typeof input.name === "string" ? input.name : ""
      const includeSelf = input.includeSelf === true
      let content: string
      try {
        content = await findSessionContent(rawName, includeSelf, context.sessionID)
        deps.health.clear("registry-unreadable")
      } catch (err: unknown) {
        deps.log("find_session:fail", errorFields(err))
        if (err instanceof RegistryCorruptError || err instanceof RegistryReadError) {
          reportDegraded(deps, "registry-unreadable", err.message)
        }
        content = `find_session failed: ${err instanceof Error ? err.message : String(err)}`
      }
      return { content: `${degradedBanner(deps.health)}${content}` }
    },
  }
}

// ---------------------------------------------------------------------------
// Inbox: deliver ask_session questions targeted at entries this plugin owns.
// Same wire protocol as the git plugin's InboxWatcher (one .req.json per
// question, one .res.json per answer); ownership is keyed on daemonId, so
// each question is processed by exactly one watcher.
// ---------------------------------------------------------------------------

interface FileRequest {
  requestId: string
  toSessionId: string
  question: string
  createdAt: number
}

interface FileResponse {
  requestId: string
  reply?: string
  error?: string
  createdAt: number
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await fs.writeFile(tmp, JSON.stringify(value), "utf8")
    await fs.rename(tmp, path)
  } catch (err) {
    await fs.unlink(tmp).catch(() => {})
    throw err
  }
}

/** Abortable delay with listener cleanup (no leaked per-poll listeners). */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Aborted"))
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error("Aborted"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * Polling send-and-wait (same rationale as the git plugin's
 * askAndWaitForReply: the plugin API offers no reliable completion signal,
 * so the reply is polled with abort + deadline). Sends via
 * `session.prompt`, then polls `session.context` for the newest assistant
 * message created after the send.
 */
async function askAndWaitForReply(
  session: SyncPluginContext["session"],
  targetSessionId: string,
  question: string,
  timeoutMs: number,
  abort: AbortSignal | undefined,
): Promise<string> {
  const sentAt = Date.now()
  await session.prompt({ sessionID: targetSessionId, text: question })
  const deadline = sentAt + timeoutMs
  while (true) {
    if (abort?.aborted) throw new Error("Aborted")
    await delay(RESPONSE_POLL_MS, abort)
    if (Date.now() >= deadline) {
      throw new Error(`Session ${targetSessionId} did not respond within ${timeoutMs}ms`)
    }
    const items = await session.context({ sessionID: targetSessionId })
    const candidates = items
      .map((raw) => (raw ?? {}) as Record<string, unknown>)
      .filter((m) => m.type === "assistant")
      .map((m) => {
        const time = (m.time ?? {}) as Record<string, unknown>
        const created = typeof time.created === "number"
          ? time.created
          : typeof time.created === "string" && time.created !== ""
            ? Number(time.created)
            : 0
        return { created, content: m.content }
      })
      .filter((m) => m.created >= sentAt)
    if (candidates.length === 0) continue
    const last = candidates.reduce((a, b) => (a.created >= b.created ? a : b))
    const parts = Array.isArray(last.content) ? last.content : []
    const text = parts
      .map((p) => (p ?? {}) as Record<string, unknown>)
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("")
    if (text.length > 0) return text
  }
}

// startInbox is exported as a test seam (the git plugin injects `env` for the
// same reason): the validation harness exercises routing against a temp
// registry without a live daemon. It returns the poll tick so tests drive
// ticks deterministically instead of waiting on the interval.
export function startInbox(
  ctx: SyncPluginContext,
  deps: SyncDeps,
  env: NodeJS.ProcessEnv,
  onDispose: (task: () => Promise<void>) => void,
): () => Promise<void> {
  const processing = new Set<string>()
  let disposed = false
  // One log line per registry-read failure streak (a successful read ends it).
  let registryReadFailing = false
  const tick = async (): Promise<void> => {
    if (disposed) return
    let files: string[]
    try {
      files = await fs.readdir(getMessagesDir(env))
    } catch {
      return
    }
    for (const file of files) {
      if (!file.endsWith(".req.json")) continue
      const requestId = file.replace(".req.json", "")
      if (processing.has(requestId)) continue
      if (files.includes(`${requestId}.res.json`)) continue
      let req: FileRequest | null
      try {
        req = JSON.parse(await fs.readFile(join(getMessagesDir(env), file), "utf8")) as FileRequest
      } catch {
        continue
      }
      if (!req?.toSessionId || !req.question) continue
      let entry: RegistryEntry | undefined
      try {
        entry = (await readRegistry(env)).sessions[req.toSessionId]
        registryReadFailing = false
        deps.health.clear("registry-unreadable")
      } catch (err: unknown) {
        if (!registryReadFailing) {
          registryReadFailing = true
          deps.log("inbox:registry-read-fail", errorFields(err))
        }
        if (err instanceof RegistryCorruptError || err instanceof RegistryReadError) {
          reportDegraded(deps, "registry-unreadable", err.message)
        }
        continue
      }
      if (!entry?.daemonId || entry.daemonId !== deps.daemonId) continue
      processing.add(requestId)
      void (async () => {
        deps.log("inbox:processing", { requestId, toSessionId: req.toSessionId })
        let response: FileResponse
        try {
          const reply = await askAndWaitForReply(
            ctx.session,
            req.toSessionId,
            req.question,
            INBOX_REQUEST_TIMEOUT_MS,
            undefined,
          )
          response = { requestId, reply, createdAt: Date.now() }
          deps.log("inbox:responded", { requestId, replyChars: reply.length })
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err)
          response = { requestId, error: errMsg, createdAt: Date.now() }
          deps.log("inbox:process-error", { requestId, error: errMsg })
        }
        await writeJsonAtomic(join(getMessagesDir(env), `${requestId}.res.json`), response).catch(() => {})
        processing.delete(requestId)
      })()
    }
  }
  const timer = setInterval(() => void tick(), INBOX_POLL_MS)
  timer.unref?.()
  onDispose(async () => {
    disposed = true
    clearInterval(timer)
  })
  return tick
}

// ---------------------------------------------------------------------------
// Event loop: session.created / renamed / updated / deleted -> registry.
// ---------------------------------------------------------------------------

export interface EventLoopOptions {
  /** Consecutive failed attempts tolerated before the stream is declared dead. */
  maxRetries: number
  /** Base backoff: failed attempt N waits `retryMs * N` before resubscribing. */
  retryMs: number
  /** A stream alive at least this long (ms) before failing resets the failure counter. */
  healthyMs: number
  /** Clock seam (default Date.now) so the health window is testable without sleeping. */
  now?: () => number
}

/**
 * Subscribe and sync until aborted. A throw from subscribe()/iteration, or a
 * clean end of the stream while not aborted, is a stream failure: it is
 * logged and the stream is resubscribed after `retryMs * attempt`. The
 * consecutive-failure counter resets only when the stream that just failed
 * had stayed alive at least `healthyMs` since its subscribe (delivering
 * events does not count, so a stream that delivers one event and dies
 * immediately keeps accumulating). After `maxRetries` consecutive failed
 * attempts (so `maxRetries + 1` subscribes in total) the stream is declared
 * dead through the loud channels and the loop stops. Abort always ends the
 * loop quietly.
 */
export async function runEventLoop(
  events: SyncPluginContext["event"],
  deps: SyncDeps,
  signal: AbortSignal,
  options: EventLoopOptions,
): Promise<void> {
  const now = options.now ?? Date.now
  let attempt = 0
  while (!signal.aborted) {
    let failure: { name: string; code?: string; cleanEnd: boolean }
    const subscribedAt = now()
    try {
      for await (const event of events.subscribe({ signal })) {
        if (signal.aborted) return
        const outcome = await handleSessionEvent(event, deps)
        if (outcome && outcome.action !== "skipped") {
          deps.log(`event:${outcome.action}`, { sessionId: outcome.sessionId, name: outcome.name })
        }
      }
      failure = { name: "clean-stream-end", cleanEnd: true }
    } catch (err: unknown) {
      const code = (err as { code?: unknown } | null)?.code
      failure = {
        name: causeToken(err instanceof Error ? err.name : typeof err),
        code: typeof code === "string" ? causeToken(code) : undefined,
        cleanEnd: false,
      }
    }
    if (signal.aborted) return
    if (now() - subscribedAt >= options.healthyMs) attempt = 0
    attempt += 1
    const exhausted = attempt > options.maxRetries
    const retryInMs = exhausted ? undefined : options.retryMs * attempt
    deps.log("event:stream-fail", {
      error: failure.name,
      code: failure.code,
      attempt,
      cleanEnd: failure.cleanEnd,
      retryInMs,
    })
    if (retryInMs === undefined) {
      deps.log("event:stream-dead", { attempts: attempt })
      reportDegraded(
        deps,
        "event-stream-dead",
        `${PLUGIN_ID}: event stream failed ${attempt} consecutive times (last: ${failure.code ?? failure.name}); ` +
          "registry sync for created, renamed and deleted sessions is no longer running; " +
          "restart the opencode session to resume sync.",
      )
      return
    }
    try {
      await delay(retryInMs, signal)
    } catch {
      return
    }
  }
}

/**
 * runEventLoop that never rejects: an unexpected loop failure (a bug or a
 * throwing seam, not a stream failure, which the loop handles itself) is
 * logged and reported as `event-stream-dead` through the loud channels
 * instead of becoming an unhandled rejection.
 */
export async function superviseEventLoop(
  events: SyncPluginContext["event"],
  deps: SyncDeps,
  signal: AbortSignal,
  options: EventLoopOptions,
): Promise<void> {
  try {
    await runEventLoop(events, deps, signal, options)
  } catch (err: unknown) {
    const cause = errnoOrName(err)
    try {
      deps.log("event:loop-crash", { error: cause })
      reportDegraded(
        deps,
        "event-stream-dead",
        `${PLUGIN_ID}: event loop crashed unexpectedly (${cause}); ` +
          "registry sync for created, renamed and deleted sessions is no longer running; " +
          "restart the opencode session to resume sync.",
      )
    } catch (reportErr: unknown) {
      lastResortStderr("event loop failure report failed", reportErr)
    }
  }
}

// ---------------------------------------------------------------------------
// Plugin entrypoint.
// ---------------------------------------------------------------------------

async function setup(rawCtx: SyncPluginContext): Promise<() => Promise<void>> {
  const ctx = rawCtx
  const env = process.env
  const stateDir = getStateDir(env)
  const channels: HealthChannels = { health: new SyncHealth(), stderr: defaultStderr }
  const logger = createLogger(stateDir, createLogSink(channels))
  const deps: SyncDeps = {
    ...channels,
    daemonId: randomUUID(),
    deviceName: hostname(),
    log: logger,
    heartbeat: heartbeatMs(env),
  }
  const loopOptions: EventLoopOptions = {
    maxRetries: streamMaxRetries(env),
    retryMs: streamRetryMs(env),
    healthyMs: streamHealthyMs(env),
  }
  const autoTitleBudget = autoTitleMaxAttempts(env)
  const sessionGet = ctx.session.get
  const sessionUpdate = ctx.session.update
  if (typeof sessionGet === "function" && typeof sessionUpdate === "function") {
    deps.autoTitle = {
      attempts: new Map<string, number>(),
      maxAttempts: autoTitleBudget,
      claim: async (sessionId, candidate) => {
        const info = (await sessionGet.call(ctx.session, { sessionID: sessionId })) as
          | { title?: unknown }
          | undefined
        const current = typeof info?.title === "string" ? info.title.trim() : ""
        if (current.length > 0) return current
        await sessionUpdate.call(ctx.session, { sessionID: sessionId, title: candidate })
        return candidate
      },
    }
    const lookup: DescribeDeps["lookup"] = async (sessionId) => {
      const info = (await sessionGet.call(ctx.session, { sessionID: sessionId })) as
        | {
            title?: unknown
            projectID?: unknown
            directory?: unknown
            location?: { directory?: unknown }
          }
        | undefined
      const title = typeof info?.title === "string" ? info.title : ""
      const locationDirectory =
        info?.location && typeof info.location === "object"
          ? (info.location as Record<string, unknown>).directory
          : undefined
      const directory =
        typeof locationDirectory === "string" && locationDirectory.length > 0
          ? locationDirectory
          : typeof info?.directory === "string"
            ? info.directory
            : ""
      const projectId = typeof info?.projectID === "string" ? info.projectID : ""
      return { title, directory, projectId }
    }
    deps.describe = { lookup, maxFailures: autoTitleBudget }
  } else {
    deps.log("autotitle:unavailable", {})
  }
  deps.log("plugin:init", { daemonId: deps.daemonId, device: deps.deviceName })

  const disposeTasks: Array<() => Promise<void>> = []
  const onDispose = (task: () => Promise<void>): void => {
    disposeTasks.push(task)
  }

  const controller = new AbortController()
  void superviseEventLoop(ctx.event, deps, controller.signal, loopOptions)
  onDispose(async () => {
    controller.abort()
  })

  // Inbox watcher for entries this plugin owns.
  startInbox(ctx, deps, env, onDispose)

  // Name-based lookup tool.
  await ctx.tool.transform((editor) => {
    editor.add(createFindSessionTool(deps))
  })

  return async () => {
    for (const task of disposeTasks) {
      await task().catch((err: unknown) => {
        deps.log("dispose:fail", { error: err instanceof Error ? err.message : String(err) })
      })
    }
    deps.log("plugin:dispose")
    await logger.idle()
  }
}

export default {
  id: PLUGIN_ID,
  setup,
}
