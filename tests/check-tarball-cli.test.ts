/**
 * End-to-end tests for the scripts/check-tarball.mjs CLI.
 *
 * Each test spawns the real script (which runs a real npm pack) and asserts
 * the gate actually executes: exit status 0 AND the OK line on stdout. The
 * symlinked-path run guards against the gate failing open (exiting 0 without
 * running) when invoked through a symlinked directory.
 *
 * Paths are derived from import.meta; temp dirs are removed after each test.
 */

import assert from "node:assert/strict"
import { mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const OK_LINE = /^tarball check: OK \(\d+ members/

let tempDir: string | undefined

afterEach(() => {
  if (tempDir !== undefined) {
    rmSync(tempDir, { recursive: true, force: true })
    tempDir = undefined
  }
})

function runCli(scriptPath: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [scriptPath], { cwd: repoRoot, encoding: "utf-8" })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe("check-tarball CLI executes the gate", () => {
  it("runs through the plain path and reports OK", () => {
    const result = runCli(join(repoRoot, "scripts", "check-tarball.mjs"))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, OK_LINE)
  })

  it("runs through a symlinked path to the repo root and reports OK", () => {
    tempDir = mkdtempSync(join(tmpdir(), "check-tarball-link-"))
    const link = join(tempDir, "repo-link")
    symlinkSync(repoRoot, link, "dir")
    const result = runCli(join(link, "scripts", "check-tarball.mjs"))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, OK_LINE)
  })
})
