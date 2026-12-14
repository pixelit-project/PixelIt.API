#!/usr/bin/env bash
# Prepare and tag a release locally. Publishing is a separate step.
set -euo pipefail

if [[ $# != 1 ]]; then
    echo "Usage: $0 VERSION" >&2
    exit 1
fi

release_tag=$1
cd "$(git rev-parse --show-toplevel)"
python3 .github/release_changelog.py prerelease "$release_tag" >/dev/null

if [[ -n "$(git status --porcelain)" ]]; then
    echo 'Commit or stash local changes before preparing a release.' >&2
    exit 1
fi
if git show-ref --verify --quiet "refs/tags/$release_tag"; then
    echo "Tag $release_tag already exists." >&2
    exit 1
fi

python3 .github/release_changelog.py prepare "$release_tag" --date "$(date -u +%F)"
npm version "$release_tag" --no-git-tag-version --ignore-scripts --allow-same-version
python3 .github/release_changelog.py verify-versions "$release_tag"

git add README.md package.json package-lock.json
if ! git diff --cached --quiet; then
    git commit -m "Prepare release $release_tag"
fi
git tag "$release_tag"
