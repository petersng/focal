#!/usr/bin/env bash
# Fails when a commit in the range has an author or committer email that is not a GitHub noreply address.
# Usage: check-identity.sh <git rev range>, for example origin/main..HEAD, or HEAD for the whole history.
set -euo pipefail

range="${1:?usage: check-identity.sh <rev range>}"
failed=0

while IFS=$'\t' read -r sha author committer; do
  for field in author committer; do
    email="${!field}"
    if [[ "$email" != *@users.noreply.github.com && "$email" != noreply@github.com ]]; then
      echo "::error::Commit $sha: the $field email is not a GitHub noreply address."
      failed=1
    fi
  done
done < <(git log --format=$'%H\t%ae\t%ce' "$range")

if ((failed)); then
  echo "Use your GitHub noreply email: git config user.email <id>+<login>@users.noreply.github.com"
  exit 1
fi
echo "Commit identities OK."
