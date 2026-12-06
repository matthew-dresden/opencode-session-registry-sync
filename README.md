# opencode-session-registry-sync

OpenCode plugin that keeps the shared cross-session session registry in sync
with the live session lifecycle: every session registers itself the moment it
exists, renames auto-sync, deletions auto-remove, and peers resolve each other
by name through the `find_session` tool (ambiguous or missing names fail with
candidate lists; the tool never guesses).

Licensed Apache-2.0 (see `LICENSE` and `NOTICE`).

## What it does

1. Every opencode session auto-registers in the shared registry
   (`$XDG_STATE_HOME/opencode/agents-registry.json`, else
   `$HOME/.local/state/opencode/agents-registry.json`) as soon as it exists.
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
   surface, so the entry is addressable by name from birth. An existing
   non-empty title is never overwritten. Attempts are made on
   `session.created` and on `session.updated`/`session.renamed` events while
   the session has no name (the first attempt usually happens at creation); a
   failed attempt is retried on later such events within a bounded budget (see
   `SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS`, which also bounds failed
   session lookups per session).
7. Registry file, schema (`{ version: 1, sessions }`), atomic tmp+rename write
   discipline, and stale-entry TTL (24h) are shared with the
   `opencode-cross-session-messaging` plugin; both writers coexist.

## Configuration (environment only; no hard-coded values)

| Variable | Meaning | Default |
|---|---|---|
| `SESSION_REGISTRY_SYNC_STATE_DIR` | Redirects registry, messages, and log to an alternate state dir (used by the tests) | unset: XDG/home layout above |
| `SESSION_REGISTRY_SYNC_HEARTBEAT_MS` | Minimum gap (ms) between `updatedAt` heartbeats for live-but-unchanged sessions. Must be a plain base-10 integer >= 1 (no sign, decimal, or exponent). An invalid value fails plugin startup with a `ConfigError` naming the variable and the rejected value; unset or blank uses the default | `3600000` (1 hour) |
| `SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS` | Per-session budget of failed host calls, bounding BOTH auto-title attempts and session-lookup (`session.get`) failures. Auto-title: an attempt is made on `session.created` and on `session.updated`/`session.renamed` events while the session has no name (the first attempt usually happens at creation); the budget counts failed attempts across both. A failed attempt is logged and retried on a later such event until the budget is spent; then `autotitle:exhausted` is logged once and the session is added to the `autotitle-failed` set. Lookups: once a session's failed lookups reach the budget the host is no longer asked for it and `describe:exhausted` is logged once. "Once" means once per streak: it is logged again only after the session's counter was reset and the budget is spent anew (see **Per-session bookkeeping** under Failure visibility). Restarting the opencode session resets every counter. Must be a plain base-10 integer >= 1. An invalid value fails plugin startup with a `ConfigError`; unset or blank uses the default | `3` |
| `SESSION_REGISTRY_SYNC_STREAM_MAX_RETRIES` | Consecutive failed event-stream attempts tolerated before the stream is declared dead (so the plugin subscribes at most this value plus one times in a row). Must be a plain base-10 integer >= 0; `0` makes the first failure fatal. An invalid value fails plugin startup with a `ConfigError`; unset or blank uses the default | `5` |
| `SESSION_REGISTRY_SYNC_STREAM_RETRY_MS` | Base backoff (ms) between event-stream resubscribe attempts; failed attempt N waits N times this value. Must be a plain base-10 integer >= 0 (`0` resubscribes immediately). An invalid value fails plugin startup with a `ConfigError`; unset or blank uses the default | `1000` |
| `SESSION_REGISTRY_SYNC_STREAM_HEALTHY_MS` | Health window (ms): the consecutive-failure counter resets only when the stream that just failed had stayed alive at least this long since its subscribe. A stream that delivers events but dies sooner keeps accumulating failures and is eventually declared dead instead of hot-looping. Must be a plain base-10 integer >= 1. An invalid value fails plugin startup with a `ConfigError`; unset or blank uses the default | `60000` |

## Install / pin usage

Add the plugin to your `opencode.jsonc` plugins array with an exact git tag
pin (the same consumption shape as the other estate plugin repos):

