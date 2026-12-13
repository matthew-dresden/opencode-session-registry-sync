#!/bin/sh
# Stage 1 of .githooks/pre-push: the pre-push secret scan, scoped to what the
# push adds (AzDO 2982, owner approved 2026-12-08): only the commits the push
# transfers, against the reviewed gate config (.gitleaks.toml), with --redact.
# The full-history scan stays in CI (.github/workflows/security.yml), so a
# missing local hook cannot skip the gate; range scoping here means unrelated
# tags and branches already carried by a shared clone no longer block a push.
#
# Reads git's pre-push stdin: "<local_ref> <local_sha> <remote_ref>
# <remote_sha>" per ref update. Deletions (an all-zeros local sha) transfer
# no content and are skipped.
#
# The scan range is the union over the pushed refs of what each transfers:
#   - an update (a known remote sha): the commits the push transfers for this
#     ref - the pushed sha minus the remote's sha - so commits already on the
#     remote are not rescanned and off-range history (an unrelated tag in a
#     shared clone) is out of scope;
#   - a creation (an all-zeros or unknown remote sha): the commits reachable
#     from the pushed sha minus the remote-tracking refs, i.e. everything the
#     remote provably already has; unrelated local tags and branches that are
#     not ancestors of the pushed tip are out of range anyway.
#
# Note: --no-merges means a secret authored only inside a merge commit's
# conflict resolution is not hook-scanned; CI's full-history scan (no
# --no-merges) is the backstop, as with gitleaks practice generally.
set -eu

top="$(git rev-parse --show-toplevel)"

GITLEAKS="$(command -v gitleaks || true)"
if [ -z "$GITLEAKS" ]; then
  if [ -x "$HOME/.local/bin/gitleaks" ]; then
    GITLEAKS="$HOME/.local/bin/gitleaks"
  else
    echo "ERROR: gitleaks not found on PATH or at \$HOME/.local/bin/gitleaks." >&2
    echo "Install gitleaks 8.30.1 from https://github.com/gitleaks/gitleaks/releases," >&2
    echo "then re-run the push." >&2
    exit 1
  fi
fi

if [ ! -f "$top/.gitleaks.toml" ]; then
  echo "ERROR: required gate config is missing: $top/.gitleaks.toml" >&2
  echo "scan-push-range refuses to scan without the reviewed gate config." >&2
  exit 1
fi

push_input=$(cat)
# Nothing is pushed: nothing to scan.
[ -n "$push_input" ] || exit 0

tips=""
while read -r local_ref local_sha remote_ref remote_sha; do
  # A deletion (all-zeros local sha) transfers no content: nothing to scan.
  case "$local_sha" in
    "" | *[!0]*) ;;
    *) continue ;;
  esac
  case "$local_sha" in
    "" | *[!0-9a-f]*)
      echo "scan-push-range: malformed pre-push line: $local_ref $local_sha $remote_ref $remote_sha" >&2
      exit 1
      ;;
  esac
  case "$remote_sha" in
    "" | *[!0-9a-f]*)
      echo "scan-push-range: malformed pre-push line: $local_ref $local_sha $remote_ref $remote_sha" >&2
      exit 1
      ;;
  esac
  tips="$tips $local_sha"
done <<EOF
$push_input
EOF

# Nothing is pushed (or every update is a deletion): nothing to scan.
[ -n "$tips" ] || exit 0

exclusions=""
while read -r local_ref local_sha remote_ref remote_sha; do
  case "$local_sha" in
    "" | *[!0]*) ;;
    *) continue ;;
  esac
  if [ -n "$remote_sha" ] && git cat-file -e "$remote_sha" 2>/dev/null; then
    # Update: everything the remote already has for this ref is out of scope.
    # Exclusions are normalized to resolved shas so nothing refname-shaped
    # can splice option text into the log arguments.
    exclusions="$exclusions $(git rev-parse --verify "${remote_sha}^{commit}")"
  else
    # Creation (or an unknown remote base): exclude only the remote-tracking
    # refs - content the remote provably already has. A local tag marking the
    # pushed tip must not mask the tip's ancestry out of the scan.
    for ref in $(git for-each-ref --format='%(refname)' refs/remotes/); do
      exclusions="$exclusions $(git rev-parse --verify "${ref}^{commit}")"
    done
  fi
done <<EOF
$push_input
EOF

log_opts="--no-merges"
for sha in $tips; do
  log_opts="$log_opts $sha"
done
# One --not for the whole exclusion list: git's --not is a toggle, so a
# per-exclusion --not would flip every second exclusion back into the scan.
if [ -n "$exclusions" ]; then
  log_opts="$log_opts --not"
  for sha in $exclusions; do
    log_opts="$log_opts $sha"
  done
fi

exec "$GITLEAKS" detect --source "$top" --config "$top/.gitleaks.toml" --redact --verbose --log-opts="$log_opts"
