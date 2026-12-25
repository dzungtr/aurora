# Releasing

## Method
CI: GitHub Actions (`.github/workflows/release.yml`). No release tooling. Pushing a `vX.Y.Z` tag publishes it; merges to `main` start nothing.

## Components
| Name | Path | Files carrying the version | Changelog | Tag format |
|---|---|---|---|---|
| aurora (container image `ghcr.io/dzungtr/aurora`) | `.` | `package.json` | GitHub Release notes, generated | `vX.Y.Z` |

## Version rule
The version given by whoever starts the release, otherwise a patch bump. One component, so every release includes it.

Versions up to and including 0.12.0 were published by hand before this method and are complete. Do not tag or rebuild them.

## Steps
1. In a worktree from fresh `origin/main`, on branch `chore/release-X.Y.Z`, set `version` in `package.json` and change nothing else.
2. `git commit -am "chore(release): bump version to X.Y.Z"`
3. `git push -u origin chore/release-X.Y.Z`
4. `gh pr create --title "chore(release): bump version to X.Y.Z" --body "Release X.Y.Z"`
5. `gh pr checks --watch`, then `gh pr merge --squash --delete-branch`
6. Tag the bump's merge commit: `git fetch origin && git tag vX.Y.Z <merge-commit-sha> && git push origin vX.Y.Z`
7. CI, on the tag push: typechecks and tests, checks the tag matches `package.json` and is on `main`, builds and pushes the `linux/amd64` and `linux/arm64` image as `X.Y.Z` and `latest`, then creates the GitHub Release. Watch with `gh run watch`.

If the publish job fails: `gh run rerun <run-id> --failed`.

## Verify
```sh
docker buildx imagetools inspect ghcr.io/dzungtr/aurora:X.Y.Z   # lists linux/amd64 and linux/arm64
gh release view vX.Y.Z
```

## Prerequisites
- The workflow's `GITHUB_TOKEN`, with `contents: write` and `packages: write`. No other secrets.
- The `aurora` container package grants this repository's Actions **write** access (package settings, "Manage Actions access").
- To release: an authenticated `gh`.
