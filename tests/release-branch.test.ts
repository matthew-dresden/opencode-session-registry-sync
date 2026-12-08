/**
 * Release-branch publishing tests.
 *
 * The behavior tests drive real git: a bare "remote" plus working clones in a
 * per-test temp dir, and the real `python3 -m ci.publish_release_branch` CLI.
 * Every bare remote has `receive.denyNonFastForwards=true`, so any
 * non-fast-forward update (forced or not) fails the scenario.
 *
 * The workflow tests read `.github/workflows/main-validation.yml` as text
 * (comment lines stripped) and pin the shape of the release-pr job.
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

/** Bare remote with main (one commit), a pusher clone `work`, and a second clone `other`. */
function createScenario(): Scenario {
  const root = mkdtempSync(join(tmpdir(), "release-branch-"))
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

/** Mirrors the workflow: reset to origin/main, branch locally, leave release edits uncommitted. */
function prepareRelease(s: Scenario, version: string, changelog: string): void {
  git(s.work, "fetch", "origin", "main")
  git(s.work, "reset", "--hard", "origin/main")
  git(s.work, "checkout", "-B", BRANCH)
  writeFileSync(join(s.work, "package.json"), `{"version": "${version}"}\n`)
  writeFileSync(join(s.work, "CHANGELOG.md"), `# Changelog\n${changelog}\n`)
}

function publish(s: Scenario, extraArgs: string[] = [], outputPath: string = s.outputPath): Run {
  return run(
    "python3",
    ["-m", "ci.publish_release_branch", "--tag", TAG, "--message", MESSAGE, "--output", outputPath, ...extraArgs],
    s.work,
    { ...gitEnv, PYTHONPATH: repoRoot, PYTHONDONTWRITEBYTECODE: "1" },
  )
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
  afterEach(() => {
    rmSync(s.root, { recursive: true, force: true })
  })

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

  it("'Open release PR' looks for an open PR before it creates one", () => {
    const step = releasePrStep("Open release PR")
    assert.match(step, /shell: bash/)
    assert.match(step, /set -euo pipefail/)
    const list = step.indexOf("gh pr list")
    const create = step.indexOf("gh pr create")
    assert.notEqual(list, -1, "existing-PR check missing")
    assert.notEqual(create, -1, "gh pr create missing")
    assert.ok(list < create, "the existing-PR check must come before gh pr create")
    assert.match(step, /--state open/)
    assert.match(step, /--head "release\/\$\{FULL_TAG\}"/)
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
