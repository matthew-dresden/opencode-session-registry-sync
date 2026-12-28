# opencode-session-registry-sync

OpenCode plugin that keeps the shared cross-session session registry in sync
with the live session lifecycle: sessions register themselves as they appear,
renames auto-sync, deletions auto-remove, and peers resolve each other
by name through the `find_session` tool (ambiguous or missing names fail with
candidate lists; the tool never guesses).

Licensed Apache-2.0 (see `LICENSE` and `NOTICE`).

## What it does

1. An opencode session auto-registers in the shared registry
   (`$XDG_STATE_HOME/opencode/agents-registry.json`, else
   `$HOME/.local/state/opencode/agents-registry.json`) as soon as an event for
   it is processed. One case is skipped by design: for a new session whose
   event lacks its directory or project id, that event registers nothing when
   the host lookup fails or when the session's lookup budget is already spent
   (the host is then not asked); see `session-describe-failed` under Failure
   visibility.
2. Registration is identified by the session name (`session.title`), stored in
   the additive `name` field.
3. Renames auto-sync: `session.renamed` / `session.updated` refresh `name`,
   and the previous name is appended to the capped additive `renamedFrom`
   trail (10 entries, most recent last) so peers holding a stale name can
   re-resolve.
4. Session deletion auto-removes the registry entry.
5. Peers reference each other by name through the `find_session` tool: exact
   match is case-insensitive; a stale name still resolves through the
   `renamedFrom` trail; anything else fails with candidate lists.
6. Untitled sessions are auto-titled at registration time
   (`<project-dir-basename>-<session-id-short>`) through the SDK session
   surface, so once the claim succeeds the entry is addressable by name. An existing
   non-empty title is not overwritten by the plugin (the claim reads the
   title with `session.get` and calls `session.update` only when that read
   returned no title). Only a host whose session surface has both
   `session.get` and `session.update` is auto-titled (any other host logs one
   `autotitle:unavailable` line and no attempt is made). On such a host an
   attempt is made on a
   `session.created` or `session.updated`/`session.renamed` event while the
   session has no name (the first attempt usually happens at creation), except
   that no attempt is made when the event or the live lookup supplies a
   non-empty title for the session (it is registered under that title, so there
   is nothing to claim), or when a new session's lookup failed and its
   registration was skipped; a
   failed attempt is retried on later such events within a bounded budget (see
   `SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS`, which also caps failed
   session lookups per session, as a separate counter).
7. Registry file, schema (`{ version: 1, sessions }`), atomic tmp+rename write
   discipline, and stale-entry TTL (24h) are shared with the
   `opencode-cross-session-messaging` plugin; both writers coexist.

## Configuration (environment only; no hard-coded values)

