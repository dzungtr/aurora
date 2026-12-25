# Agent guide

## Releasing

Manual; there is no CI. A release is the `linux/amd64` + `linux/arm64` image `ghcr.io/dzungtr/aurora`, a `vX.Y.Z` tag and a GitHub Release. The version lives only in `package.json`: use the one asked for, otherwise a patch bump. Versions up to 0.12.0 predate these steps and are complete.

Work in worktrees under `.worktrees/`.

1. On branch `chore/release-X.Y.Z` from fresh `origin/main`, change only `version` in `package.json`.
2. Test: `bun install --frozen-lockfile && bunx tsc --noEmit && bun test`. The `cli args` tests fail in the full suite (#126); confirm with `bun test ./cli.test.ts`.
3. Commit `chore(release): bump version to X.Y.Z`, open a PR, squash-merge it.
4. From the merge commit, build and push:
   ```sh
   docker buildx build --platform linux/amd64,linux/arm64 \
     -t ghcr.io/dzungtr/aurora:X.Y.Z -t ghcr.io/dzungtr/aurora:latest --push .
   ```
5. `git tag vX.Y.Z <merge-commit-sha> && git push origin vX.Y.Z`
6. `gh release create vX.Y.Z --verify-tag --title vX.Y.Z --generate-notes`

Verify: `docker buildx imagetools inspect ghcr.io/dzungtr/aurora:X.Y.Z` and `gh release view vX.Y.Z`.

Needs: `gh` authenticated, and `docker login ghcr.io` with a token that has `write:packages`.
