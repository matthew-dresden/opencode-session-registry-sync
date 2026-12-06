#!/usr/bin/env node
// Tarball leak gate CLI for opencode-session-registry-sync.
//
// Packs the package (npm pack), then asserts the tarball matches the member
// allowlist and contains no secret material. The policy (ALLOWED_MEMBERS,
// secret patterns, evaluateTarballMembers) lives in scripts/tarball-policy.mjs;
// this file only packs, lists, and reports. main() runs unconditionally: there
// is deliberately no entry-point guard, so the gate cannot fail open when the
// script is invoked through a symlinked path.
//
// Usage: node scripts/check-tarball.mjs
// Exit 0 on success; exit 1 with all violations listed on failure.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateTarballMembers } from "./tarball-policy.mjs";

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { encoding: "utf-8", ...opts });
  if (result.status !== 0) {
    process.stderr.write(
      `FATAL: ${cmd} ${args.join(" ")} failed (exit ${result.status})\n${result.stderr ?? ""}\n`
    );
    process.exit(1);
  }
  return result;
}

function main() {
  const workdir = mkdtempSync(join(tmpdir(), "session-registry-sync-tarball-"));
  try {
    run("npm", ["pack", "--pack-destination", workdir], {
      cwd: process.cwd(),
    });
    // Locate the produced tarball directly in the pack destination rather
    // than parsing npm's human-readable stdout.
    const produced = readdirSync(workdir).filter((name) => name.endsWith(".tgz"));
    if (produced.length !== 1) {
      process.stderr.write(
        `FATAL: expected exactly one tarball in ${workdir}, found: ${JSON.stringify(produced)}\n`
      );
      process.exit(1);
    }
    const packed = join(workdir, produced[0]);

    const listing = run("tar", ["-tzf", packed]).stdout;
    const entries = listing
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.endsWith("/"));

    const violations = evaluateTarballMembers(entries, (entry) =>
      run("tar", ["-xzOf", packed, entry], { maxBuffer: 32 * 1024 * 1024 }).stdout
    );

    if (violations.length > 0) {
      process.stderr.write(`tarball check FAILED with ${violations.length} violation(s):\n`);
      for (const violation of violations) {
        process.stderr.write(`  - ${violation}\n`);
      }
      process.exit(1);
    }

    process.stdout.write(
      `tarball check: OK (${entries.length} members, src/index.ts shipped, no leaks)\n`
    );
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

main();
