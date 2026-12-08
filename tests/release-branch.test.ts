/**
 * Release-branch publishing tests.
 *
 * The behavior tests drive real git: a bare "remote" plus working clones in a
 * per-test temp dir, and the real `python3 -m ci.publish_release_branch` CLI.
 * Every bare remote has `receive.denyNonFastForwards=true`, so any
 * non-fast-forward update (forced or not) fails the scenario.
 *
 * The "Open release PR" step is executed for real under bash with a stub `gh`.
 * The remaining workflow tests read `.github/workflows/main-validation.yml` as
 * text (comment lines stripped) and pin the shape of the release-pr job and the
 * YAML safety of every workflow's inline `run:` scalars.
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const workflowPath = join(repoRoot, ".github/workflows/main-validation.yml")

const TAG = "v1.1.0"
const BRANCH = `release/${TAG}`
const MESSAGE = `chore(release): ${TAG}`

/** Identity and isolation for every spawned process; nothing is read from global git config. */
const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "release-test",
  GIT_AUTHOR_EMAIL: "release-test@example.invalid",
  GIT_COMMITTER_NAME: "release-test",
  GIT_COMMITTER_EMAIL: "release-test@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
}

interface Run {
  status: number | null
  stdout: string
  stderr: string
}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = gitEnv): Run {
  const result = spawnSync(cmd, args, { cwd, env, encoding: "utf8" })
  if (result.error) throw result.error
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

/** Runs git and fails the test loudly on a non-zero exit; returns trimmed stdout. */
function git(cwd: string, ...args: string[]): string {
  const result = run("git", args, cwd)
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  const result = run("git", ["merge-base", "--is-ancestor", ancestor, descendant], cwd)
  assert.ok(result.status === 0 || result.status === 1, `merge-base failed: ${result.stderr}`)
  return result.status === 0
}

interface Scenario {
  root: string
  remote: string
  work: string
  other: string
  outputPath: string
}

/** Temp dirs created by the current test; removed by `cleanupTempRoots`, even if setup threw partway. */
const tempRoots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function cleanupTempRoots(): void {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
}

/** Bare remote with main (one commit), a pusher clone `work`, and a second clone `other`. */
function createScenario(): Scenario {
  const root = makeTempDir("release-branch-")
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const other = join(root, "other")
  git(root, "init", "--bare", "--initial-branch=main", remote)
  git(remote, "config", "receive.denyNonFastForwards", "true")
  git(root, "clone", remote, work)
  git(work, "checkout", "-b", "main")
  writeFileSync(join(work, "package.json"), '{"version": "1.0.0"}\n')
  writeFileSync(join(work, "CHANGELOG.md"), "# Changelog\n")
  git(work, "add", "-A")
  git(work, "commit", "-m", "chore: seed")
  git(work, "push", "origin", "main")
  git(root, "clone", remote, other)
  return { root, remote, work, other, outputPath: join(root, "github-output") }
}

/** Separates arguments in recording-stub logs (one invocation per line). */
const ARG_SEP = "\u001f"

/**
 * Writes an executable shell script named `name` into `dir` that appends its
 * argv (US-separated, one line per call) to the file named by `logVar`, then
 * runs `tail`.
 */
function writeRecordingStub(dir: string, name: string, logVar: string, tail: string): void {
  mkdirSync(dir, { recursive: true })
  const body = `#!/bin/sh\nprintf '%s\\037' "$@" >> "$${logVar}"\nprintf '\\n' >> "$${logVar}"\n${tail}\n`
  const path = join(dir, name)
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

function readArgvLog(path: string): string[][] {
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split(ARG_SEP).slice(0, -1))
}

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

/** Mirrors the workflow: reset to origin/main, branch locally, leave release edits uncommitted. */
function prepareRelease(s: Scenario, version: string, changelog: string): void {
  git(s.work, "fetch", "origin", "main")
  git(s.work, "reset", "--hard", "origin/main")
  git(s.work, "checkout", "-B", BRANCH)
  writeFileSync(join(s.work, "package.json"), `{"version": "${version}"}\n`)
  writeFileSync(join(s.work, "CHANGELOG.md"), `# Changelog\n${changelog}\n`)
}

function publish(
  s: Scenario,
  extraArgs: string[] = [],
  outputPath: string = s.outputPath,
  extraEnv: NodeJS.ProcessEnv = {},
): Run {
  return run(
    "python3",
    ["-m", "ci.publish_release_branch", "--tag", TAG, "--message", MESSAGE, "--output", outputPath, ...extraArgs],
    s.work,
    { ...gitEnv, PYTHONPATH: repoRoot, PYTHONDONTWRITEBYTECODE: "1", ...extraEnv },
  )
}

/** Installs a pre-receive hook that rejects every push to refs/heads/release/*, printing `message` verbatim to stderr. */
function installRejectingHook(s: Scenario, message: string): void {
  const hooks = join(s.remote, "hooks")
  mkdirSync(hooks, { recursive: true })
  writeFileSync(join(hooks, "rejection-message.txt"), message)
  const path = join(hooks, "pre-receive")
  writeFileSync(
    path,
    `#!/bin/sh\nwhile read old new ref; do\n  case "$ref" in\n    refs/heads/release/*) cat hooks/rejection-message.txt >&2; exit 1;;\n  esac\ndone\n`,
  )
  chmodSync(path, 0o755)
}

function isForceArg(arg: string): boolean {
  return arg === "-f" || arg.startsWith("--force") || arg.startsWith("+")
}

/** Pushes an unrelated history to the remote as release/v1.1.0 (the earlier closed-PR branch). */
function seedUnrelatedRemoteBranch(s: Scenario): string {
  const stray = join(s.root, "stray")
  git(s.root, "init", "--initial-branch=stray", stray)
  writeFileSync(join(stray, "old-release.txt"), "earlier release attempt\n")
  git(stray, "add", "-A")
  git(stray, "commit", "-m", "chore(release): v1.1.0 (earlier attempt)")
  git(stray, "push", s.remote, `stray:refs/heads/${BRANCH}`)
  return git(stray, "rev-parse", "HEAD")
}

function remoteTip(s: Scenario): string {
  return git(s.remote, "rev-parse", `refs/heads/${BRANCH}`)
}

function remoteHasBranch(s: Scenario): boolean {
  return run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}`], s.remote).status === 0
}

function workTree(s: Scenario): string {
  return git(s.work, "write-tree")
}

describe("publish_release_branch (real git, bare remote with denyNonFastForwards)", () => {
  let s: Scenario

  beforeEach(() => {
    s = createScenario()
  })
  afterEach(cleanupTempRoots)

  it("characterization: the old reset/branch/commit/push sequence is rejected against an unrelated remote branch", () => {
    seedUnrelatedRemoteBranch(s)
    git(s.work, "fetch", "origin")
    prepareRelease(s, "1.1.0", "## 1.1.0")
    git(s.work, "add", "-A")
    git(s.work, "commit", "-m", MESSAGE)
    const push = run("git", ["push", "origin", BRANCH], s.work)
    assert.notEqual(push.status, 0, "the old sequence must fail")
    assert.match(push.stderr, /non-fast-forward|\[rejected\]/)
  })

  it("absent branch: publishes one commit on top of base whose tree is the working tree", () => {
    prepareRelease(s, "1.1.0", "## 1.1.0")
    const result = publish(s)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /published=true/)
    const tip = remoteTip(s)
    const base = git(s.work, "rev-parse", "origin/main")
    assert.equal(git(s.remote, "rev-list", "--parents", "-n", "1", tip), `${tip} ${base}`)
    assert.equal(git(s.remote, "rev-parse", `${tip}^{tree}`), workTree(s))
    assert.equal(git(s.remote, "log", "-1", "--format=%s", tip), MESSAGE)
    assert.equal(readFileSync(s.outputPath, "utf8"), `published=true\nbranch=${BRANCH}\n`)
  })

  it("pre-existing unrelated remote branch: updated fast-forward, contains base, old history preserved", () => {
    const oldTip = seedUnrelatedRemoteBranch(s)
    prepareRelease(s, "1.1.0", "## 1.1.0")
    const result = publish(s)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /published=true/)
    const newTip = remoteTip(s)
    const base = git(s.work, "rev-parse", "origin/main")
    assert.notEqual(newTip, oldTip)
    assert.ok(isAncestor(s.remote, oldTip, newTip), "old remote tip must stay an ancestor")
    assert.ok(isAncestor(s.remote, base, newTip), "new tip must contain base")
    assert.equal(git(s.remote, "rev-list", "--parents", "-n", "1", newTip), `${newTip} ${oldTip} ${base}`)
    assert.equal(git(s.remote, "rev-parse", `${newTip}^{tree}`), workTree(s))
    assert.equal(
      git(s.remote, "log", "-1", "--format=%s", oldTip),
      "chore(release): v1.1.0 (earlier attempt)",
    )
    assert.equal(readFileSync(s.outputPath, "utf8"), `published=true\nbranch=${BRANCH}\n`)
  })

  it("second identical run: nothing to publish, remote tip unchanged", () => {
    prepareRelease(s, "1.1.0", "## 1.1.0")
    assert.equal(publish(s).status, 0)
    const tipAfterFirst = remoteTip(s)
    const secondOutput = join(s.root, "github-output-second")
    const second = publish(s, [], secondOutput)
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /published=false/)
    assert.equal(remoteTip(s), tipAfterFirst)
    assert.equal(readFileSync(secondOutput, "utf8"), `published=false\nbranch=${BRANCH}\n`)
  })

  it("main advanced again with the release branch behind: fast-forward update containing the new base", () => {
    prepareRelease(s, "1.1.0", "## 1.1.0")
    assert.equal(publish(s).status, 0)
    const firstTip = remoteTip(s)

    git(s.other, "checkout", "-B", "main", "origin/main")
    writeFileSync(join(s.other, "feature.txt"), "new feature on main\n")
    git(s.other, "add", "-A")
    git(s.other, "commit", "-m", "feat: another change")
    git(s.other, "push", "origin", "main")

    prepareRelease(s, "1.1.0", "## 1.1.0\n- another change")
    const secondOutput = join(s.root, "github-output-second")
    const second = publish(s, [], secondOutput)
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /published=true/)
    const newTip = remoteTip(s)
    const newBase = git(s.work, "rev-parse", "origin/main")
    assert.notEqual(newTip, firstTip)
    assert.ok(isAncestor(s.remote, firstTip, newTip), "previous release tip must stay an ancestor")
    assert.ok(isAncestor(s.remote, newBase, newTip), "new tip must contain the advanced main")
    assert.equal(git(s.remote, "rev-parse", `${newTip}^{tree}`), workTree(s))
  })

  it("base already contained in the remote branch: the new commit has the remote tip as its only parent", () => {
    prepareRelease(s, "1.1.0", "## 1.1.0")
    assert.equal(publish(s).status, 0)
    const firstTip = remoteTip(s)
    writeFileSync(join(s.work, "CHANGELOG.md"), "# Changelog\n## 1.1.0\n- reworded\n")
    const second = publish(s, [], join(s.root, "github-output-second"))
    assert.equal(second.status, 0, second.stderr)
    const newTip = remoteTip(s)
    assert.equal(git(s.remote, "rev-list", "--parents", "-n", "1", newTip), `${newTip} ${firstTip}`)
    assert.equal(git(s.remote, "rev-parse", `${newTip}^{tree}`), workTree(s))
  })

  it("remote unreachable (ls-remote fails for a reason other than absent): fails loudly, nothing pushed", () => {
    prepareRelease(s, "1.1.0", "## 1.1.0")
    const missing = join(s.root, "does-not-exist.git")
    const result = publish(s, ["--remote", missing])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /ls-remote/)
    assert.equal(existsSync(s.outputPath), false, "no result may be written on failure")
    assert.equal(remoteHasBranch(s), false, "the real remote must not have received the branch")
  })

  it("--branch-prefix selects the branch name", () => {
    prepareRelease(s, "1.1.0", "## 1.1.0")
    const result = publish(s, ["--branch-prefix", "rel-"])
    assert.equal(result.status, 0, result.stderr)
    assert.equal(git(s.remote, "rev-parse", "--verify", `refs/heads/rel-${TAG}`).length, 40)
    assert.equal(remoteHasBranch(s), false)
    assert.equal(readFileSync(s.outputPath, "utf8"), `published=true\nbranch=rel-${TAG}\n`)
  })

  it("same tree as the remote tip but main not contained in it: publishes a two-parent fast-forward commit", () => {
    prepareRelease(s, "1.1.0", "## 1.1.0")
    assert.equal(publish(s).status, 0)
    const firstTip = remoteTip(s)

    git(s.other, "checkout", "-B", "main", "origin/main")
    git(s.other, "commit", "--allow-empty", "-m", "chore: empty commit on main")
    git(s.other, "push", "origin", "main")

    prepareRelease(s, "1.1.0", "## 1.1.0")
    git(s.work, "add", "-A")
    assert.equal(workTree(s), git(s.remote, "rev-parse", `${firstTip}^{tree}`), "scenario needs an identical tree")
    const second = publish(s, [], join(s.root, "github-output-second"))
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /published=true/)
    const newTip = remoteTip(s)
    const newBase = git(s.work, "rev-parse", "origin/main")
    assert.equal(git(s.remote, "rev-list", "--parents", "-n", "1", newTip), `${newTip} ${firstTip} ${newBase}`)
  })

  it("absent branch and nothing to release (tree equals base): fails with an actionable error, nothing pushed", () => {
    git(s.work, "fetch", "origin", "main")
    git(s.work, "reset", "--hard", "origin/main")
    git(s.work, "checkout", "-B", BRANCH)
    const result = publish(s)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /^::error::no release changes/)
    assert.match(result.stderr, /origin\/main/)
    assert.equal(remoteHasBranch(s), false)
    assert.equal(existsSync(s.outputPath), false)
  })

  it("rejected push: exits 1 naming the push, nothing is published", () => {
    installRejectingHook(s, "release pushes are closed")
    prepareRelease(s, "1.1.0", "## 1.1.0")
    const result = publish(s)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /^::error::git push /)
    assert.match(result.stderr, /release pushes are closed/)
    assert.equal(remoteHasBranch(s), false)
    assert.equal(existsSync(s.outputPath), false)
  })

  it("the update is a plain push: no force flag, no lease, no '+' refspec, and the push happens", () => {
    seedUnrelatedRemoteBranch(s)
    prepareRelease(s, "1.1.0", "## 1.1.0")
    const shimDir = join(s.root, "shim")
    const log = join(s.root, "git-argv.log")
    writeRecordingStub(shimDir, "git", "GIT_SHIM_LOG", 'exec "$GIT_SHIM_REAL" "$@"')
    const realGit = spawnSync("sh", ["-c", "command -v git"], { env: process.env, encoding: "utf8" }).stdout.trim()
    assert.notEqual(realGit, "", "real git not found")
    const result = publish(s, [], s.outputPath, {
      PATH: `${shimDir}:${process.env.PATH ?? ""}`,
      GIT_SHIM_LOG: log,
      GIT_SHIM_REAL: realGit,
    })
    assert.equal(result.status, 0, result.stderr)
    const pushes = readArgvLog(log).filter((args) => args[0] === "push")
    assert.ok(pushes.length >= 1, "the recording git shim saw no push")
    for (const args of pushes) {
      assert.deepEqual(args.filter(isForceArg), [], `force-style argument in: git ${args.join(" ")}`)
    }
  })

  it("the ::error:: annotation is one line: percent, CR and LF in git stderr are escaped", () => {
    installRejectingHook(s, "100% closed\n::set-output name=pwned::1\n")
    prepareRelease(s, "1.1.0", "## 1.1.0")
    const result = publish(s)
    assert.equal(result.status, 1, result.stderr)
    const lines = result.stderr.split("\n").filter((line) => line !== "")
    assert.equal(lines.length, 1, `annotation spans several lines: ${JSON.stringify(result.stderr)}`)
    assert.match(lines[0] ?? "", /^::error::git push /)
    assert.match(lines[0] ?? "", /100%25 closed/)
    assert.match(lines[0] ?? "", /%0A/)
  })
})

describe("annotation data escaping", () => {
  const cases: [string, string, string][] = [
    ["percent", "a%b", "a%25b"],
    ["carriage return", "a\rb", "a%0Db"],
    ["line feed", "a\nb", "a%0Ab"],
    ["percent escaped before the others", "%0A\n", "%250A%0A"],
    ["plain text", "nothing special", "nothing special"],
  ]
  for (const [label, input, expected] of cases) {
    it(`${label}`, () => {
      const result = run(
        "python3",
        ["-c", "import sys; from ci.publish_release_branch import escape_annotation_data as e; sys.stdout.write(e(sys.argv[1]))", input],
        repoRoot,
        { ...gitEnv, PYTHONPATH: repoRoot, PYTHONDONTWRITEBYTECODE: "1" },
      )
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, expected)
    })
  }
})

/** Workflow text with comment lines removed. */
function workflowLines(): string[] {
  return readFileSync(workflowPath, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
}

/** Lines of the named step inside the release-pr job, from its `- name:` line to the next step. */
function releasePrStep(name: string): string {
  const lines = workflowLines()
  const jobStart = lines.findIndex((line) => line === "  release-pr:")
  assert.notEqual(jobStart, -1, "release-pr job not found")
  const nextJob = lines.findIndex((line, index) => index > jobStart && /^ {2}\S/.test(line))
  const job = lines.slice(jobStart, nextJob === -1 ? undefined : nextJob)
  const start = job.findIndex((line) => line === `      - name: ${name}`)
  assert.notEqual(start, -1, `step "${name}" not found in release-pr`)
  const end = job.findIndex((line, index) => index > start && /^ {6}- /.test(line))
  return job.slice(start, end === -1 ? undefined : end).join("\n")
}

describe("main-validation release-pr job shape", () => {
  it("'Commit release changes' publishes through the module and runs no git commit or push", () => {
    const step = releasePrStep("Commit release changes")
    assert.match(step, /python3 -m ci\.publish_release_branch/)
    assert.match(step, /PYTHONDONTWRITEBYTECODE: 1/)
    assert.match(step, /shell: bash/)
    assert.doesNotMatch(step, /git push/)
    assert.doesNotMatch(step, /git commit/)
    assert.doesNotMatch(step, /git add/)
  })

  it("'Create release branch' still resets to origin/main and branches locally", () => {
    const step = releasePrStep("Create release branch")
    assert.match(step, /git reset --hard origin\/main/)
    assert.match(step, /git checkout -b "release\/\$\{FULL_TAG\}"/)
  })

  it("'Open release PR' runs under bash with errexit and pipefail", () => {
    const step = releasePrStep("Open release PR")
    assert.match(step, /shell: bash/)
    assert.match(step, /set -euo pipefail/)
  })
})

/** The `run: |` script of a release-pr step, dedented, with the repository expression replaced by `repository`. */
function stepScript(name: string, repository: string): string {
  const lines = releasePrStep(name).split("\n")
  const start = lines.findIndex((line) => line.trim() === "run: |")
  assert.notEqual(start, -1, `step "${name}" has no run: | block`)
  const body = lines.slice(start + 1).map((line) => line.replace(/^ {10}/, ""))
  const script = body.join("\n").replaceAll("${{ github.repository }}", repository)
  assert.doesNotMatch(script, /\$\{\{/, "the step uses an expression this test does not substitute")
  return `${script}\n`
}

describe("'Open release PR' step, executed with a stub gh", () => {
  const repository = "example-owner/example-repo"
  const nextVersion = "1.1.0"
  let dir: string
  let log: string

  beforeEach(() => {
    dir = makeTempDir("release-pr-step-")
    log = join(dir, "gh-argv.log")
    // `pr list` must be called with `--json number --jq length`; the stub then prints
    // GH_STUB_OPEN_COUNT (what that jq would yield) or fails when told to.
    writeRecordingStub(
      join(dir, "bin"),
      "gh",
      "GH_STUB_LOG",
      [
        'case "$1 $2" in',
        '  "pr list")',
        '    [ -z "$GH_STUB_LIST_FAIL" ] || { echo "gh: list failed" >&2; exit 1; }',
        '    case " $* " in *"--json number"*"--jq length"*) echo "$GH_STUB_OPEN_COUNT";; *) echo "stub: unexpected pr list arguments" >&2; exit 98;; esac;;',
        '  "pr create") echo "https://example.invalid/pull/1";;',
        '  *) echo "stub: unexpected gh invocation" >&2; exit 99;;',
        "esac",
      ].join("\n"),
    )
  })
  afterEach(cleanupTempRoots)

  function runStep(env: NodeJS.ProcessEnv): Run {
    const script = join(dir, "step.sh")
    writeFileSync(script, stepScript("Open release PR", repository))
    return run("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], dir, {
      PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`,
      GH_STUB_LOG: log,
      GH_TOKEN: "stub-token-not-a-secret",
      FULL_TAG: TAG,
      NEXT_VERSION: nextVersion,
      ...env,
    })
  }

  const calls = (sub: string) => readArgvLog(log).filter((args) => args[0] === "pr" && args[1] === sub)

  it("lists only open PRs for release/<tag> into main, in the given repository", () => {
    const result = runStep({ GH_STUB_OPEN_COUNT: "0" })
    assert.equal(result.status, 0, result.stderr)
    const list = calls("list")
    assert.equal(list.length, 1)
    const args = list[0] ?? []
    assert.equal(flagValue(args, "--state"), "open")
    assert.equal(flagValue(args, "--head"), BRANCH)
    assert.equal(flagValue(args, "--base"), "main")
    assert.equal(flagValue(args, "--repo"), repository)
  })

  it("no open PR: creates exactly one PR from release/<tag> into main", () => {
    const result = runStep({ GH_STUB_OPEN_COUNT: "0" })
    assert.equal(result.status, 0, result.stderr)
    const create = calls("create")
    assert.equal(create.length, 1)
    const args = create[0] ?? []
    assert.equal(flagValue(args, "--base"), "main")
    assert.equal(flagValue(args, "--head"), BRANCH)
    assert.equal(flagValue(args, "--repo"), repository)
    assert.equal(flagValue(args, "--title"), MESSAGE)
    const body = flagValue(args, "--body") ?? ""
    assert.ok(body.includes(nextVersion) && body.includes(TAG), `unexpected PR body: ${body}`)
  })

  for (const count of ["1", "2"]) {
    it(`${count} open PR(s) already exist: no PR is created and the step succeeds`, () => {
      const result = runStep({ GH_STUB_OPEN_COUNT: count })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(calls("list").length, 1)
      assert.equal(calls("create").length, 0)
      assert.match(result.stdout, /already exists/)
    })
  }

  it("gh pr list failing fails the step and creates nothing", () => {
    const result = runStep({ GH_STUB_LIST_FAIL: "1", GH_STUB_OPEN_COUNT: "0" })
    assert.notEqual(result.status, 0)
    assert.equal(calls("create").length, 0)
  })
})

