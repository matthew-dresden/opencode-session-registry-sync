# Changelog

## [1.3.0] - 2026-12-28

### Added

- the dispatch listener and the automerge plane's release emission (AzDO #3249) (#46)

### Maintenance

- pin every action to a commit SHA and align the verdict gate's required checks (AzDO #3114) (#43)
- port the never-skip gate redesign (pull_request-only, kit pin 9971afac) (#41)
- the verdict-gate resolve-test steps ride GITHUB_TOKEN, not the anonymous quota (the csm #34 precedent shape) (#36)
- bind the kit pin - advance to fc6b650 and add the gate-pin binding test (zai #33 adjudication follow-up) (#35)
- the kit caller for the advisory mutation score per PR (AzDO #2963) (#34)
- the kit caller grants its nested jobs' contents:read request (AzDO #2961) (#33)
- the release flow rides the shared kit's reusable workflow (AzDO #2962) (#32)
- v1.2.0 (#30)
- add the release kit verdict gate caller (AzDO #2979) (#28)

## [1.2.0] - 2026-12-14

### Maintenance

- the disarm mutation rides gh's typed field (-F), not the raw field (-f) (#31)
- the automerge arms only on a verdict marker attesting the current head (AzDO 2982) (#29)

## [1.1.3] - 2026-12-13

### Fixed

- the pre-push secret scan is scoped to the pushed range (AzDO 2982) (#26)

## [1.1.2] - 2026-12-10

### Fixed

- point the package and docs URLs at the renamed repository (#24)

## [1.1.1] - 2026-12-08

### Fixed

- escape request ids in delivery logs and tighten the inbox doc claims and test gaps (AzDO #3105) (#21)

## [1.1.0] - 2026-12-08

### Fixed

- publish the release branch fast-forward and reuse an open release PR (AzDO #3117) (#20)
- bound the event-stream retry backoff to the Node timer maximum with a typed refusal (AzDO #2939) (#19)
- retry auto-title within a bounded budget and never register hollow entries (#17)
- surface inbox listing, invalid request and lost answer failures (#16)
- surface event stream death, corrupt registry and logger failure loudly (#15)
- replace the path denylist with a member allowlist (#14)
- fail plugin startup on invalid heartbeat env instead of defaulting (#13)
- the lockfile lands and the prepare hook scopes to the F4 pattern (#12)

### Maintenance

- report actionlint on every PR and add CODEOWNERS and a verdict-gate PR template (#18)
- the dependabot bump (squash #11)
- bump actions/create-github-app-token from 2 to 3 (#4)
- bump actions/checkout from 4 to 7 (#5)
- bump actions/setup-node from 4 to 7 (#3)
- quote the dependabot-auto-merge jq expression (the arming blocker fix) (#10)
- the automerge plane skips dependabot authors (the dependabot-auto-merge plane owns them) (#9)
- add gated dependabot auto-merge (squash, --auto only) (#8)
- add dependabot config for npm and github-actions ecosystems
- add automerge workflow (mirrored from opencode-cross-session-messaging estate template)

## [1.0.1] - 2026-11-23

## [1.0.0] - 2026-11-22

### Added

- extract the session-registry-sync opencode plugin into a standalone repository (registration sync, rename trail, find_session name lookup, file-inbox watcher)
- standard estate plugin pipeline: PR CI jobs wired 1:1 to npm targets, push-to-main validation with release PR, tag-release on release commits
- secret-enforcement kit: .githooks (pre-commit, pre-push, scan_diff.py), security.yml with gitleaks 8.30.1, check-tarball leak gates
