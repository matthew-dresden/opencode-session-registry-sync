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
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { afterEach, describe, it } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const OK_LINE = /^tarball check: OK \(\d+ members/

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const cliPath = join(repoRoot, "scripts", "check-tarball.mjs")

function runCli(
  scriptPath: string,
  cwd: string = repoRoot,
  env: NodeJS.ProcessEnv = process.env
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [scriptPath], { cwd, env, encoding: "utf-8" })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe("check-tarball CLI executes the gate", () => {
  it("runs through the plain path and reports OK", () => {
    const result = runCli(cliPath)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, OK_LINE)
  })

  it("runs through a symlinked path to the repo root and reports OK", () => {
    const link = join(makeTempDir("check-tarball-link-"), "repo-link")
    symlinkSync(repoRoot, link, "dir")
    const result = runCli(join(link, "scripts", "check-tarball.mjs"))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, OK_LINE)
  })
})

// Temp copy of the package: the five shipped files from the repo root. The
// scripts block is dropped from the copied package.json so npm pack does not
// run the repo's prepare hook (its script is not part of the copy).
function makePackageCopy(mutateManifest: (manifest: Record<string, unknown>) => void = () => {}): string {
  const tempDir = makeTempDir("check-tarball-pkg-")
  for (const name of ["README.md", "LICENSE", "NOTICE", "src/index.ts"]) {
    mkdirSync(dirname(join(tempDir, name)), { recursive: true })
    copyFileSync(join(repoRoot, name), join(tempDir, name))
  }
  const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8"))
  delete manifest.scripts
  mutateManifest(manifest)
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
    assert.match(result.stderr, /UNEXPECTED TARBALL MEMBER: "package\/src\/extra\.ts"/)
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
    assert.match(result.stderr, /SECRET PATTERN \(private key block\) in tarball member: "package\/src\/index\.ts"/)
    assert.doesNotMatch(result.stdout, /tarball check: OK/)
  })
})

// The CLI makes a private pack dir under os.tmpdir() (honors TMPDIR). Pointing
// TMPDIR at a fresh private dir makes the pack dir observable without
// hard-coding any path: after the run it must be gone on every outcome.
const PACK_DIR_PREFIX = "session-registry-sync-tarball-"

describe("check-tarball CLI removes its temp pack dir", () => {
  const cases: { name: string; expectedStatus: number; prepare: (pkg: string) => void }[] = [
    { name: "success", expectedStatus: 0, prepare: () => {} },
    {
      name: "fatal (npm pack fails)",
      expectedStatus: 1,
      prepare: (pkg) => rmSync(join(pkg, "package.json")),
    },
    {
      name: "unexpected-member violation",
      expectedStatus: 1,
      prepare: (pkg) => writeFileSync(join(pkg, "src", "extra.ts"), "export {}\n"),
    },
    {
      name: "secret violation",
      expectedStatus: 1,
      prepare: (pkg) => {
        // Runtime-assembled so no secret-shaped literal is committed.
        const secret = ["-----BEGIN ", "RSA ", "PRIVATE KEY", "-----"].join("")
        writeFileSync(join(pkg, "src", "index.ts"), `export {}\n${secret}\n`)
      },
    },
  ]
  for (const { name, expectedStatus, prepare } of cases) {
    it(`leaves no ${PACK_DIR_PREFIX}* dir behind after a ${name} run`, () => {
      const pkg = makePackageCopy()
      prepare(pkg)
      const privateTmp = makeTempDir("check-tarball-tmp-")
      const result = runCli(cliPath, pkg, { ...process.env, TMPDIR: privateTmp })
      assert.equal(result.status, expectedStatus, result.stderr)
      const leaked = readdirSync(privateTmp).filter((entry) => entry.startsWith(PACK_DIR_PREFIX))
      assert.deepEqual(leaked, [])
    })
  }
})

// Runtime-assembled so no secret-shaped literal is committed.
const secretLine = (): string => ["-----BEGIN ", "RSA ", "PRIVATE KEY", "-----"].join("")

describe("check-tarball CLI rejects odd member names (raw, never normalized)", () => {
  const oddMembers = [
    { label: "trailing space", file: "src/index.ts ", quoted: '"package/src/index.ts "' },
    { label: "case-only variant", file: "src/Readme.md", quoted: '"package/src/Readme.md"' },
  ]
  for (const { label, file, quoted } of oddMembers) {
    it(`exits 1 naming the ${label} member ${quoted}, secret inside, no OK line`, () => {
      const pkg = makePackageCopy()
      writeFileSync(join(pkg, file), `export {}\n${secretLine()}\n`)
      const result = runCli(cliPath, pkg)
      assert.equal(result.status, 1, result.stdout)
      assert.match(result.stderr, /tarball check FAILED/)
      assert.ok(
        result.stderr.includes(`UNEXPECTED TARBALL MEMBER: ${quoted} (`),
        `stderr lacks the quoted raw name ${quoted}: ${result.stderr}`
      )
      assert.ok(
        result.stderr.includes(`SECRET PATTERN (private key block) in tarball member: ${quoted}`),
        `stderr lacks the secret finding for ${quoted}: ${result.stderr}`
      )
      assert.doesNotMatch(result.stdout, /tarball check: OK/)
    })
  }
})

