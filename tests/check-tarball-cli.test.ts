/**
 * End-to-end tests for the scripts/check-tarball.mjs CLI.
 *
 * Each test spawns the real script (which runs a real npm pack) and asserts
 * the gate actually executes: exit status 0 AND the OK line on stdout. The
 * symlinked-path run guards against the gate failing open (exiting 0 without
 * running) when invoked through a symlinked directory.
 *
 * Failure cases run the real CLI with cwd set to a temp copy of the package
 * (the CLI packs process.cwd()) that carries one violation, and assert exit 1,
 * the stderr diagnostics, and the absence of the OK line on stdout.
 *
 * Paths are derived from import.meta; temp dirs are removed after each test.
 */

import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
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

const cliPath = join(repoRoot, "scripts", "check-tarball.mjs")

function runCli(
  scriptPath: string,
  cwd: string = repoRoot
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [scriptPath], { cwd, encoding: "utf-8" })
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

// Temp copy of the package: the five shipped files from the repo root. The
// scripts block is dropped from the copied package.json so npm pack does not
// run the repo's prepare hook (its script is not part of the copy).
function makePackageCopy(): string {
  tempDir = mkdtempSync(join(tmpdir(), "check-tarball-pkg-"))
  for (const name of ["README.md", "LICENSE", "NOTICE", "src/index.ts"]) {
    mkdirSync(dirname(join(tempDir, name)), { recursive: true })
    copyFileSync(join(repoRoot, name), join(tempDir, name))
  }
  const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8"))
  delete manifest.scripts
  writeFileSync(join(tempDir, "package.json"), JSON.stringify(manifest))
  return tempDir
}

describe("check-tarball CLI fails closed on violations", () => {
  it("exits 1 with the unexpected-member diagnostic and no OK line", () => {
    const pkg = makePackageCopy()
    writeFileSync(join(pkg, "src", "extra.ts"), "export {}\n")
    const result = runCli(cliPath, pkg)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /tarball check FAILED/)
    assert.match(result.stderr, /UNEXPECTED TARBALL MEMBER: package\/src\/extra\.ts/)
    assert.doesNotMatch(result.stdout, /tarball check: OK/)
  })

  it("exits 1 with the secret-pattern diagnostic and no OK line", () => {
    const pkg = makePackageCopy()
    // Runtime-assembled so no secret-shaped literal is committed.
    const secret = ["-----BEGIN ", "RSA ", "PRIVATE KEY", "-----"].join("")
    writeFileSync(join(pkg, "src", "index.ts"), `export {}\n${secret}\n`)
    const result = runCli(cliPath, pkg)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /tarball check FAILED/)
    assert.match(result.stderr, /SECRET PATTERN \(private key block\) in tarball member: package\/src\/index\.ts/)
    assert.doesNotMatch(result.stdout, /tarball check: OK/)
  })
})
