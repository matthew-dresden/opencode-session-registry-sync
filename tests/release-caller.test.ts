/**
 * The Release workflow caller's shape: the kit's release automation as a
 * SHA-pinned reusable-workflow caller. Plain file assertions (no mocks, no
 * dependencies): each test reads the real committed files, so an unpinned
 * kit reference, a pin/input sha mismatch, a widened secret surface, a
 * push-triggered publish path or a resurrected per-repo release job fails
 * here.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const callerPath = join(repoRoot, ".github", "workflows", "release.yml")
const text = readFileSync(callerPath, "utf8")

// The kit pin and the restated input: the SAME full 40-hex sha, by literal.
const USES = /^    uses: matthew-dresden\/opencode-release-kit\/\.github\/workflows\/release\.yml@([0-9a-f]{40}) # v\S+ \(kit main @ [0-9a-f]+, AzDO #2962/m

describe("the Release workflow caller (the kit's release automation, SHA-pinned)", () => {
  it("calls the kit's release workflow at a pinned 40-hex sha with a version comment", () => {
    assert.match(text, USES, `unpinned or wrongly shaped kit reference in ${callerPath}`)
  })

  it("restates the kit pin as the kit-ref input (the two shas are equal by literal)", () => {
    const pinned = USES.exec(text)?.[1]
    assert.ok(pinned, "no kit pin to restate")
    assert.match(
      text,
      new RegExp(`^      kit-ref: ${pinned} # the same SHA the uses: line above pins$`, "m"),
      "the kit-ref input must be the same literal sha the uses: line pins - bump them together",
    )
  })

  it("passes only the named App secrets (never secrets: inherit)", () => {
    assert.match(text, /^      app-id: \$\{\{ secrets\.GH_APP_ID \}\}$/m)
    assert.match(text, /^      app-private-key: \$\{\{ secrets\.GH_APP_PRIVATE_KEY \}\}$/m)
    const named = [...text.matchAll(/^      (app-id|app-private-key):/gm)].map((m) => m[1])
    assert.deepEqual([...new Set(named)].sort(), ["app-id", "app-private-key"])
    assert.ok(!text.includes("secrets: inherit"), "secrets: inherit is banned")
  })

  it("triggers on push to main and workflow_dispatch, with permissions: {}", () => {
    assert.match(text, /^on:\n  push:\n    branches: \[main\]\n  workflow_dispatch:\n\npermissions: \{\}$/m)
  })

  it("the registry-publish path stays canary-gated: dispatch-only, never a push", () => {
    assert.match(text, /^    if: github\.event_name == 'workflow_dispatch' && vars\.REGISTRY_READY == 'true'$/m)
    assert.ok(!/publish:[\s\S]*?if: github\.event_name == 'push'/.test(text), "the publish job must never ride the push trigger")
  })

  it("the superseded per-repo release machinery is gone", () => {
    assert.equal(existsSync(join(repoRoot, ".github", "workflows", "tag-release.yml")), false, "tag-release.yml is replaced by the kit caller")
    const mainValidation = readFileSync(join(repoRoot, ".github", "workflows", "main-validation.yml"), "utf8")
    assert.ok(!/^  release-pr:/m.test(mainValidation), "main-validation.yml must not carry the release-pr job anymore")
    for (const superseded of [
      "ci/calculate_version.py",
      "ci/ci_calculate_version.py",
      "ci/generate_changelog.py",
      "ci/ci_generate_changelog.py",
      "ci/update_version_files.py",
      "ci/publish_release_branch.py",
    ]) {
      assert.equal(existsSync(join(repoRoot, superseded)), false, `${superseded} is superseded by the kit's release workflow`)
    }
  })
})

// Ported unchanged from the retired release-branch suite (AzDO #2962 moved the
// release pipeline into the shared kit; the YAML-safety guard is workflow-wide
// and stays): it scans every workflow's inline plain `run:` scalars, the
// silently-misparsed scalar class actionlint does not cover.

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
