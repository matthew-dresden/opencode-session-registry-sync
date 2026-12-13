/**
 * Automerge verdict-gate tests: scripts/automerge-gate.mjs refuses a
 * stale-head verdict marker and accepts a current-head one, and the
 * Automerge workflow carries the hardened arming flow.
 *
 * The module is exercised through an injected fetch seam (no network, no
 * sleeps): a fake api.github.com answers the pull-request read and the
 * comment pages from fixtures. The workflow assertions read the committed
 * .github/workflows/automerge.yml, so a softened gate fails here with a
 * clear message.
 *
 * Covered behaviors:
 *   (a) accepts a marker comment carrying the marker string and the current head
 *   (b) refuses a marker recorded against a superseded head (marker-head-mismatch)
 *   (c) refuses an absent marker and names undeclared writers (no-verdict-marker)
 *   (d) the writer's LATEST marker comment wins, so an older marker never
 *       satisfies a newer head
 *   (e) closed/merged/draft pull requests are typed pr-state refusals
 *   (f) empty marker/writer/token and a non-numeric PR number are typed inputs refusals
 *   (g) the token is never echoed in any refusal
 *   (h) comment pagination walks short pages and refuses at the page cap
 *   (i) API failures are typed api refusals
 *   (j) workflow shape: triggers, gate env (marker constant, writer variable),
 *       disarm on refusal, unchanged --auto --squash enablement
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

import { AutomergeGateError, findVerdictMarker, runAutomergeGate } from "../scripts/automerge-gate.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const workflowPath = join(repoRoot, ".github/workflows/automerge.yml")

const MARKER = "VERDICT-PANEL: APPROVED"
const WRITER = "judge-panel[bot]"
const TOKEN = "AMG_TOKEN_VALUE_NEVER_ECHO_9f41"
const HEAD = "d55e3ce1a2b3c4d5e6f708192a3b4c5d6e7f8091"
const OLD_HEAD = "2b29861f0e1d2c3b4a5968778695a4b3c2d1e0f0"
const PR_NUMBER = 7

/** A comment fixture: `user.login` plus the raw body. */
const comment = (login: string, body: string) => ({ user: { login }, body })

/** The pull-request fixture the fake API answers for /pulls/7. */
const pullFixture = (overrides: Record<string, unknown> = {}) => ({
  number: PR_NUMBER,
  state: "open",
  merged_at: null,
  draft: false,
  node_id: "PR_kwDOfakeNodeId",
  head: { sha: HEAD },
  ...overrides,
})

/** A JSON response object shaped like the fetch Response the module consumes. */
const jsonResponse = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as any

/** A non-JSON response object: `json()` rejects like a corrupted body would. */
const brokenJsonResponse = (status: number) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new SyntaxError("Unexpected token in JSON")
    },
  }) as any

interface GateFixtures {
  pull?: Record<string, unknown>
  commentPages?: Array<Array<Record<string, unknown>>>
  failPaths?: string[]
  rawResponses?: Record<string, any>
}

/**
 * A fake fetch over a fixture repository: the pull request and the comment
 * pages (indexed from page 1) are the only answered routes; every other path
 * answers 404, and every `failPath` answers 403 like a permission problem.
 */
const makeFetch = ({ pull = pullFixture(), commentPages = [], failPaths = [], rawResponses = {} }: GateFixtures) => {
  const calls: string[] = []
  const fetchImpl = async (url: string | URL): Promise<any> => {
    const urlText = String(url)
    calls.push(urlText)
    const path = urlText.replace(/^https:\/\/api\.github\.com\/repos\/owner\/repo/, "")
    if (rawResponses[path] !== undefined) return rawResponses[path]
    if (failPaths.includes(path)) return jsonResponse(403, { message: "Forbidden" })
    if (path === `/pulls/${PR_NUMBER}`) return jsonResponse(200, pull)
    if (path.startsWith(`/issues/${PR_NUMBER}/comments`)) {
      const page = Number(new URL(urlText).searchParams.get("page") ?? "1")
      return jsonResponse(200, commentPages[page - 1] ?? [])
    }
    return jsonResponse(404, { message: "Not Found" })
  }
  return { calls, fetchImpl }
}

