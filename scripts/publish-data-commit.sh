#!/bin/sh
# Publish the single collector commit already made by its workflow.
set -eu
base=$(git rev-parse HEAD^)
for attempt in 1 2 3; do
  git fetch --no-tags origin refs/heads/main
  latest=$(git rev-parse FETCH_HEAD)
  if [ "$attempt" -gt 1 ] && [ "$latest" = "$base" ]; then
    echo 'Push failed without a concurrent update to main.' >&2
    exit 1
  fi
  if ! git merge-base --is-ancestor "$base" "$latest"; then
    echo 'Remote main was rewritten. Review the collected commit before publishing.' >&2
    exit 1
  fi
  git rebase "$latest"
  if git push origin HEAD:refs/heads/main; then
    exit 0
  fi
  base=$latest
done
echo 'Could not publish the collected commit after three attempts.' >&2
exit 1
