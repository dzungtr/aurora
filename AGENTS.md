# Agent guide

## Releasing

CI (`.github/workflows/release.yml`): pushing a `vX.Y.Z` tag publishes; merges to `main` start nothing. A release is the `linux/amd64` + `linux/arm64` image `ghcr.io/dzungtr/aurora`, a `vX.Y.Z` tag and a GitHub Release. The version lives only in `package.json`: use the one asked for, otherwise a patch bump. Versions up to 0.12.0 predate these steps and are complete.

Work in worktrees under `.worktrees/`.

1. On branch `chore/release-X.Y.Z` from fresh `origin/main`, change only `version` in `package.json`.
2. Commit `chore(release): bump version to X.Y.Z`, open a PR, wait for checks, squash-merge it.
3. `git tag vX.Y.Z <merge-commit-sha> && git push origin vX.Y.Z`
4. CI tests, checks the tag matches `package.json` and is on `main`, builds and pushes the image as `X.Y.Z` and `latest`, then creates the GitHub Release. Watch with `gh run watch`. If publishing fails: `gh run rerun <run-id> --failed`.

Verify: `docker buildx imagetools inspect ghcr.io/dzungtr/aurora:X.Y.Z` and `gh release view vX.Y.Z`.

Needs: an authenticated `gh`; the `aurora` package grants this repository's Actions write access.
