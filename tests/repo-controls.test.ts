/**
 * Repository-controls tests: CODEOWNERS, the pull request template's verdict
 * gate, the README "Repository controls" section, the shape of the actionlint
 * workflow, the shape of the Dependabot auto-merge workflow, the verdict
 * gate's required-checks input mirror, and the every-workflow uses: pin check.
 *
 * Everything is read from the committed files, so a missing file or a drifted
 * statement fails here with a clear message.
 */

import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const codeownersPath = join(repoRoot, ".github/CODEOWNERS")
const templatePath = join(repoRoot, ".github/PULL_REQUEST_TEMPLATE.md")
const workflowPath = join(repoRoot, ".github/workflows/actionlint.yml")
const readmePath = join(repoRoot, "README.md")

/** The one account that owns every path in this repository. */
const owner = "@matthew-dresden"

/** Paths whose changes must always route to the owner through an explicit CODEOWNERS rule. */
const guardedPaths = [
  "/.github/",
  "/.gitleaks.toml",
  "/.githooks/",
  "/scripts/security/",
  "/scripts/",
  "/ci/",
  "/package.json",
  "/package-lock.json",
  "/tsconfig.json",
]

const fillInLabels = ["Head sha:", "CI run (exact head):", "Panel started:", "Judge session ids:"]
const judges = ["code", "test", "doc", "security", "changes-manifest"]

interface Rule {
  pattern: string
  owners: string[]
}

function parseCodeowners(): Rule[] {
  return readFileSync(codeownersPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const [pattern = "", ...owners] = line.split(/\s+/)
      return { pattern, owners }
    })
}

