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
import { ALLOWED_MEMBERS, evaluateTarballMembers } from "../scripts/tarball-policy.mjs"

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
        `UNEXPECTED TARBALL MEMBER: ${member} (not in the allowlist; add it deliberately to ALLOWED_MEMBERS if it must ship)`,
      ])
    })
  }

  it("reports a missing required file", () => {
    const entries = allowedEntries.filter((entry) => entry !== "package/NOTICE")
    const violations: string[] = evaluateTarballMembers(entries, cleanContent)
    assert.deepEqual(violations, ["MISSING REQUIRED FILE: NOTICE"])
  })

  it("still flags secret-shaped content in an allowlisted member", () => {
    // Built at runtime from fragments so no secret-shaped literal is committed.
    const secret = ["-----BEGIN ", "RSA ", "PRIVATE KEY", "-----"].join("")
    const leaking = "package/README.md"
    const violations: string[] = evaluateTarballMembers(allowedEntries, (entry: string) =>
      entry === leaking ? `intro\n${secret}\n` : cleanContent()
    )
    assert.deepEqual(violations, [`SECRET PATTERN (private key block) in tarball member: ${leaking}`])
  })
})