/**
 * Inline plain-scalar `run:` values that YAML cannot parse: `: ` starts a
 * mapping value and ` #` starts a comment. Block scalars (`|`, `>`) and quoted
 * values are exempt. Returns one description per offending line.
 */
function unsafePlainRunScalars(text: string): string[] {
  const offenders: string[] = []
  text.split("\n").forEach((line, index) => {
    if (line.trim().startsWith("#")) return
    const match = /^\s*(?:- )?run:\s*(.*)$/.exec(line)
    if (!match) return
    const value = (match[1] ?? "").trimEnd()
    if (value === "" || "|>\"'".includes(value[0] ?? "")) return
    if (value.includes(": ") || value.includes(" #")) offenders.push(`line ${index + 1}: ${value}`)
  })
  return offenders
}

const workflowsDir = join(repoRoot, ".github/workflows")
const workflowFiles = readdirSync(workflowsDir)
  .filter((name) => name.endsWith(".yml"))
  .sort()

describe("workflow YAML safety", () => {
  it("the guard flags a plain run scalar containing ': ' or ' #' and passes safe forms", () => {
    const cases: [string, number][] = [
      ['        run: python3 -m x --message "chore(release): v1"', 1],
      ["        run: echo hi # trailing comment", 1],
      ["      - run: echo a: b", 1],
      ['        run: python3 -m x --tag "${TAG}"', 0],
      ["        run: |", 0],
      ["        run: >-", 0],
      ['        run: "echo a: b"', 0],
      ["        run: 'echo a: b'", 0],
      ["        # run: echo a: b", 0],
    ]
    for (const [line, expected] of cases) {
      assert.equal(unsafePlainRunScalars(line).length, expected, line)
    }
  })

  for (const name of workflowFiles) {
    it(`${name}: no inline plain run scalar contains ': ' or ' #'`, () => {
      const text = readFileSync(join(workflowsDir, name), "utf8")
      assert.deepEqual(unsafePlainRunScalars(text), [])
    })
  }
})