/** Returns the body of the `## heading` section up to the next `## ` heading. */
function section(markdown: string, heading: string): string {
  const lines = markdown.split("\n")
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`)
  if (start === -1) return ""
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "))
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n")
}

/** Returns the checklist item (first line plus indented continuation lines) matching `opener`. */
function bullet(block: string, opener: RegExp): string {
  const lines = block.split("\n")
  const start = lines.findIndex((line) => opener.test(line))
  if (start === -1) return ""
  const end = lines.findIndex((line, index) => index > start && !/^\s+\S/.test(line))
  return lines.slice(start, end === -1 ? undefined : end).join("\n")
}

/** Normalizes a CODEOWNERS pattern to the repo-relative path it names. */
function repoRelative(pattern: string): string {
  return pattern.replace(/^\//, "").replace(/\/$/, "")
}

/** Returns the lines of the workflow step (list item) whose first line matches `opener`. */
function workflowStep(workflow: string, opener: RegExp): string {
  const lines = workflow.split("\n")
  const start = lines.findIndex((line) => opener.test(line))
  if (start === -1) return ""
  const end = lines.findIndex((line, index) => index > start && /^\s{6}-\s/.test(line))
  return lines.slice(start, end === -1 ? undefined : end).join("\n")
}

/** Workflow text with comment lines removed, so assertions cannot be satisfied by a comment. */
function workflowCode(path: string = workflowPath): string {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n")
}

describe("CODEOWNERS routes every path, and the guarded paths explicitly, to the owner", () => {
  it("the file exists", () => {
    assert.equal(existsSync(codeownersPath), true)
  })

  it("every rule has a pattern and the only owner is the repository owner", () => {
    const rules = parseCodeowners()
    assert.ok(rules.length > 0)
    for (const rule of rules) {
      assert.deepEqual(rule.owners, [owner], `rule "${rule.pattern}" must name only ${owner}`)
    }
  })

  it("the default rule for * exists once and is the first rule, because the last match wins", () => {
    const rules = parseCodeowners()
    assert.equal(rules.filter((rule) => rule.pattern === "*").length, 1)
    assert.equal(rules[0]?.pattern, "*")
  })

  for (const guarded of guardedPaths) {
    it(`guarded path ${guarded} has an explicit rule`, () => {
      assert.ok(parseCodeowners().some((rule) => rule.pattern === guarded))
    })
  }

  it("every explicit rule names a path that exists in the repository", () => {
    const missing = parseCodeowners()
      .filter((rule) => rule.pattern !== "*")
      .filter((rule) => !existsSync(join(repoRoot, repoRelative(rule.pattern))))
      .map((rule) => rule.pattern)
    assert.deepEqual(missing, [])
  })

  it("contains no glob rules and no inline comments", () => {
    const lines = readFileSync(codeownersPath, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"))
    for (const line of lines) {
      assert.equal(line.includes("#"), false, `inline comment in "${line}"`)
    }
    for (const rule of parseCodeowners().filter((entry) => entry.pattern !== "*")) {
      assert.equal(rule.pattern.includes("*"), false, `glob in "${rule.pattern}"`)
    }
  })
})

describe("CODEOWNERS comments state routing, not enforcement", () => {
  const readCodeowners = (): string => readFileSync(codeownersPath, "utf8")
  const comments = (): string =>
    readCodeowners()
      .split("\n")
      .filter((line) => line.trim().startsWith("#"))
      .join("\n")
      .replace(/\n# ?/g, " ")

  it("says CODEOWNERS routes review requests and that GitHub does not request a review from a PR's own author", () => {
    assert.match(comments(), /CODEOWNERS routes review requests to the owner/)
    assert.match(comments(), /GitHub does not request a review from a pull request's own author/)
  })

  it("says a merge is blocked only when Require review from Code Owners is enabled in branch protection outside this repository's files", () => {
    assert.match(
      comments(),
      /blocks a merge only when "Require review from Code Owners" is enabled in branch protection, a setting configured outside this repository's files/,
    )
  })

  it("has no stale or overclaiming wording", () => {
    assert.doesNotMatch(readCodeowners(), /this (change|file) does not (make|change)/i)
    assert.doesNotMatch(readCodeowners(), /reviewed (pull request|PR)/i)
  })
})

describe("pull request template carries the verdict gate", () => {
  /** Read per test, unconditionally, so a missing template fails with a clear ENOENT. */
  const readTemplate = (): string => readFileSync(templatePath, "utf8")

  it("the file exists", () => {
    assert.equal(existsSync(templatePath), true)
  })

  for (const heading of ["## Summary", "## Verification", "## Changes manifest", "## Verdict gate"]) {
    it(`has the ${heading} section`, () => {
      assert.ok(readTemplate().includes(heading))
    })
  }

  for (const judge of judges) {
    it(`the stays-draft item of the Verdict gate names the ${judge} judge`, () => {
      const draftItem = bullet(section(readTemplate(), "Verdict gate"), /stays draft/i)
      assert.notEqual(draftItem, "")
      assert.match(draftItem, new RegExp(`(?<![\\w-])${judge}(?![\\w-])`, "i"))
    })
  }

  it("the stays-draft item says all five verdicts must cover the current head", () => {
    const draftItem = bullet(section(readTemplate(), "Verdict gate"), /stays draft/i)
    assert.match(draftItem, /all five judge verdicts/i)
    assert.match(draftItem, /current head/i)
  })

  it("states inside the Verdict gate that any new commit voids prior verdicts", () => {
    const voidItem = bullet(section(readTemplate(), "Verdict gate"), /new commit voids/i)
    assert.match(voidItem, /voids all prior verdicts/i)
  })

  it("states inside the Verdict gate that a merge needs a registered verdict-marker approval plus green required checks, never green CI alone", () => {
    const mergeItem = bullet(section(readTemplate(), "Verdict gate"), /merge needs/i)
    assert.match(mergeItem, /registered verdict-marker approval from an authorized actor/i)
    assert.match(mergeItem, /plus green required checks, never green CI alone/i)
    assert.match(
      mergeItem,
      /The registry of markers and authorized actors is declared by the repository owner outside this repository\./,
    )
  })

  it("has no circular registry parenthetical", () => {
    assert.doesNotMatch(readTemplate(), /declared verdict-marker registry/i)
    assert.doesNotMatch(readTemplate(), /\(the repository's/i)
  })

  for (const label of fillInLabels) {
    it(`has the fill-in label ${label} inside the Verdict gate`, () => {
      assert.ok(section(readTemplate(), "Verdict gate").includes(label))
    })
  }

  it("does not invent a marker syntax", () => {
    const template = readTemplate()
    assert.notEqual(template, "")
    assert.equal(template.includes("<!--"), false)
  })
})

describe("README documents the repository controls without overstating them", () => {
  const readmeSection = (): string => section(readFileSync(readmePath, "utf8"), "Repository controls")

  it("has a Repository controls section", () => {
    assert.notEqual(readmeSection(), "")
  })

  for (const guarded of guardedPaths) {
    it(`lists the guarded path ${guarded}`, () => {
      assert.ok(readmeSection().includes(`\`${guarded.replace(/^\//, "")}\``))
    })
  }

  it("says CODEOWNERS routes review requests and blocks a merge only when Require review from Code Owners is enabled in branch protection", () => {
    const text = readmeSection()
    assert.match(text, /CODEOWNERS routes review requests to the owner/)
    assert.match(text, /GitHub does not request a review from a pull request's own author/)
    assert.match(
      text,
      /blocks a merge only when "Require review from Code Owners" is enabled in branch protection, a setting configured outside this repository's files/,
    )
    assert.doesNotMatch(text, /this change does not make/i)
  })

  it("makes no exhaustive claim about what branch protection enforces", () => {
    const text = readmeSection()
    assert.notEqual(text, "")
    assert.doesNotMatch(text, /enforces only/i)
    assert.doesNotMatch(text, /only (the )?required (status )?checks/i)
  })

  it("does not claim the guarded paths can only change by reviewed pull request", () => {
    assert.notEqual(readmeSection(), "")
    assert.doesNotMatch(readmeSection(), /only (change|changes|be changed) (by|through|via) (a )?reviewed pull request/i)
    assert.doesNotMatch(readmeSection(), /may only change by reviewed pull request/i)
  })

  it("names the full path of this test file", () => {
    assert.ok(readmeSection().includes("tests/repo-controls.test.ts"))
  })

  it("states the verdict-gate merge policy", () => {
    assert.match(readmeSection(), /never green CI alone/i)
    assert.match(readmeSection(), /registered verdict-marker approval from an authorized actor/i)
    assert.match(
      readmeSection(),
      /The marker registry is declared by the repository owner outside this repository\./,
    )
  })

  it("names the actionlint check and every check the PR workflows report", () => {
    const text = readmeSection()
    assert.ok(text.includes("`actionlint`"))
    for (const workflow of ["ci.yml", "security.yml", "actionlint.yml", "verdict-gate.yml", "mutation-report.yml"]) {
      const source = readFileSync(join(repoRoot, ".github/workflows", workflow), "utf8")
      const jobs = [...(source.split(/^jobs:\s*$/m)[1] ?? "").matchAll(/^ {2}([a-z][\w-]*):\s*$/gm)].map(
        (match) => match[1] ?? "",
      )
      assert.ok(jobs.length > 0, `${workflow} declares no jobs`)
      for (const job of jobs) {
        assert.ok(text.includes(`\`${job}\``), `README controls section must name check ${job}`)
      }
    }
  })

  it("says which checks are required and whether approval is enforced is configured in branch protection settings", () => {
    assert.match(
      readmeSection(),
      /Which checks are required, and whether a verdict approval is technically enforced, is configured in the repository's branch protection settings, not by this repository's files\./,
    )
  })
})