describe("check-tarball CLI fatal paths", () => {
  it("npm pack failure: exit 1, FATAL line, remediation line, no OK line, pack dir removed", () => {
    const pkg = makePackageCopy()
    rmSync(join(pkg, "package.json"))
    const privateTmp = makeTempDir("check-tarball-tmp-")
    const result = runCli(cliPath, pkg, { ...process.env, TMPDIR: privateTmp })
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /FATAL: npm pack/)
    assert.match(result.stderr, /\[session-registry-sync\] remediation:/)
    assert.doesNotMatch(result.stdout, /tarball check: OK/)
    assert.deepEqual(readdirSync(privateTmp).filter((entry) => entry.startsWith(PACK_DIR_PREFIX)), [])
  })

  it("more than one tarball in the pack dir: exit 1, exactly-one FATAL, pack dir removed", () => {
    // A prepack hook drops a second .tgz into the CLI's private pack dir (found
    // by prefix under the private TMPDIR), so npm pack leaves two tarballs.
    const hook =
      "const fs=require('fs'),os=require('os'),p=require('path');" +
      `for(const d of fs.readdirSync(os.tmpdir()))if(d.startsWith('${PACK_DIR_PREFIX}'))` +
      "fs.writeFileSync(p.join(os.tmpdir(),d,'extra.tgz'),'x')"
    const pkg = makePackageCopy((manifest) => {
      manifest.scripts = { prepack: `node -e "${hook}"` }
    })
    const privateTmp = makeTempDir("check-tarball-tmp-")
    const result = runCli(cliPath, pkg, { ...process.env, TMPDIR: privateTmp })
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /produced 2 tarballs, expected exactly one/)
    assert.match(result.stderr, /\[session-registry-sync\] remediation:/)
    assert.doesNotMatch(result.stdout, /tarball check: OK/)
    assert.deepEqual(readdirSync(privateTmp).filter((entry) => entry.startsWith(PACK_DIR_PREFIX)), [])
  })
})

// tar-neutral pins for the listing and extraction fatal branches. A fake `tar`
// (a node script placed first on PATH of the child process; production code is
// untouched) prints the listing given in FAKE_TAR_LISTING for `-tzf` and fails
// every extraction, so the outcome is identical on bsdtar and GNU tar.
describe("check-tarball CLI fatal paths with a fake tar on PATH", () => {
  const FAKE_TAR = [
    "#!/usr/bin/env node",
    'const args = process.argv.slice(2)',
    'if (args[0] === "-tzf") {',
    '  process.stdout.write(process.env.FAKE_TAR_LISTING ?? "")',
    "  process.exit(0)",
    "}",
    'process.stderr.write("fake tar: extraction refused\\n")',
    "process.exit(1)",
    "",
  ].join("\n")

  function runWithFakeTar(listing: string): { status: number | null; stdout: string; stderr: string } {
    const fakeDir = makeTempDir("check-tarball-faketar-")
    const fakeTar = join(fakeDir, "tar")
    writeFileSync(fakeTar, FAKE_TAR)
    chmodSync(fakeTar, 0o755)
    const pkg = makePackageCopy()
    const env = {
      ...process.env,
      PATH: `${fakeDir}${delimiter}${process.env.PATH}`,
      FAKE_TAR_LISTING: listing,
    }
    return runCli(cliPath, pkg, env)
  }

  const cases = [
    {
      name: "tar cannot extract a listed member",
      listing: "package/package.json\n",
      message: /FATAL: tar -xzOf .* package\/package\.json failed \(exit 1\)/,
    },
    {
      name: "the listing has an empty member name",
      listing: "package/package.json\n\npackage/README.md\n",
      message: /FATAL: tar -tzf .* listing contains an empty member name/,
    },
    {
      name: "the listing does not end with a newline",
      listing: "package/package.json",
      message: /FATAL: tar -tzf .* listing does not end with a newline/,
    },
  ]
  for (const { name, listing, message } of cases) {
    it(`exits 1 with a FATAL diagnostic when ${name}`, () => {
      const result = runWithFakeTar(listing)
      assert.equal(result.status, 1, result.stdout)
      assert.match(result.stderr, message)
      assert.match(result.stderr, /\[session-registry-sync\] remediation:/)
      assert.doesNotMatch(result.stdout, /tarball check: OK/)
    })
  }
})