const runGate = async (fixtures: GateFixtures = {}, overrides: Record<string, unknown> = {}) => {
  const { fetchImpl } = makeFetch(fixtures)
  return runAutomergeGate({
    repo: "owner/repo",
    pr: PR_NUMBER,
    marker: MARKER,
    writer: WRITER,
    token: TOKEN,
    fetchImpl,
    ...overrides,
  })
}

/** The error a gate run rejects with, failing the test when it resolves. */
const gateRejection = async (fixtures: GateFixtures, overrides: Record<string, unknown> = {}) => {
  try {
    await runGate(fixtures, overrides)
  } catch (error) {
    assert.ok(error instanceof AutomergeGateError, `expected a typed AutomergeGateError, got: ${error}`)
    return error as AutomergeGateError
  }
  return assert.fail("expected the gate to refuse, but it passed")
}

/** Workflow text with comment lines stripped, so assertions cannot pass on a comment. */
const workflowCode = () =>
  readFileSync(workflowPath, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n")

describe("findVerdictMarker picks the declared writer's LATEST marker comment", () => {
  it("returns the last matching comment by the writer and skips every other login", () => {
    const comments = [
      comment(WRITER, `${MARKER} old`),
      comment("someone-else", `${MARKER} decoy`),
      comment(WRITER, `${MARKER} newest`),
    ]
    assert.deepEqual(findVerdictMarker(comments, MARKER, WRITER), { body: `${MARKER} newest`, isFromWriter: true })
  })

  it("returns null when the writer posted no marker", () => {
    assert.equal(findVerdictMarker([comment("someone-else", MARKER)], MARKER, WRITER), null)
    assert.equal(findVerdictMarker([], MARKER, WRITER), null)
  })
})

describe("runAutomergeGate accepts a current-head verdict", () => {
  it("passes when the writer's marker carries the marker string and the current head", async () => {
    const result = await runGate({
      commentPages: [[comment(WRITER, `${MARKER}\nHead sha: ${HEAD}`)]],
    })
    assert.equal(result.head, HEAD)
    assert.equal(result.attestedSha, HEAD)
  })

  it("reads the pull request and the comments through the API", async () => {
    const { calls, fetchImpl } = makeFetch({ commentPages: [[comment(WRITER, `${MARKER} ${HEAD}`)]] })
    await runAutomergeGate({ repo: "owner/repo", pr: PR_NUMBER, marker: MARKER, writer: WRITER, token: TOKEN, fetchImpl })
    assert.ok(calls.some((call) => call.endsWith(`/pulls/${PR_NUMBER}`)), `no pull-request read in ${calls}`)
    assert.ok(calls.some((call) => call.includes(`/issues/${PR_NUMBER}/comments`)), `no comment read in ${calls}`)
  })

  it("walks comment pages until a short page", async () => {
    const page = (n: number): Array<Record<string, unknown>> =>
      Array.from({ length: n }, (_unused, index) => comment(`user-${index}`, "not a marker"))
    const pages = [page(100), page(100), [comment(WRITER, `${MARKER} ${HEAD}`)]]
    const result = await runGate({ commentPages: pages })
    assert.equal(result.head, HEAD)
  })

  it("prefers the latest marker when an earlier one attests an older head", async () => {
    const fillers = Array.from({ length: 100 }, (_unused, index) => comment(`user-${index}`, "not a marker"))
    const pages = [
      [...fillers, comment(WRITER, `${MARKER} ${OLD_HEAD}`)],
      [comment(WRITER, `${MARKER} ${HEAD}`)],
    ]
    const result = await runGate({ commentPages: pages })
    assert.equal(result.attestedSha, HEAD)
  })
})

describe("runAutomergeGate refuses a stale-head verdict (the superseded-head finding)", () => {
  it("refuses with marker-head-mismatch when the marker attests a head that is not current", async () => {
    const error = await gateRejection(
      { commentPages: [[comment(WRITER, `${MARKER}\nHead sha: ${OLD_HEAD}`)]] },
    )
    assert.equal(error.component, "marker-head-mismatch")
    assert.match(error.message, /not the current head/)
    assert.match(error.message, /remediation=/)
    assert.match(error.message, new RegExp(OLD_HEAD.slice(0, 12)))
  })

  it("refuses when the marker body carries no 40-hex sha at all", async () => {
    const error = await gateRejection({
      commentPages: [[comment(WRITER, `${MARKER} (short sha only: ${HEAD.slice(0, 12)})`)]],
    })
    assert.equal(error.component, "marker-head-mismatch")
  })

  it("refuses when the newest marker attests an old head, even though an older one was current", async () => {
    const fillers = Array.from({ length: 100 }, (_unused, index) => comment(`user-${index}`, "not a marker"))
    const pages = [
      [...fillers, comment(WRITER, `${MARKER} ${HEAD}`)],
      [comment(WRITER, `${MARKER} ${OLD_HEAD}`)],
    ]
    const error = await gateRejection({ commentPages: pages })
    assert.equal(error.component, "marker-head-mismatch")
  })
})

describe("runAutomergeGate refuses an absent verdict", () => {
  it("refuses with no-verdict-marker when the writer posted nothing", async () => {
    const error = await gateRejection({
      commentPages: [[comment("someone-else", `${MARKER} ${HEAD}`)]],
    })
    assert.equal(error.component, "no-verdict-marker")
    assert.match(error.message, /someone-else/)
    assert.match(error.message, /do not count/)
  })

  it("refuses with no-verdict-marker when there are no comments at all", async () => {
    const error = await gateRejection({ commentPages: [[]] })
    assert.equal(error.component, "no-verdict-marker")
  })
})

describe("runAutomergeGate refuses pull requests that are past or not at the gate", () => {
  it("refuses a closed pull request", async () => {
    const error = await gateRejection({ pull: pullFixture({ state: "closed" }) }, {})
    assert.equal(error.component, "pr-state")
  })

  it("refuses a merged pull request", async () => {
    const error = await gateRejection({ pull: pullFixture({ state: "closed", merged_at: "2026-12-13T00:52:11Z" }) }, {})
    assert.equal(error.component, "pr-state")
  })

  it("refuses a draft pull request", async () => {
    const error = await gateRejection({ pull: pullFixture({ draft: true }) }, {})
    assert.equal(error.component, "pr-state")
  })
})

describe("runAutomergeGate validates its inputs with typed refusals", () => {
  const fixtures: GateFixtures = { commentPages: [[comment(WRITER, `${MARKER} ${HEAD}`)]] }

  const refusesInputs = async (overrides: Record<string, unknown>, needle: string) => {
    const error = await gateRejection(fixtures, overrides)
    assert.equal(error.component, "inputs", `expected inputs refusal, got: ${error.message}`)
    assert.match(error.message, new RegExp(needle))
  }

  it("refuses an empty marker", () => refusesInputs({ marker: "" }, /marker/))
  it("refuses an empty writer (the undeclared registry fails closed)", () => refusesInputs({ writer: "" }, /writer/))
  it("refuses an empty token", () => refusesInputs({ token: "" }, /token/))
  it("refuses a non-numeric pull request number", () => refusesInputs({ pr: "seven" }, /number/))
  it("refuses an empty repository", () => refusesInputs({ repo: "" }, /repo/))
})

describe("runAutomergeGate never echoes the token", () => {
  it("the stale-head refusal carries no token", async () => {
    const error = await gateRejection({
      commentPages: [[comment(WRITER, `${MARKER} ${OLD_HEAD}`)]],
    }, {})
    assert.ok(!error.message.includes(TOKEN))
  })

  it("an API failure refusal carries no token", async () => {
    const error = await gateRejection({ failPaths: [`/pulls/${PR_NUMBER}`] }, {})
    assert.equal(error.component, "api")
    assert.ok(!error.message.includes(TOKEN))
  })
})

describe("runAutomergeGate surfaces API failures as typed api refusals", () => {
  it("a failing pull-request read is a typed api refusal naming the status", async () => {
    const error = await gateRejection({ failPaths: [`/pulls/${PR_NUMBER}`] }, {})
    assert.equal(error.component, "api")
    assert.match(error.message, /403/)
  })

  it("an unparseable body is a typed api refusal", async () => {
    const error = await gateRejection({
      rawResponses: { [`/pulls/${PR_NUMBER}`]: brokenJsonResponse(200) },
    }, {})
    assert.equal(error.component, "api")
    assert.match(error.message, /unparseable/)
  })

  it("a comment walk that never reaches a short page refuses at the page cap", async () => {
    const fullPage = (): Array<Record<string, unknown>> =>
      Array.from({ length: 100 }, (_unused, index) => comment(`user-${index}`, "not a marker"))
    const pages = Array.from({ length: 60 }, () => fullPage())
    const error = await gateRejection({ commentPages: pages }, {})
    assert.equal(error.component, "api")
    assert.match(error.message, /cap/)
  })

  it("a comment page that is not a list is a typed api refusal", async () => {
    const error = await gateRejection({
      rawResponses: { [`/issues/${PR_NUMBER}/comments?per_page=100&page=1`]: jsonResponse(200, { not: "a list" }) },
    }, {})
    assert.equal(error.component, "api")
    assert.match(error.message, /not a list/)
  })
})

describe("the Automerge workflow carries the hardened arming flow", () => {
  it("the workflow file exists", () => {
    assert.notEqual(workflowCode(), "")
  })

  it("never uses pull_request_target or workflow_run", () => {
    assert.doesNotMatch(workflowCode(), /pull_request_target|workflow_run/)
  })

  it("keeps the pull_request types and adds issue_comment created/edited", () => {
    const code = workflowCode()
    assert.match(code, /^ {2}pull_request:\n {4}types: \[opened, reopened, ready_for_review, synchronize\]$/m)
    assert.match(code, /^ {2}issue_comment:\n {4}types: \[created, edited\]$/m)
  })

  it("groups runs per pull request number with cancel-in-progress", () => {
    const code = workflowCode()
    assert.match(code, /^ {2}group: automerge-\$\{\{ github\.event\.pull_request\.number \|\| github\.event\.issue\.number \}\}$/m)
    assert.match(code, /^ {2}cancel-in-progress: true$/m)
  })

  it("checks out without persisting credentials", () => {
    const code = workflowCode()
    assert.match(code, /uses: actions\/checkout@/)
    assert.match(code, /persist-credentials: false/)
  })

  it("the gate step runs the committed gate script with the marker constant and the writer variable", () => {
    const code = workflowCode()
    assert.match(code, /AMG_MARKER: "VERDICT-PANEL: APPROVED"/)
    assert.match(code, /AMG_WRITER: \$\{\{ vars\.RELEASE_JUDGE_BOT_LOGIN \}\}/)
    assert.match(code, /run: node scripts\/automerge-gate\.mjs/)
    assert.match(code, /steps\.state\.outputs\.eligible == 'true'/)
  })

  it("the enablement is gated on the verdict passing and stays --auto --squash", () => {
    const code = workflowCode()
    assert.match(code, /gh pr merge --auto --squash/)
    assert.match(code, /steps\.gate\.outputs\.gate == 'pass'/)
    assert.match(code, /steps\.state\.outputs\.already_enabled == 'false'/)
  })

  it("a refusal disarms an armed auto-merge via disablePullRequestAutoMerge", () => {
    const code = workflowCode()
    assert.match(code, /disablePullRequestAutoMerge/)
    assert.match(code, /failure\(\)/)
    assert.match(code, /steps\.state\.outputs\.already_enabled == 'true'/)
  })

  it("eligibility is decided from the pull request state, not the event alone", () => {
    const code = workflowCode()
    assert.match(code, /--json state,isDraft,autoMergeRequest,id/)
    assert.match(code, /\(\.state == "OPEN"\) and \(\.isDraft == false\)/)
  })
})