```jsonc
{
  "plugins": [
    "git+https://github.com/matthew-dresden/opencode-session-registry-sync-mac-dev.git#v1.0.0"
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
  configuration value (the heartbeat, stream or auto-title knobs) is the exception: it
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
be resolved. These never fail silently: registry reads during event sync,
`find_session` and the inbox; the event stream; the diagnostic log; the host
session lookup used to complete a registration; and auto-titling. When one of
them impairs sync or its diagnostics, the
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
| `registry-unreadable` | The registry file is corrupt (invalid JSON, wrong root, unknown schema version, `sessions` not an object) or cannot be read (for example a permission error or the path is a directory). The plugin never overwrites it | The next successful event sync, `find_session` lookup, or inbox registry read (the inbox reads the registry only while a request file is pending) | Inspect or repair the file, or remove it to start from an empty registry |
| `log-sink-failed` | The diagnostic log (`session-registry-sync.log` in the state dir) cannot be written, so diagnostics are being lost | The next successful log append | Check permissions and free disk space of the state dir |
| `session-describe-failed` | The host session lookup (`session.get`) failed for a NEW session (no registry entry yet) whose event lacks its directory or project id, so registering it would create a hollow entry. The event is skipped (`sync:fail` with `error: SessionDescribeError`, logged once per session while it stays in the set and again if it left the set and later fails anew) and no entry is registered, so peers never see a hollow entry. Per-session: the condition tracks the set of such sessions. The host is asked again on later events only until the session's failed lookups reach `SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS`; then it is no longer asked (`describe:exhausted`, once per streak), and the session stays unregistered and keeps its membership until an event that carries its own directory and project id registers it, it is found named, it is deleted, or the opencode session restarts (which resets the budget) | When the set is empty: a session leaves it when an event for it is processed without error (the entry is registered or already exists, even if nothing needed writing: a later event that carries its directory and project id, or one where the lookup works, or one that carries a title), when it is found named (an event arrives for a session whose registry entry already has a name), or when it is deleted. Another session's success does not clear it | Check the opencode server; the `sync:fail` and `describe:exhausted` log lines carry the session ids |
| `autotitle-failed` | One or more sessions could not be auto-titled within `SESSION_REGISTRY_SYNC_AUTOTITLE_MAX_ATTEMPTS` attempts. They stay registered without a name and are unaddressable by `find_session` until they get a title another way. Per-session: the condition tracks the set of exhausted sessions | When the set is empty: a session leaves it when an event leaves it with a title and is processed without error (a manual rename removes it, as does a title from the live lookup), when it is found named (an event arrives for a session whose registry entry already has a name), or when it is deleted. An exhausted session is not auto-titled again until its counter is removed (by one of those events, or by restarting the opencode session), and another session's successful auto-title does not clear the condition | Rename the sessions named in the `autotitle:exhausted` log lines, or restart the opencode session |

The detail of the two per-session conditions is generic and names no session
id; the ids are in the `autotitle:exhausted`, `describe:exhausted` and
`sync:fail` log lines. The session id sanitizing is scoped to exactly these
places: the typed errors (`SessionDescribeError`, `AutoTitleError`: message and
fields) and the `sessionId` field of the `autotitle:ok`, `autotitle:fail`,
`autotitle:exhausted`, `describe:exhausted`, `describe:lookup-failed` and
`sync:fail` log lines. That value is an allowlisted token (`[A-Za-z0-9_.-]`,
at most 64 characters) or the fixed placeholder `invalid-session-id`;
`autotitle:exhausted` and `describe:exhausted` are logged only for allowlisted
ids (an id outside the allowlist is never tracked), so they never carry the
placeholder. The `title` field of `autotitle:ok` is escaped and capped at 200
characters. Other log lines (the `event:<action>` lines and the inbox lines)
carry host values as received and are outside this guarantee.

A lookup failure that does not skip a registration (the session already has a
registry entry, or its event carries directory and project id) is logged as
`describe:lookup-failed` (no condition) when it is the first failure of a
streak; a streak whose first failure skipped a registration logged `sync:fail`
instead. The streak ends when the session's lookup count is reset (see
**Per-session bookkeeping** below). The event proceeds with the fields it has, so
a title-bearing update to an existing entry is never lost.

**Per-session bookkeeping** is in process memory (so restarting the opencode
session resets it): the auto-title attempt counter, the lookup-failure count
and the two condition sets. The attempt counter is removed when the session is
deleted, when it is found already named (an event arrives for a session whose
registry entry already has a name), and whenever an event leaves the session
with a title and is processed without error (a successful auto-title, a manual
rename, or a title from the live lookup); only an exhausted session that never
gets a title keeps its counter, so the budget is not spent again, and any other
counter lives until the process exits. The lookup-failure count is reset when a
lookup succeeds and removed on the same three events as the attempt counter.
`autotitle:exhausted` and `describe:exhausted` are therefore logged once per
streak: again only after the counter was reset or removed and the budget is
spent anew. Bookkeeping is kept only for session ids that match the allowlist:
for any other id no counters or sets are kept, so its auto-title claim is
attempted once per event (a failure is logged, never counted, and raises no
condition) and a skipped registration is logged every time without a condition.

Details name the component, the failing path, the cause class or errno code
and a remediation sentence. They never include file content or raw parser
messages. Cause tokens (errno codes, error names) are checked against the
allowlist `[A-Za-z0-9_.-]{1,64}` and replaced by `unknown` otherwise, and
control characters in paths are escaped (`\uXXXX`), so no error value can
forge or split a stderr line or banner.

Not yet covered by the loud channels (best-effort; a later change addresses
them): registry write failures during event sync are logged only, and
failures to list the inbox directory, read a request file or write a response
file are not surfaced.

## Pipeline

Standard estate plugin pipeline (CI on PRs, validation plus release PR on
main, tags `v*` create GitHub Releases). Every CI job invokes the npm target a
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

Release flow:

1. Push to `main` triggers `.github/workflows/main-validation.yml`: the
   `validate` job reruns the full gate set; `release-pr` calculates the next
   version from conventional commits since the last `v*` tag, bumps
   `package.json`, appends `CHANGELOG.md`, and opens a `chore(release): vX.Y.Z`
   PR.
2. Merging the release PR triggers `.github/workflows/tag-release.yml`, which
   tags `vX.Y.Z` on the release commit and creates the GitHub Release from the
   changelog section.
3. A canary-gated `publish` job can later publish to GitHub Packages, but only
   on explicit `workflow_dispatch` with `REGISTRY_READY == 'true'`.

Security gates:

- Local: `.githooks/` (installed via `npm run prepare` ->
  `scripts/security/install-hooks.sh`, which sets `core.hooksPath`).
  `pre-commit` runs gitleaks on staged changes; `pre-push` runs a full-history
  gitleaks scan plus `scan_diff.py` (rejects secret-shaped content and lint
  classes: em-dash, CJK/fullwidth/mojibake codepoints).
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
| `tests/loud-failure.test.ts` | Loud-failure tests: corrupt/unreadable registry, event-stream death and recovery, log-sink failure, stream knobs |
| `tests/title-enrichment-failures.test.ts` | Auto-title retry budget, session-lookup budget, `autotitle-failed` and `session-describe-failed` conditions (per-session sets, counter and set lifecycle, restart reset), the budget knob, the pinned operator wording |
| `tests/name-lookup.test.ts` | `lookupByName` behavior tests (exact, case-insensitive, ambiguous, missing) |
| `tests/check-tarball.test.ts` | Tarball policy tests (allowlist, missing required file, secret content) |
| `tests/check-tarball-cli.test.ts` | End-to-end tarball gate tests (real `npm pack` via the CLI, plain and symlinked path) |
| `dist/` | tsc build output (gitignored; rebuilt by `npm run compile`) |
| `scripts/check-license.mjs` | License + NOTICE compliance gate |
| `scripts/check-tarball.mjs` | Tarball gate CLI: packs, lists, and reports via the policy module (runs unconditionally, so it cannot fail open) |
| `scripts/tarball-policy.mjs` | Tarball policy: member allowlist (`ALLOWED_MEMBERS`; any other member fails) and secret-leak patterns |
| `scripts/security/install-hooks.sh` | Installs `.githooks/` via `core.hooksPath` (prepare wiring) |
| `ci/` | Release pipeline helpers (version calc, changelog, PR-title and release-commit checks) |
| `.github/workflows/ci.yml` | PR checks (see table above) |
| `.github/workflows/main-validation.yml` | Push-to-main validation + release PR |
| `.github/workflows/tag-release.yml` | Tag `v*` on release commits + GitHub Release |
| `.github/workflows/security.yml` | gitleaks 8.30.1 full-history scan (checksum-verified) |
| `.githooks/` | pre-commit, pre-push, scan_diff.py (local security kit) |
| `.gitleaks.toml` | gitleaks gate config (extends defaults, flags PEM blocks) |

## Development

```bash
npm install            # installs devDependencies, installs git hooks
npm run compile        # tsc -> dist/
npm test               # behavioral tests (node:test via tsx)
npm run check          # typecheck + compile + syntax + license + tarball gates
npm run hygiene        # secret + lint-class scan over the committed tree
npm run ci             # the full CI gate set: check + test + hygiene
```

Tests are isolated through the `SESSION_REGISTRY_SYNC_STATE_DIR` override:
each test points the plugin core at a fresh temp state dir, so the suite makes
no network calls and never touches real state.
