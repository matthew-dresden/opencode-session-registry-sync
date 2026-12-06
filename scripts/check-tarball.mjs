#!/usr/bin/env node
// Tarball leak gates for opencode-session-registry-sync.
//
// Packs the package (npm pack), then asserts the tarball matches an explicit
// member ALLOWLIST and contains no secret material:
//   ALLOWED_MEMBERS (single source of truth): package.json, README.md,
//   LICENSE, NOTICE, src/index.ts. Every one is REQUIRED, and any member
//   outside the list is a violation (new files, new directories, dist/,
//   tests/, scripts/, dotfiles, extra *.md, lockfiles: all rejected until
//   added to ALLOWED_MEMBERS deliberately).
//   FORBIDDEN content: private key blocks, cloud API token shapes, and
//   key=value secret assignments in text files.
//
// The decision logic is the exported pure function evaluateTarballMembers so
// tests can exercise it without packing; main() runs only when this file is
// executed directly.
//
// Usage: node scripts/check-tarball.mjs
// Exit 0 on success; exit 1 with all violations listed on failure.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TARBALL_ROOT = "package/";

export const ALLOWED_MEMBERS = ["package.json", "README.md", "LICENSE", "NOTICE", "src/index.ts"];

const SECRET_PATTERNS = [
  { name: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "OpenAI-style key", re: /\bsk-[A-Za-z0-9]{20,}\b/ },
  {
    name: "key=value secret assignment",
    // multiline flag: the anchor must match on every line of a member, not
    // only the first (secrets appended mid-file would otherwise be missed).
    re: /^\s*(?:api[_-]?key|apikey|secret|password|passwd|token|auth[_-]?token|access[_-]?token)\s*[:=]\s*["'][^"']{8,}["']/im,
  },
];

// Pure decision logic. entries: tarball member paths as listed by tar (each
// prefixed with "package/"). readMember(entry) returns the member's text.
// Returns the list of violation strings (empty when the tarball is clean).
export function evaluateTarballMembers(entries, readMember) {
  const violations = [];

  const allowed = new Set(ALLOWED_MEMBERS.map((name) => TARBALL_ROOT + name));
  for (const entry of entries) {
    if (!allowed.has(entry)) {
      violations.push(
        `UNEXPECTED TARBALL MEMBER: ${entry} (not in the allowlist; add it deliberately to ALLOWED_MEMBERS if it must ship)`
      );
    }
  }

  const present = new Set(entries);
  for (const name of ALLOWED_MEMBERS) {
    if (!present.has(TARBALL_ROOT + name)) {
      violations.push(`MISSING REQUIRED FILE: ${name}`);
    }
  }

  // Content leak scan on text members.
  for (const entry of entries) {
    const content = readMember(entry);
    if (content.includes("\u0000")) {
      continue; // binary member, pattern scan not meaningful
    }
    for (const { name, re } of SECRET_PATTERNS) {
      if (re.test(content)) {
        violations.push(`SECRET PATTERN (${name}) in tarball member: ${entry}`);
      }
    }
  }

  return violations;
}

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

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