| Variable | Meaning | Default |
|---|---|---|
| `SESSION_REGISTRY_SYNC_STATE_DIR` | Redirects registry, messages, and log to an alternate state dir (used by the tests) | unset: XDG/home layout above |
| `SESSION_REGISTRY_SYNC_HEARTBEAT_MS` | Minimum gap (ms) between `updatedAt` heartbeats for live-but-unchanged sessions. Must be a plain base-10 integer >= 1 (no sign, decimal, or exponent). An invalid value fails plugin startup with a `ConfigError` naming the variable and the rejected value; unset or blank uses the default | `3600000` (1 hour) |
| `SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS` | Per-session cap applied to TWO independent counters, each capped at this value on its own: failed auto-title claims and failed session lookups (`session.get`). Neither counter draws on the other. A claim itself calls `session.get` (then `session.update`), so on an unnamed session that has a registry entry a host whose `session.get` always fails can be asked up to twice this value in total: this value for lookups plus this value for claim reads (a test pins 6 calls for a value of 3). Auto-title (only on a host whose session surface has both `session.get` and `session.update`; any other host logs one `autotitle:unavailable` line and makes no attempt): an attempt is made on a `session.created` or `session.updated`/`session.renamed` event while the session has no name (the first attempt usually happens at creation), except that no attempt is made when the event or the live lookup supplies a non-empty title for the session (it is registered under that title, so there is nothing to claim), or when a new session's lookup failed and its registration was skipped; the claim counter counts failed attempts across both, whether the claim failed reading or setting the title. A failed attempt is logged and retried on a later such event until that counter reaches the cap; then `autotitle:exhausted` is logged and the session is added to the `autotitle-failed` set. Lookups: once a session's failed lookups reach the cap the host is no longer asked for the lookup (the claim path is governed by its own counter) and `describe:exhausted` is logged. Each of the two log lines is written once per streak of its own counter: `autotitle:exhausted` again only after the attempt counter was removed, `describe:exhausted` again only after the lookup count was reset or removed, and the budget spent anew (see **Per-session bookkeeping** under Failure visibility). Both counters are kept only for session ids that match the allowlist; for an id outside it nothing is counted, so the lookup and the claim are attempted on every event that reaches them and every failure is logged. Restarting the opencode session resets both counters. Must be a plain base-10 integer >= 1. An invalid value fails plugin startup with a `ConfigError`; unset or blank uses the default | `3` |
| `SESSION_REGISTRY_SYNC_STREAM_MAX_RETRIES` | Consecutive failed event-stream attempts tolerated before the stream is declared dead (so the plugin subscribes at most this value plus one times in a row). Must be a plain base-10 integer >= 0; `0` makes the first failure fatal. This value times `SESSION_REGISTRY_SYNC_STREAM_RETRY_MS` must not exceed `2147483647` (see that row). An invalid value fails plugin startup with a `ConfigError`; unset or blank uses the default | `5` |
| `SESSION_REGISTRY_SYNC_STREAM_RETRY_MS` | Base backoff (ms) between event-stream resubscribe attempts; failed attempt N waits N times this value. Must be a plain base-10 integer between `0` and `2147483647` (Node's timer maximum, in ms; `0` resubscribes immediately), and its product with `SESSION_REGISTRY_SYNC_STREAM_MAX_RETRIES` (the longest wait) must also be at most `2147483647`. A value outside that range or a product above it is refused, never clamped. An invalid value, an out-of-range value or an overflowing product fails plugin startup with a `ConfigError` naming `SESSION_REGISTRY_SYNC_STREAM_RETRY_MS`; unset or blank uses the default | `1000` |
| `SESSION_REGISTRY_SYNC_STREAM_HEALTHY_MS` | Health window (ms): the consecutive-failure counter resets only when the stream that just failed had stayed alive at least this long since its subscribe. A stream that delivers events but dies sooner keeps accumulating failures and is eventually declared dead instead of hot-looping. Must be a plain base-10 integer >= 1. An invalid value fails plugin startup with a `ConfigError`; unset or blank uses the default | `60000` |
| `SESSION_REGISTRY_SYNC_INBOX_INVALID_LOG_MAX` | Most `inbox:request-invalid` log lines one watcher writes per invalid streak (a streak lasts while at least one invalid request file is tracked). The first overflow logs one `inbox:request-invalid-suppressed` line, the rest are only counted, and the end of the streak logs one `inbox:request-invalid-streak-end` line with the `logged` and `suppressed` counts. The cap is per streak, not cumulative; it bounds growth of the shared log from a broken or hostile writer within a streak; log rotation is deliberately not the plugin's job. Must be a plain base-10 integer >= 1. An invalid value fails plugin startup with a `ConfigError`; unset or blank uses the default | `20` |
| `SESSION_REGISTRY_SYNC_INBOX_MAX_REQUEST_BYTES` | Largest inbox request file (bytes) the watcher reads. A file the `lstat` sees as larger is invalid (`too large`) and is never opened. An opened file is read for at most `min(fstat size, this value) + 1` bytes and is `too large` if the content read exceeds this value; growth after the `fstat` of a file below this value is not detected as `too large` (the bytes read are judged as read). Must be a plain base-10 integer >= 1. An invalid value fails plugin startup with a `ConfigError`; unset or blank uses the default | `1048576` (1 MiB) |

## Install / pin usage

Add the plugin to your `opencode.jsonc` plugins array with an exact git tag
pin (the same consumption shape as the other estate plugin repos):

```jsonc
{
  "plugins": [
    "git+https://github.com/matthew-dresden/opencode-session-registry-sync.git#v1.0.0"
  ]
}
```

Use an exact `vX.Y.Z` tag; mutable refs (branch names, `#main`) are not
supported. The plugin is loaded through `main: src/index.ts`: the tag tree
ships the TypeScript entry point directly and OpenCode's Bun runtime executes
it natively (the same consumption shape as the pinned
`opencode-cross-session-messaging` plugin), so no install-time build step
exists or is needed. Runtime dependencies: zero (node builtins only:
`node:crypto`, `node:fs`, `node:os`, `node:path`).

Note for release engineering: `dist/` is CI-side build output (gitignored;
tsc runs in the check/compile gates as the syntax and type gate) and is not
part of the pin surface. Registry publishes ship `src/` per the `files`
allowlist; `prepublishOnly` gates a registry publish on a clean compile.

## Plugin surface

- V2 plugin shape: `export default { id: "session-registry-sync", setup }`.
- Subscribes to `session.created`, `session.renamed`, `session.updated`,
  `session.deleted` and syncs the registry on each event. A dropped or
  cleanly ended event stream is resubscribed with backoff. Runtime failures
  never throw into the host: they are logged, and the conditions listed under
  "Failure visibility" are additionally reported loudly. An invalid
  configuration value (the heartbeat, stream, inbox or auto-title knobs) is the exception: it
  fails plugin startup with a `ConfigError`, and startup also fails with a
  plain `Error` when no state dir can be resolved (neither `XDG_STATE_HOME`
  nor `HOME` set). A corrupt or unreadable registry is never overwritten.
- Registers the `find_session` tool: resolves another session by name to its
  registry entry (sessionId, directory, summary, device, rename trail).
- Runs a file-inbox watcher for registry entries this plugin owns (keyed on
  its per-instance `daemonId`), so `ask_session` delivery works for
  auto-registered sessions without touching the git plugin's routing.

## Failure visibility

Runtime failures never throw into the host; an invalid configuration value
(see the Configuration table) instead fails plugin startup with a
`ConfigError`; startup also fails with a plain `Error` when no state dir can
be resolved. A failure of any of these is reported, not swallowed (a log line; the
diagnostic log itself is reported on stderr as `log-sink-failed`; repeats
within a failure streak are deduplicated as described below): registry reads during event sync,
`find_session` and the inbox; the event stream; the diagnostic log; listing
the inbox messages dir; writing inbox responses (invalid request files are
logged, see below); the host session lookup used to complete a registration;
and auto-titling. When one of them impairs sync or its diagnostics, the
plugin reports it through two operator-visible channels:

1. One stderr line per transition (not per event):
   `session-registry-sync: DEGRADED <code>: <detail>`. A condition that
   clears and later recurs is reported again.
2. A banner prepended to every `find_session` result (found, ambiguous,
   missing and failed), one line per active condition followed by a blank
   line, so agents see it. There is no banner when healthy:
   `WARNING: session-registry-sync degraded (<code>, since <ISO time>): <detail>`

(The plugin also keeps the active conditions in an in-process `SyncHealth`
snapshot; that is internal, used to build the banner and by the tests, and is
not a host-readable API.) If a loud channel itself fails (a throwing stderr
writer or log sink handler), a last-resort line
`session-registry-sync: ERROR <what> (cause <token>); ...` is written
directly to process stderr and logging continues.

| Code | Meaning | Clears when | Operator action |
|---|---|---|---|
| `event-stream-dead` | The event subscription failed (error or clean end) more than `SESSION_REGISTRY_SYNC_STREAM_MAX_RETRIES` times in a row without a stream staying alive for `SESSION_REGISTRY_SYNC_STREAM_HEALTHY_MS`, or the event loop crashed unexpectedly; created/renamed/deleted sessions are no longer synced | Never; only a restart of the opencode session | Restart the opencode session; check the opencode server |
| `registry-unreadable` | The registry file is corrupt (invalid JSON, wrong root, unknown schema version, `sessions` not an object) or cannot be read (for example a permission error or the path is a directory). The plugin never overwrites it | The next successful event sync, `find_session` lookup, or inbox registry read | Inspect or repair the file, or remove it to start from an empty registry |
| `log-sink-failed` | The diagnostic log (`session-registry-sync.log` in the state dir) cannot be written, so diagnostics are being lost | The next successful log append | Check permissions and free disk space of the state dir |
| `inbox-unreadable` | The inbox messages dir (`messages` in the state dir) cannot be listed for a reason other than not existing yet (for example the path is a file, or a permission error), so `ask_session` requests are not delivered. A missing dir (ENOENT) is the normal not-yet-created state: no log, no condition. Logged once per failure streak as `inbox:readdir-fail` | The next successful listing of the messages dir (a missing dir counts) | Check that the path is a directory and its permissions |
| `inbox-response-write-failed` | The answer to an `ask_session` request could not be written (`<requestId>.res.json` in the messages dir). `inbox:response-write-fail` is logged once per failed answer (request id); the DEGRADED stderr line and the condition are once per transition. The answer is kept in memory and retried on each poll tick (about once a second) until it is written or 5 minutes (the request timeout; this plugin's retry deadline for a pending response) have passed since the first failed write; the target session is not asked a second time while the answer is pending. At the deadline the answer is dropped: `inbox:response-dropped` is logged and one `session-registry-sync: ERROR inbox response for request <id> dropped ...` stderr line is written. After a drop the request id is remembered and the request is NOT asked again while its `.req.json` remains in the messages dir; that memory is cleared when the file is removed (a re-created request with the same id is a new request) | The next successful response write, unless another response write is still pending (it clears only when no failed write remains). Dropping an answer does not clear it | Check permissions and free disk space of the messages dir and remove anything blocking the response file path |
| `session-describe-failed` | A registration was skipped for a NEW session (no registry entry yet) whose event lacks its directory or project id, because the host session lookup (`session.get`) failed or because the session's failed lookups already reached the budget and the host is no longer asked; registering it from that event would create an entry without them. The event is skipped (`sync:fail` with `error: SessionDescribeError`, logged once per session while it stays in the set and again if it left the set and later fails anew) and that event registers no entry. This skip applies to a `session.updated` / `session.renamed` event, or a `session.created` event WITHOUT a title, for a session that has no registry entry and whose event lacks directory or project id; for those a title alone does not change it (a title-only update or rename is skipped like any other). A `session.created` event that carries a title is not enriched and registers the session as received, possibly without directory and project id, which also leaves the set. Per-session: the condition tracks the set of such sessions. The host is asked again on later events that need the lookup only until the session's failed lookups reach `SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS`; then it is no longer asked (`describe:exhausted`, once per streak) and the skip above continues without a host call for as long as the session has no entry. An event that carries its own directory and project id, or a `session.created` event that carries a title, still registers it as received. The session keeps its set membership until it leaves the set (see the next column), or the opencode session restarts (which resets the budget). Ids outside the allowlist are not tracked: no set, no count, the host is asked on every event that needs the lookup and every skipped registration is logged | When the set is empty. A session leaves the set when an event for it is processed without error: a later event that carries its directory and project id registers it; an event where the lookup works registers it (with whatever the lookup returned); or an entry for it already exists (registered by another writer, even unnamed), so the event no longer needs the lookup to avoid an entry without those fields (nothing needs to be written). A `session.created` event that carries a title registers the session as received (not enriched, possibly without directory and project id) and so also removes it from the set. On a `session.updated` / `session.renamed` event a title alone does not clear it: it clears the set only together with one of the conditions above (the event also carries directory and project id, the lookup works, or the entry already exists). The set is also left when the session is found named (an event arrives for a session whose registry entry already has a name) or deleted. Another session's success does not clear it | Check the opencode server; the `sync:fail` and `describe:exhausted` log lines carry the session ids |
| `autotitle-failed` | One or more sessions could not be auto-titled within `SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS` attempts. They stay registered without a name and are unaddressable by `find_session` until they get a title another way. Per-session: the condition tracks the set of exhausted sessions | When the set is empty: a session leaves it when an event leaves it with a title and is processed without error (a manual rename removes it, as does a title from the live lookup), when it is found named (an event arrives for a session whose registry entry already has a name), or when it is deleted. An exhausted session is not auto-titled again until its counter is removed (by one of those events, or by restarting the opencode session), and another session's successful auto-title does not clear the condition | Rename the sessions named in the `autotitle:exhausted` log lines, or restart the opencode session |

The detail of the two per-session conditions is generic and names no session
id; the ids are in the `autotitle:exhausted`, `describe:exhausted` and
`sync:fail` log lines. The session id sanitizing is scoped to these
places: the typed errors (`SessionDescribeError`, `AutoTitleError`: message and
fields) and the `sessionId` field of the `autotitle:ok`, `autotitle:fail`,
`autotitle:exhausted`, `describe:exhausted`, `describe:lookup-failed` and
`sync:fail` log lines. That value is an allowlisted token (`[A-Za-z0-9_.-]`,
at most 64 characters) or the fixed placeholder `invalid-session-id`;
`autotitle:exhausted` and `describe:exhausted` are logged only for allowlisted
ids (an id outside the allowlist is never tracked), so they never carry the
placeholder. The `title` field of `autotitle:ok` is the first 200 characters of
the title, then escaped (each control character becomes a six-character
`\uXXXX` sequence), so the logged value can be longer than 200 characters.
Other log lines are outside this scope: the `event:<action>`
lines carry the session id as received, and the inbox lines follow their own
rules: request ids and file names are escaped, and in `inbox:processing` the
target session id is cut to its first 200 characters and then escaped (so it can
be longer than 200 characters).

A lookup failure that does not skip a registration (the session already has a
registry entry, or its event carries directory and project id) is logged as
`describe:lookup-failed` (no condition) when it is the first failure of a
streak; a streak whose first failure skipped a registration logged `sync:fail`
instead. The streak ends when the session's lookup count is reset (see
**Per-session bookkeeping** below). For a session id outside the allowlist
there is no count and no streak: every lookup failure is logged and the host
is asked on every event that needs the lookup. The event proceeds with the fields it has, so a
title-bearing update to an existing entry is not dropped because the lookup
failed.

**Per-session bookkeeping** is in process memory (so restarting the opencode
session resets it): the auto-title attempt counter, the lookup-failure count
and the two condition sets. The attempt counter is removed when the session is
deleted, when it is found already named (an event arrives for a session whose
registry entry already has a name), and whenever an event leaves the session
with a title and is processed without error (a successful auto-title, a manual
rename, or a title from the live lookup). A session that has none of these
events keeps its counter between events, which is what keeps the budget of an
exhausted session spent. The lookup-failure count is reset when a
lookup succeeds and removed on the same three events as the attempt counter.
Each exhaustion line follows its own counter: `autotitle:exhausted` is logged
again only after the attempt counter was removed (the three events above) and
its budget is spent anew; `describe:exhausted` is logged again only after the
lookup count was reset (a successful lookup) or removed and its budget is spent
anew. A successful lookup does not reset the attempt counter, so it does not
make `autotitle:exhausted` log again. Bookkeeping is kept only for session ids
that match the allowlist: for any other id no counters or sets are kept, so its
auto-title claim is attempted on every event that reaches the claim (a failure
is logged, never counted, always as attempt 1, and raises no condition), its
lookup is asked on every event that needs it (every failure is logged, none is
counted, so `describe:exhausted` is never logged for it), and a skipped
registration is logged every time without a condition.

Details name the component, the failing path, the cause class or errno code
and a remediation sentence (except the two generic per-session details above,
which name no path or cause). They never include file content or raw parser
messages. Cause tokens (errno codes, error names) are checked against the
allowlist `[A-Za-z0-9_.-]{1,64}` and replaced by `unknown` otherwise, and
control characters in paths are escaped (`\uXXXX`), so no error value can
forge or split a stderr line or banner.

Invalid inbox request files are deliberately log-only. A request file is
invalid when it cannot be parsed (for example a torn write), is not a JSON
object, lacks a non-empty string `toSessionId` or `question`, is not a regular
file, or is larger than `SESSION_REGISTRY_SYNC_INBOX_MAX_REQUEST_BYTES`.

Each poll first skips, without touching the file, every `*.req.json` entry
whose request id is being asked, is waiting for a response-write retry, was
abandoned after a dropped answer, or already has `<id>.res.json` in the
listing: such an entry is never `lstat`ed, opened or judged. (An invalid file
that gains a response next to it is therefore never judged again, but it stays
tracked until it leaves the directory and so keeps the invalid streak open.)
Every other entry is `lstat`ed. An entry the `lstat` identifies as not a
regular file (for example a FIFO, directory or symlink) or as over the size
cap is invalid and is never opened. Any other entry is opened non-blocking
without following symlinks (`O_NONBLOCK|O_NOFOLLOW`): a FIFO swapped in after
the `lstat` cannot block the open, and a symlink raced in fails the open (ELOOP,
or EMLINK on some platforms) and is logged as `unreadable`. The open handle is re-checked with `fstat` (an entry
that is not a regular file is rejected) and read for at most
`min(fstat size, cap) + 1` bytes: content read that exceeds the cap is
`too large`. The `fstat` size only bounds the read: growth after the `fstat` of
a file below the cap is not detected as `too large`; the bytes read (at most
the `fstat` size plus one) are judged as read, so a prefix that cuts the object
short is judged `invalid JSON`.

A file invalid for any of these reasons is logged once per file
signature (the `lstat` size plus mtime) as `inbox:request-invalid` with the
file name, a cause class (`invalid JSON`, `root is not an object`,
`missing toSessionId`, `missing question`, `not a regular file`, `too large`)
and a remediation; never with file content or the parser message. It raises
no stderr line and no degraded condition, and no response file is written:
the messages dir is shared by every session on the host, every watcher sees
the same file, and the process that wrote it owns the fix. These files are
skipped unread while their signature is unchanged; a rewrite that changes size
or mtime is judged again (including one that lands while the file is being
read), and the bookkeeping entry is dropped when the file leaves the directory.

A request file is `unreadable` when `lstat`, open, `fstat`, read or close of it
fails with an error other than ENOENT (ENOENT means the file vanished and its
entry is simply dropped). An unreadable file is different: no signature is
stored, so it is retried every tick, and it is logged as `inbox:request-invalid`
(`causeClass` `unreadable`, with the `code`) once per consecutive errno code per
file: a change of errno code, or a different judgement of the file, is logged
again, so a file that flaps EACCES, EMFILE, EACCES is logged three times. Every
logged line counts toward the per-streak log cap below, and the file keeps the
invalid streak open until it leaves the directory or is judged valid.

The invalid-request log is bounded per watcher and per invalid streak (see
`SESSION_REGISTRY_SYNC_INBOX_INVALID_LOG_MAX`): beyond the cap the first
overflow logs one `inbox:request-invalid-suppressed` line (with the cap),
later ones are only counted, and when the streak ends (no invalid file is
tracked any more) one `inbox:request-invalid-streak-end` line reports
`{ logged, suppressed }`. Log rotation is deliberately not the plugin's job
(12-factor); the cap bounds growth within a streak (it is not cumulative across
streaks). Inbox polls do not overlap: a poll that
fires while the previous one is still running is skipped.

Not yet covered by the loud channels (best-effort; a later change addresses
them): registry write failures during event sync are logged only.

## Pipeline

Standard estate plugin pipeline (CI on PRs, validation on main; releases
ride the shared release kit's reusable workflow, tags `v*` create GitHub
Releases). Every CI job invokes the npm target a
developer runs (1:1 wiring; `npm run ci` = check + test + hygiene).

CI jobs (`.github/workflows/ci.yml`, on pull_request):

| Job | npm target |
|---|---|
| pr-title | `npm run check:pr-title -- --title "$PR_TITLE"` (conventional commits) |
| typecheck | `npm run check:type` (tsc --noEmit) |
| build | `npm run compile` + `npm run check:syntax` |
| test | `npm test` (node:test via tsx) |
| license-check | `npm run check:license` |
| tarball-check | `npm run check:tarball` (after `npm run compile`; member allowlist: only the five allowed files may ship, plus a secret-content scan) |
| hygiene | `npm run hygiene` (secret + lint-class scan over the tree) |
| version-immutability | `npm run check:version` (release-bot PRs exempt) |

The `actionlint` job (`.github/workflows/actionlint.yml`) lints every workflow
on every pull request; it has no npm target. See "Repository controls".

Release flow:

1. `.github/workflows/release.yml` is a SHA-pinned reusable-workflow caller of
   the shared release kit (`matthew-dresden/opencode-release-kit`, AzDO
   #2962; the verdict-gate caller's pattern). Every push of conventional
   commits to `main` opens or refreshes the `chore(release): vX.Y.Z` pull
   request: the highest bump across the commits since the last `v*` tag, with
   the bumped `package.json` and the generated changelog block riding the
   release branch.
2. Merging the release PR (itself a push of a `chore(release):` commit) tags
   `vX.Y.Z` and creates the GitHub Release with notes generated from the
   merged pull requests. Tags are immutable release coordinates, created only
   by the release automation, never by hand; the kit's executor refuses to
   move an existing tag.
3. A canary-gated `publish` job can later publish to GitHub Packages, but only
   on explicit `workflow_dispatch` with `REGISTRY_READY == 'true'`.
4. The post-Dependabot-merge trigger (AzDO #3249): when Dependabot's
   auto-merge lands a pull request,
   `.github/workflows/dependabot-auto-merge.yml` emits a `release-merge`
   `repository_dispatch`, and `.github/workflows/release-dispatch-listener.yml`
   wakes - its gate job (the `release-custody` custody reference) validates
   the payload, and the call job invokes the kit's release workflow at the
   pinned sha, refreshing the same release PR as step 1. The emission is
   gated to merged Dependabot pull requests merged by automation only, and
   the dispatch path can refresh a release PR but can never mint a tag.
   Pinned by `tests/release-dispatch.test.ts`.

Caller contract (pinned by `tests/release-caller.test.ts`): the caller pins
the kit's main commit SHA and restates the same SHA as the required `kit-ref`
input (a Dependabot pin bump that skips the input fails loud); the existing
`GH_APP_ID` / `GH_APP_PRIVATE_KEY` repo secrets pass as the named
`app-id` / `app-private-key` workflow-call secrets, never `secrets: inherit`;
the release-bot identity comes from the `RELEASE_BOT_LOGIN` repo variable.

Security gates:

- Local: `.githooks/` (installed via `npm run prepare` ->
  `scripts/security/install-hooks.sh`, which sets `core.hooksPath`).
  `pre-commit` runs gitleaks on staged changes; `pre-push` runs a gitleaks
  scan scoped to the pushed commit range
  (`scripts/security/scan-push-range.sh`, AzDO 2982; the full-history
  gitleaks scan remains as the CI backstop in
  `.github/workflows/security.yml`) plus `scan_diff.py` (rejects
  secret-shaped content and lint classes: em-dash, CJK/fullwidth/mojibake
  codepoints).
- CI: `.github/workflows/security.yml` runs gitleaks (pinned 8.30.1,
  checksum-verified) over full history on pushes to `main` and PRs, with
  `.gitleaks.toml` as the gate config. House rule: no secret-shaped material
  (real, test, or synthetic) in the tree or history, ever; real credentials
  come from AWS SSM at runtime.

## Repository layout

| Path | Purpose |
|---|---|
| `src/index.ts` | The plugin (single-source: all plugin logic lives in this one file) |
| `tests/registry-sync.test.ts` | Registration and rename-trail behavior tests |
| `tests/loud-failure.test.ts` | Loud-failure tests: corrupt/unreadable registry, event-stream death and recovery, log-sink failure, stream and inbox knobs |
| `tests/inbox-failures.test.ts` | Inbox failure tests: messages dir listing failures, invalid request files, answer write failure/retry/expiry |
| `tests/title-enrichment-failures.test.ts` | Auto-title retry budget, session-lookup budget, `autotitle-failed` and `session-describe-failed` conditions (per-session sets, counter and set lifecycle, restart reset), the budget knob, the pinned operator wording |
| `tests/support.ts` | Shared test helpers (log/stderr harness, bounded readiness wait, temp state dir hooks), used by the loud-failure, inbox-failures and title-enrichment-failures tests |
| `tests/name-lookup.test.ts` | `lookupByName` behavior tests (exact, case-insensitive, ambiguous, missing) |
| `tests/check-tarball.test.ts` | Tarball policy tests (allowlist, missing required file, secret content) |
| `tests/check-tarball-cli.test.ts` | End-to-end tarball gate tests (real `npm pack` via the CLI, plain and symlinked path) |
| `dist/` | tsc build output (gitignored; rebuilt by `npm run compile`) |
| `scripts/check-license.mjs` | License + NOTICE compliance gate |
| `scripts/check-tarball.mjs` | Tarball gate CLI: packs, lists, and reports via the policy module (runs unconditionally, so it cannot fail open) |
| `scripts/tarball-policy.mjs` | Tarball policy: member allowlist (`ALLOWED_MEMBERS`; any other member fails) and secret-leak patterns |
| `scripts/security/install-hooks.sh` | Installs `.githooks/` via `core.hooksPath` (prepare wiring) |
| `ci/` | The checks the pull-request gate runs locally (PR-title validation, release-commit detection, version-immutability scanning) |
| `tests/release-caller.test.ts` | The release caller's shape tests: kit pin, kit-ref equality, named-secrets surface, triggers + `permissions: {}`, canary-gated publish path, superseded-machinery removal; plus the workflow YAML-safety guard ported from the retired release-branch suite (every workflow's inline plain `run:` scalars; the silently-misparsed scalar class actionlint does not cover) |
| `tests/mutation-caller.test.ts` | The mutation-report caller's shape tests (AzDO #2963): kit pin at a 40-hex sha, pull_request-only trigger, exact `contents: read` grant, no secrets, and the repo-local Stryker wiring (break null, report paths, command/script equality, devDependency) |
| `.github/workflows/ci.yml` | PR checks (see table above) |
| `.github/workflows/main-validation.yml` | Push-to-main validation (skip-check + validate) |
| `.github/workflows/release.yml` | The kit caller: the release-PR arm and the tag/release arm (SHA-pinned, AzDO #2962) + the canary-gated publish job |
| `.github/workflows/mutation-report.yml` | The kit caller: the advisory StrykerJS mutation report on every PR (SHA-pinned, AzDO #2963) |
| `.github/workflows/security.yml` | gitleaks 8.30.1 full-history scan (checksum-verified) |
| `.github/workflows/actionlint.yml` | actionlint 1.7.12 over all workflows on every PR (digest-verified download) |
| `.github/CODEOWNERS` | Owner routing for the guarded paths (see Repository controls) |
| `.github/PULL_REQUEST_TEMPLATE.md` | PR template with the verdict gate |
| `tests/repo-controls.test.ts` | CODEOWNERS, PR template, README controls section, and actionlint workflow shape tests |
| `.githooks/` | pre-commit, pre-push, scan_diff.py (local security kit) |
| `.gitleaks.toml` | gitleaks gate config (extends defaults, flags PEM blocks) |

## Repository controls

- **CODEOWNERS** (`.github/CODEOWNERS`): `@matthew-dresden` owns every path (`*`) and has explicit rules for these guarded paths: `.github/`, `.gitleaks.toml`, `.githooks/`, `scripts/security/`, `scripts/`, `ci/`, `package.json`, `package-lock.json`, and `tsconfig.json`. CODEOWNERS routes review requests to the owner (GitHub does not request a review from a pull request's own author). It blocks a merge only when "Require review from Code Owners" is enabled in branch protection, a setting configured outside this repository's files. A test (`tests/repo-controls.test.ts`) fails if an explicit rule names a path that no longer exists.
- **Pull request template** (`.github/PULL_REQUEST_TEMPLATE.md`): the verdict gate, a process policy. A PR stays draft until the code, test, doc, security, and changes-manifest judge verdicts all cover the current head. Any new commit voids prior verdicts. A merge needs a registered verdict-marker approval from an authorized actor plus green required checks, never green CI alone. The marker registry is declared by the repository owner outside this repository.
- **Automerge gate** (`.github/workflows/automerge.yml` with `scripts/automerge-gate.mjs`): the arming-point check for that verdict-gate policy. The Automerge workflow enables a pull request's auto-merge only after the gate finds the declared writer's latest marker comment carrying the marker string (`VERDICT-PANEL: APPROVED`) and the pull request's current head sha; a stale-head or absent verdict is one typed refusal line and disarms an armed auto-merge, and an undeclared writer fails closed. The declared writer is the `RELEASE_JUDGE_BOT_LOGIN` repository variable, declared by the repository owner outside this repository's files. Check-greenness at merge time stays with branch protection's required checks.
- **Status checks the workflows report**: from `.github/workflows/ci.yml`: `pr-title`, `typecheck`, `build`, `test`, `license-check`, `tarball-check`, `hygiene`, and `version-immutability`; from `.github/workflows/security.yml`: `gitleaks`; from `.github/workflows/actionlint.yml`: `actionlint`. `actionlint` runs on every pull request (the trigger has no path filter, so it always reports), and `verdict-gate` runs on every pull request from `.github/workflows/verdict-gate.yml` - the release kit's dual-gate merge check, fail-closed until the owner declares the verdict writer and the judge panel posts a verdict attesting the current head. Also on every pull request, advisory (never required): `mutation-report` from `.github/workflows/mutation-report.yml`, the kit caller's StrykerJS score (AzDO #2963 phase 1). Which checks are required, and whether a verdict approval is technically enforced, is configured in the repository's branch protection settings, not by this repository's files. The gate's `required-checks` input is kept aligned with the contexts main's branch protection requires as observed on 2026-12-21, except the three the gate cannot attest by construction - `verdict-gate` (its own run is in flight), `version-immutability` (skipped by design on release-bot PRs) and `CodeQL` (which concluded `neutral` on 19 of the 48 release pull requests that carry a CodeQL check run across the seven fleet repositories; the gate action refuses every conclusion but success while branch protection counts `neutral` as passing) - and it includes the CodeQL default-setup `Analyze (...)` contexts, which no workflow file emits; a protection change needs a matching change to the input.

## Development

```bash
npm install            # installs devDependencies, installs git hooks
npm run compile        # tsc -> dist/
npm test               # behavioral tests (node:test via tsx)
npm run check          # typecheck + compile + syntax + license + tarball gates
npm run hygiene        # secret + lint-class scan over the committed tree
npm run ci             # the full CI gate set: check + test + hygiene
npm run mutation       # the StrykerJS mutation report (advisory; AzDO #2963 phase 1)
```

### Mutation testing (advisory report, AzDO #2963 phase 1)

Every pull request runs the kit's mutation report (`.github/workflows/mutation-report.yml`,
calling the shared kit's reusable workflow, SHA-pinned): StrykerJS mutates
`src/**/*.ts` and runs the `test:mutation` suite (the fast logic suites -
`config`, `name-lookup`, `registry-sync`, `loud-failure`) once per mutant, then
publishes the mutation score and the surviving-mutant table to the job
summary, and the full JSON/HTML report pair as the `mutation-report` artifact.
The run is
advisory: `stryker.config.json` sets `thresholds.break` to `null`, the check is
not in the verdict gate's required list, and a low score never fails a pull
request. It exists to enumerate the surviving mutants automatically instead of
every judge panel hand-probing for them; a minimum-score gate is the AzDO item's
phase 2 and lands only once scores stabilize. Run it locally with `npm run mutation`.
Measured baseline on the introduced surface (macOS arm64, node 22, concurrency 3):
score 51.62% over 1606 mutants in 46.5 minutes - read it as a floor for the code
the excluded heavy suites exercise (`title-enrichment-failures`, `inbox-failures`
kill many of those survivors in reality; the per-mutant command price keeps them
out for now, and widening the command is the declared follow-up). CI publishes
the authoritative per-PR score.

Tests are isolated through the `SESSION_REGISTRY_SYNC_STATE_DIR` override:
each test points the plugin core at a fresh temp state dir, so the suite makes
no network calls and never touches real state.
