// Tarball policy for opencode-session-registry-sync: the pure decision logic
// behind scripts/check-tarball.mjs (no I/O, no packing), kept in its own module
// so tests import it directly and the CLI needs no entry-point guard.
//
//   ALLOWED_MEMBERS (single source of truth): package.json, README.md,
//   LICENSE, NOTICE, src/index.ts. Every one is REQUIRED, and any member
//   outside the list is a violation (new files, new directories, dist/,
//   tests/, scripts/, dotfiles, extra *.md, lockfiles: all rejected until
//   added to ALLOWED_MEMBERS deliberately).
//   FORBIDDEN content: private key blocks, cloud API token shapes, and
//   key=value secret assignments, scanned in every member (no member is
//   skipped). A NUL byte in an allowlisted member is a violation of its own
//   (BINARY CONTENT IN ALLOWLISTED MEMBER) and never exempts the member from
//   the scan.

const TARBALL_ROOT = "package/";

export const ALLOWED_MEMBERS = ["package.json", "README.md", "LICENSE", "NOTICE", "src/index.ts"];

export const SECRET_PATTERNS = [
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

// Pure decision logic. entries: RAW tarball member names as listed by tar (each
// prefixed with "package/"; never trimmed, filtered, or case-folded, so a name
// with a trailing space, a tab, a trailing slash, or different case is simply
// not an allowlist match). Member names in messages are JSON-quoted so odd
// characters are visible. readMember(entry) returns the member's text.
// Returns the list of violation strings (empty when the tarball is clean).
export function evaluateTarballMembers(entries, readMember) {
  const violations = [];

  const allowed = new Set(ALLOWED_MEMBERS.map((name) => TARBALL_ROOT + name));
  for (const entry of entries) {
    if (!allowed.has(entry)) {
      violations.push(
        `UNEXPECTED TARBALL MEMBER: ${JSON.stringify(entry)} (not in the allowlist; add it deliberately to ALLOWED_MEMBERS if it must ship)`
      );
    }
  }

  const present = new Set(entries);
  for (const name of ALLOWED_MEMBERS) {
    if (!present.has(TARBALL_ROOT + name)) {
      violations.push(`MISSING REQUIRED FILE: ${name}`);
    }
  }

  // Content leak scan on EVERY member. Every allowlisted member is text, so a
  // NUL byte is itself a violation (it must not hide content from the scan),
  // and the pattern scan still runs over the full decoded string.
  for (const entry of entries) {
    const content = readMember(entry);
    if (allowed.has(entry) && content.includes("\u0000")) {
      violations.push(`BINARY CONTENT IN ALLOWLISTED MEMBER: ${JSON.stringify(entry)}`);
    }
    for (const { name, re } of SECRET_PATTERNS) {
      if (re.test(content)) {
        violations.push(`SECRET PATTERN (${name}) in tarball member: ${JSON.stringify(entry)}`);
      }
    }
  }

  return violations;
}
