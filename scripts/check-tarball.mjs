#!/usr/bin/env node
// Tarball leak gate CLI for opencode-session-registry-sync.
//
// Packs the package (npm pack), then asserts the tarball matches the member
// allowlist and contains no secret material. The policy (ALLOWED_MEMBERS,
// secret patterns, evaluateTarballMembers) lives in scripts/tarball-policy.mjs;
// this file only packs, lists, and reports. Failures never call process.exit
// inside main(): fatal conditions throw a typed error handled once at the top
// level and violations set process.exitCode, so the temp pack dir is always
// removed. main() runs unconditionally: there is deliberately no entry-point
// guard, so the gate cannot fail open when the script is invoked through a
// symlinked path.
//
// Usage: node scripts/check-tarball.mjs
// Exit 0 on success; exit 1 with all violations listed on failure.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateTarballMembers } from "./tarball-policy.mjs";

const COMPONENT = "session-registry-sync";

// Typed fatal error: names the component, the failing command/input, and a
// remediation. Thrown (never process.exit) so main()'s finally always removes
// the temp pack dir; the single top-level handler below reports it.
class TarballCheckError extends Error {
  constructor(input, detail, remediation) {
    super(`FATAL: ${input} ${detail}`);
    this.name = "TarballCheckError";
    this.component = COMPONENT;
    this.input = input;
    this.remediation = remediation;
  }
}

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { encoding: "utf-8", ...opts });
  if (result.status !== 0) {
    const spawnCode = result.error?.code ? `, ${result.error.code}` : "";
    throw new TarballCheckError(
      `${cmd} ${args.join(" ")}`,
      `failed (exit ${result.status}${spawnCode})\n${result.stderr ?? ""}`,
      `fix the command failure above and rerun \`node scripts/check-tarball.mjs\` from the package root`
    );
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
      throw new TarballCheckError(
        `npm pack --pack-destination ${workdir}`,
        `produced ${produced.length} tarballs, expected exactly one: ${JSON.stringify(produced)}`,
        "make sure `npm pack` emits a single tarball for this package, then rerun"
      );
    }
    const packed = join(workdir, produced[0]);

    // Raw member names: no trim, no filtering. Splitting on "\n" yields one
    // trailing empty element after the final newline; any other empty line is
    // a malformed listing and fatal. Directory members (trailing "/") are kept
    // and rejected by the policy because they are not allowlisted.
    const listing = run("tar", ["-tzf", packed]).stdout;
    const entries = listing.split("\n");
    if (entries.pop() !== "") {
      throw new TarballCheckError(
        `tar -tzf ${packed}`,
        "listing does not end with a newline",
        "inspect the tarball listing and rerun; the gate cannot trust a truncated listing"
      );
    }
    if (entries.includes("")) {
      throw new TarballCheckError(
        `tar -tzf ${packed}`,
        "listing contains an empty member name",
        "inspect the tarball listing and rerun; the gate cannot trust a malformed listing"
      );
    }

    // Every member is read by its raw name (tar fails loudly when it cannot
    // extract one, which run() turns into a fatal error); the count check
    // proves the scan covered every listed member.
    let scanned = 0;
    const violations = evaluateTarballMembers(entries, (entry) => {
      scanned += 1;
      return run("tar", ["-xzOf", packed, entry], { maxBuffer: 32 * 1024 * 1024 }).stdout;
    });
    if (scanned !== entries.length) {
      throw new TarballCheckError(
        `tar -tzf ${packed}`,
        `scanned ${scanned} of ${entries.length} listed members`,
        "the content scan must cover every listed member; fix the policy module and rerun"
      );
    }

    if (violations.length > 0) {
      process.stderr.write(`tarball check FAILED with ${violations.length} violation(s):\n`);
      for (const violation of violations) {
        process.stderr.write(`  - ${violation}\n`);
      }
      process.exitCode = 1;
      return;
    }

    process.stdout.write(
      `tarball check: OK (${entries.length} members, src/index.ts shipped, no leaks)\n`
    );
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
}

// Single top-level handler: runs after main()'s finally, so cleanup has
// already happened before the exit code is set. Unknown errors are not caught:
// they surface with a stack and a non-zero exit.
try {
  main();
} catch (error) {
  if (!(error instanceof TarballCheckError)) {
    throw error;
  }
  process.stderr.write(
    `${error.message}\n[${error.component}] remediation: ${error.remediation}\n`
  );
  process.exitCode = 1;
}