describe("actionlint workflow shape", () => {
  const readWorkflow = (): string => readFileSync(workflowPath, "utf8")

  it("the file exists", () => {
    assert.equal(existsSync(workflowPath), true)
  })

  it("is named actionlint", () => {
    assert.match(readWorkflow(), /^name: actionlint$/m)
  })

  it("triggers on a bare pull_request with no filters", () => {
    const code = workflowCode()
    assert.match(code, /^ {2}pull_request:\s*$/m)
    const afterPullRequest = code.split(/^ {2}pull_request:\s*$/m)[1] ?? ""
    const nextKey = afterPullRequest.split("\n").find((line) => line.trim() !== "") ?? ""
    assert.match(nextKey, /^ {2}[a-z_]+:/, "pull_request must have no nested filter keys")
  })

  it("also runs on push to main and on workflow_dispatch", () => {
    const code = workflowCode()
    assert.match(code, /^ {2}push:\s*\n {4}branches: \[main\]\s*$/m)
    assert.match(code, /^ {2}workflow_dispatch: \{\}\s*$/m)
  })

  it("never uses pull_request_target or workflow_run", () => {
    assert.doesNotMatch(workflowCode(), /pull_request_target|workflow_run/)
  })

  it("grants exactly contents: read at the top level and nowhere else", () => {
    const code = workflowCode()
    const permissionsBlocks = code.match(/^\s*permissions:.*$/gm) ?? []
    assert.equal(permissionsBlocks.length, 1)
    assert.match(code, /^permissions:\n {2}contents: read\n(?=\S|\n|$)/m)
  })

  it("has one job with id actionlint and no name or if on it", () => {
    const code = workflowCode()
    const jobIds = [...(code.split(/^jobs:\s*$/m)[1] ?? "").matchAll(/^ {2}([\w-]+):\s*$/gm)].map(
      (match) => match[1],
    )
    assert.deepEqual(jobIds, ["actionlint"])
    assert.equal(/^ {4}name:/m.test(code), false)
    assert.equal(/^ {4}if:/m.test(code), false)
    assert.match(code, /^ {4}runs-on: ubuntu-latest$/m)
  })

  it("pins every uses: to a 40-hex commit SHA", () => {
    const uses = [...workflowCode().matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((match) => match[1] ?? "")
    assert.ok(uses.length > 0)
    for (const reference of uses) {
      assert.match(reference, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `unpinned action ${reference}`)
    }
  })

  it("checks out without persisting credentials", () => {
    const step = workflowStep(workflowCode(), /uses: actions\/checkout@/)
    assert.notEqual(step, "")
    assert.match(step, /persist-credentials: false/)
  })

  it("installs actionlint by verifying the pinned sha256 digest before extracting", () => {
    const step = workflowStep(workflowCode(), /name: Install actionlint/)
    assert.notEqual(step, "")
    assert.match(step, /shell: bash/)
    assert.match(step, /set -euo pipefail/)
    assert.match(step, /ACTIONLINT_VERSION: 1\.7\.12/)
    assert.match(step, /ACTIONLINT_SHA256: [0-9a-f]{64}\b/)
    const commands = step.split("\n").map((line) => line.trim())
    const verify = commands.indexOf('echo "${ACTIONLINT_SHA256}  actionlint.tgz" | sha256sum -c -')
    const extract = commands.findIndex((line) => line.startsWith("tar "))
    assert.ok(verify !== -1, "the exact sha256sum -c line is missing or has anything chained on it")
    assert.ok(extract !== -1, "extract step missing")
    assert.ok(verify < extract, "digest must be verified before extracting")
    assert.doesNotMatch(step, /\|\| true|sha256sum[^\n]*;/, "verification must not be neutralised")
    assert.doesNotMatch(step, /set \+e/)
    assert.ok(
      step.includes("https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/"),
    )
  })

  it("runs actionlint with bash", () => {
    const step = workflowStep(workflowCode(), /name: Run actionlint/)
    assert.notEqual(step, "")
    assert.match(step, /shell: bash/)
    assert.match(step, /run: \.\/actionlint -color/)
  })
})

describe("Dependabot Auto-merge workflow shape", () => {
  const dependabotWorkflowPath = join(repoRoot, ".github/workflows/dependabot-auto-merge.yml")
  const codeText = (): string => workflowCode(dependabotWorkflowPath)

  it("the file exists", () => {
    assert.equal(existsSync(dependabotWorkflowPath), true)
  })

  it("declares contents and pull-requests write at the workflow level, plus the emission job's own contents: write block, and nothing else", () => {
    const text = codeText()
    // The workflow-level block (line-start, zero indent) stays exactly the
    // Dependabot pair; the release-emission job (AzDO #3249) carries the one
    // job-level block - exactly the dispatch POST's contents: write
    // requirement, replacing the inherited set so the inherited
    // pull-requests: write never reaches that job.
    assert.equal((text.match(/^permissions:/gm) ?? []).length, 1)
    assert.match(text, /^permissions:\n {2}contents: write\n {2}pull-requests: write\n(?=\S|\n|$)/m)
    const jobBlocks = text.match(/^ {4}permissions:\n {6}contents: write\n(?! {6}[\w-]+:)/gm) ?? []
    assert.equal(jobBlocks.length, 1, "exactly one job-level permissions block: the emission job's contents: write, and nothing deeper beside it")
  })

  it("mints no App token and reads no secret other than the workflow GITHUB_TOKEN", () => {
    const text = codeText()
    assert.doesNotMatch(text, /create-github-app-token/, "an App mint reads secrets that are empty on a Dependabot-triggered run")
    assert.doesNotMatch(text, /app-token/, "no App-token step may feed a command")
    const secretRefs = [...new Set([...text.matchAll(/secrets\.[A-Za-z_][A-Za-z0-9_]*/g)].map((match) => match[0]))]
    assert.deepEqual(secretRefs, ["secrets.GITHUB_TOKEN"])
  })
})

describe("the verdict gate's required-checks input lists the emitted checks minus the documented exclusions plus the CodeQL default-setup Analyze (...) contexts", () => {
  const gateRequiredChecks = () => {
    const source = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8")
    const match = /^ *required-checks: "([^"]+)"/m.exec(source)
    assert.ok(match, "verdict-gate.yml carries a quoted required-checks input")
    return (match[1] ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "")
  }

  it("the gate lists exactly the emitted checks minus the documented exclusions plus the CodeQL default-setup Analyze (...) contexts", () => {
    const workflowDir = join(repoRoot, ".github/workflows")
    const emitted = new Set<string>()
    for (const workflow of ["ci.yml", "security.yml", "actionlint.yml", "verdict-gate.yml", "mutation-report.yml"]) {
      const source = readFileSync(join(workflowDir, workflow), "utf8")
      const jobsBlock = source.split(/^jobs:\s*$/m)[1] ?? ""
      for (const match of jobsBlock.matchAll(/^ {2}([a-z][\w-]*):\s*$/gm)) emitted.add(match[1] ?? "")
      for (const match of jobsBlock.matchAll(/^ {4}name:\s*(.+?)\s*$/gm)) {
        const name = (match[1] ?? "").replace(/^["']|["']$/g, "")
        if (name !== "") emitted.add(name)
      }
    }
    // The gate cannot attest itself (its own run is in flight while it runs);
    // version-immutability is skipped by design for release-bot PRs, so no
    // verdict could attest it there; mutation-report is advisory by design
    // (AzDO #2963 phase 1 - the score never gates a pull request until the
    // item's phase 2 makes a minimum kill-rate required once scores
    // stabilize; flipping it means removing THIS exclusion consciously); the
    // release emission (AzDO #3249) acts only on a closed+merged Dependabot
    // pull request, so it is skipped on every open pull request - and the
    // gate refuses every conclusion but success, so a skipped conclusion
    // must never be required. The Analyze (...) contexts are platform-emitted
    // by CodeQL default setup and are declared in codeqlRequiredChecks below.
    const exclusions = new Set(["version-immutability", "verdict-gate", "mutation-report", "emit-release-dispatch"])
    // CodeQL default setup emits these check runs from the platform's
    // configuration, not from a workflow file; main's branch protection
    // requires them, so the gate's verdict must attest them too. The CodeQL
    // summary check stays out: it concludes neutral on some release-bot pull
    // requests, and the gate action refuses every conclusion but success.
    const codeqlRequiredChecks = ["Analyze (actions)", "Analyze (javascript-typescript)", "Analyze (python)"]
    const expected = [...emitted].filter((name) => !exclusions.has(name)).concat(codeqlRequiredChecks).sort()
    assert.deepEqual(gateRequiredChecks().sort(), expected)
  })

  it("the gate does not list the contexts it cannot attest by construction (itself, version-immutability, CodeQL)", () => {
    const gate = gateRequiredChecks()
    for (const name of ["verdict-gate", "version-immutability", "CodeQL"]) {
      assert.ok(!gate.includes(name), `the gate must not list ${name}`)
    }
  })

  it("the gate never skips: sole pull_request trigger with the push types plus labeled, no issue_comment re-run, no job-level if", () => {
    const source = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8")
    const code = source.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n")
    assert.match(source, /^on:\n {2}pull_request:\n {4}types: \[opened, synchronize, reopened, labeled\]$/m, "the sole pull_request trigger with the labeled green-flip type is missing")
    assert.doesNotMatch(code, /issue_comment/, "the privileged issue_comment re-run is retired by the trigger redesign")
    assert.doesNotMatch(code, /pull_request_target/, "pull_request_target is platform-blocked and must not be a live trigger")
    assert.doesNotMatch(code, /^ {4}if:/m, "the gate never skips: a job-level if would report Success while skipped")
  })

  it("the gate job grants exactly the composite's API reads, declared at the job level", () => {
    const source = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8")
    assert.doesNotMatch(source, /^permissions:/m, "permissions must be declared once, on the job, not at the workflow level")
    const lines = source.split("\n")
    const start = lines.findIndex((line) => /^ {4}permissions:\s*$/.test(line))
    assert.ok(start !== -1, "the job-level permissions block is missing")
    const end = lines.findIndex((line, index) => index > start && line.trim() !== "" && !/^ {6}/.test(line))
    const block = (end === -1 ? lines.slice(start) : lines.slice(start, end))
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"))
    assert.deepEqual(
      block,
      ["permissions:", "contents: read", "pull-requests: read", "checks: read"],
      "the job must grant exactly contents: read, pull-requests: read, checks: read - no fourth permission, nothing removed",
    )
  })
})

describe("every workflow action is pinned to a commit SHA (AzDO #3114)", () => {
  const workflowDir = join(repoRoot, ".github/workflows")
  const workflowFiles = (): string[] =>
    readdirSync(workflowDir)
      .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
      .sort()
  const readWorkflowFile = (name: string): string => readFileSync(join(workflowDir, name), "utf8")
  const PINNED_USES = /^\s*(?:- )?uses:\s*[\w./-]+@[0-9a-f]{40}\s+#\s+\S/
  const USES_KEY = /(?:^|[{,\s])["']?uses["']?\s*:/
  const TAG_REF = /[\w.-]+\/[\w./-]+@(?:v\d[\w.-]*|main|master)\b/

  it("every uses: in every .yml and .yaml workflow is a block-style <action>@<40-hex sha> followed by a trailing comment, and no tag-form action reference remains", () => {
    const offenders: string[] = []
    let examined = 0
    for (const file of workflowFiles()) {
      readWorkflowFile(file)
        .split("\n")
        .forEach((line, index) => {
          if (line.trimStart().startsWith("#")) return
          const code = line.replace(/\s+#.*$/, "")
          if (USES_KEY.test(code)) {
            examined += 1
            if (!PINNED_USES.test(line)) offenders.push(`${file}:${index + 1}: ${line.trim()}`)
          }
          if (TAG_REF.test(code)) offenders.push(`${file}:${index + 1}: tag-form action reference: ${line.trim()}`)
        })
    }
    assert.ok(examined > 0, "no uses: lines found under .github/workflows")
    assert.deepEqual(offenders, [])
  })
})
