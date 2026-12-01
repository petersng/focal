#!/usr/bin/env bash
# Fails when tracked files or commit messages in the range contain a denied term.
# Terms come from LEAK_DENYLIST (one per line, matched as whole words, any case), kept as a repo secret
# so the list itself never lands in the repo. Matches print only file:line or the commit, never the term.
# Usage: LEAK_DENYLIST=... check-denylist.sh <git rev range>
set -euo pipefail

range="${1:?usage: check-denylist.sh <rev range>}"

if [[ -z "${LEAK_DENYLIST:-}" ]]; then
  if [[ "${ALLOW_MISSING_DENYLIST:-}" == "true" ]]; then
    echo "::warning::LEAK_DENYLIST is not available (fork pull request), skipping the denylist check."
    exit 0
  fi
  echo "::error::LEAK_DENYLIST is not set."
  exit 1
fi

terms="$(mktemp)"
trap 'rm -f "$terms"' EXIT
printf '%s\n' "$LEAK_DENYLIST" | sed -e 's/\r$//' -e '/^[[:space:]]*$/d' >"$terms"

failed=0

if hits="$(git grep -n -I -i -w -F -f "$terms" | cut -d: -f1,2)"; then
  while IFS= read -r hit; do echo "::error::Denied term in $hit"; done <<<"$hits"
  failed=1
fi

while IFS= read -r sha; do
  if git log -1 --format='%an%n%cn%n%B' "$sha" | grep -q -i -w -F -f "$terms"; then
    echo "::error::Denied term in the message or names of commit $sha"
    failed=1
  fi
done < <(git rev-list "$range")

if ((failed)); then exit 1; fi
echo "No denied terms found."
