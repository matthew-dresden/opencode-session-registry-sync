/**
 * Tarball allowlist tests for scripts/tarball-policy.mjs.
 *
 * The pure decision function evaluateTarballMembers is imported directly from
 * the policy module, so no npm pack runs (the CLI is covered end to end in
 * check-tarball-cli.test.ts).
 *
 * Covered behaviors:
 *   (a) the exact allowlisted member set yields zero violations
 *   (b) any member outside the allowlist yields an UNEXPECTED TARBALL MEMBER
 *       violation naming the member (parameterized)
 *   (c) a missing required file yields MISSING REQUIRED FILE
 *   (d) secret-shaped member content still yields SECRET PATTERN
 */

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { ALLOWED_MEMBERS, SECRET_PATTERNS, evaluateTarballMembers } from "../scripts/tarball-policy.mjs"

const PREFIX = "package/"
const allowedEntries: string[] = (ALLOWED_MEMBERS as string[]).map((name) => PREFIX + name)

const cleanContent = (): string => "plain text member\n"

describe("evaluateTarballMembers allowlist", () => {
  it("passes the exact allowlisted member set with zero violations", () => {
    assert.ok(allowedEntries.length > 0)
    const violations: string[] = evaluateTarballMembers(allowedEntries, cleanContent)
    assert.deepEqual(violations, [])
  })

  const unexpected = [
    "package/src/extra.ts",
    "package/src/notes.txt",
    "package/EXTRA.txt",
    "package/newdir/file.js",
    "package/CHANGELOG.md",
    "package/dist/index.js",
  ]
  for (const member of unexpected) {
    it(`flags ${member} as an unexpected tarball member`, () => {
      const violations: string[] = evaluateTarballMembers([...allowedEntries, member], cleanContent)
      assert.deepEqual(violations, [
        `UNEXPECTED TARBALL MEMBER: ${JSON.stringify(member)} (not in the allowlist; add it deliberately to ALLOWED_MEMBERS if it must ship)`,
      ])
    })
  }

  it("reports a missing required file", () => {
    const entries = allowedEntries.filter((entry) => entry !== "package/NOTICE")
    const violations: string[] = evaluateTarballMembers(entries, cleanContent)
    assert.deepEqual(violations, ["MISSING REQUIRED FILE: NOTICE"])
  })

  // Names are compared raw: no trimming, no directory filtering, no case
  // folding. Anything that is not an exact allowlist match is unexpected, and
  // the violation shows the raw name JSON-quoted so odd characters are visible.
  const oddNames = [
    { label: "trailing space", name: "package/src/index.ts " },
    { label: "leading space", name: "package/ src/index.ts" },
    { label: "directory", name: "package/src/" },
    { label: "tab", name: "package/src/in\tdex.ts" },
    { label: "case-only variant", name: "package/readme.md" },
  ]
  for (const { label, name } of oddNames) {
    it(`flags the ${label} member ${JSON.stringify(name)} as unexpected with its raw quoted name`, () => {
      const violations: string[] = evaluateTarballMembers([...allowedEntries, name], cleanContent)
      assert.deepEqual(violations, [
        `UNEXPECTED TARBALL MEMBER: ${JSON.stringify(name)} (not in the allowlist; add it deliberately to ALLOWED_MEMBERS if it must ship)`,
      ])
    })
  }

  it("does not let a trailing-space name stand in for the allowlisted member", () => {
    const stray = "package/src/index.ts "
    const entries = [...allowedEntries.filter((entry) => entry !== "package/src/index.ts"), stray]
    const violations: string[] = evaluateTarballMembers(entries, cleanContent)
    assert.deepEqual(violations, [
      `UNEXPECTED TARBALL MEMBER: ${JSON.stringify(stray)} (not in the allowlist; add it deliberately to ALLOWED_MEMBERS if it must ship)`,
      "MISSING REQUIRED FILE: src/index.ts",
    ])
  })

  // Secret-shaped samples, one per SECRET_PATTERNS name. Every sample is
  // assembled at runtime from fragments so no secret-shaped literal is
  // committed. The key=value sample sits on a NON-first line to pin the
  // multiline anchor.
  const secretSamples: Record<string, string> = {
    "private key block": ["-----BEGIN ", "RSA ", "PRIVATE KEY", "-----"].join(""),
    "AWS access key id": ["AK", "IA", "ABCDEFGHIJKLMNOP"].join(""),
    "GitHub token": ["gh", "p_", "a".repeat(36)].join(""),
    "Slack token": ["xo", "xb-", "abcdefghij1234"].join(""),
    "OpenAI-style key": ["s", "k-", "a".repeat(24)].join(""),
    "key=value secret assignment": ["first = 1\n", "pass", "word", " = ", '"', "abcdefgh12", '"'].join(""),
  }

  it("has a secret sample for every exported SECRET_PATTERNS name", () => {
    const exported = (SECRET_PATTERNS as { name: string }[]).map((pattern) => pattern.name).sort()
    assert.deepEqual(Object.keys(secretSamples).sort(), exported)
  })

  for (const [patternName, sample] of Object.entries(secretSamples)) {
    it(`flags ${patternName} content in an allowlisted member`, () => {
      const leaking = "package/README.md"
      const violations: string[] = evaluateTarballMembers(allowedEntries, (entry: string) =>
        entry === leaking ? `intro\n${sample}\noutro\n` : cleanContent()
      )
      assert.deepEqual(violations, [`SECRET PATTERN (${patternName}) in tarball member: ${JSON.stringify(leaking)}`])
    })
  }

  it("flags a NUL byte as binary content AND still scans the member for secrets", () => {
    // Runtime-assembled so no secret-shaped literal is committed.
    const secret = ["-----BEGIN ", "RSA ", "PRIVATE KEY", "-----"].join("")
    const hiding = "package/src/index.ts"
    const violations: string[] = evaluateTarballMembers(allowedEntries, (entry: string) =>
      entry === hiding ? `export {}\n\u0000\n${secret}\n` : cleanContent()
    )
    assert.deepEqual(violations, [
      `BINARY CONTENT IN ALLOWLISTED MEMBER: ${JSON.stringify(hiding)}`,
      `SECRET PATTERN (private key block) in tarball member: ${JSON.stringify(hiding)}`,
    ])
  })
})
