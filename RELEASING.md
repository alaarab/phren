# Releasing phren to npm

GitHub Actions publishes `@phren/cli`, its version-locked companion
`@phren/agent`, and the independently versioned `@phren/code`. Each publish
includes signed provenance. [npm provenance documentation](https://docs.npmjs.com/generating-provenance-statements)

> `phren-vscode` (`packages/vscode`) is a VS Code extension, **not** an npm
> package — it ships to the VS Code Marketplace, not npm, and is not covered here.

## One-time trusted publishing setup

1. On npmjs.com, open **Settings → Trusted publishing** for each of
   `@phren/cli`, `@phren/agent`, and `@phren/code`. Choose **GitHub Actions**.
2. Enter `alaarab` for the organization or user, `phren` for the repository,
   and `release.yml` for the workflow filename. Leave the environment blank
   while the release job has no environment. In **Allowed actions**, enable
   direct publishing with `npm publish`.
3. Release tries GitHub Actions OIDC first. Until migration is complete,
   a missing login (ENEEDAUTH) retries with the repository secret `NPM_TOKEN`
   when set. Check each publish log for the fallback notice. A reused version verifies the install but does
   not exercise that package's publishing permission.
4. Only after owner confirmation and a successful OIDC release, remove the
   `NPM_TOKEN` repository secret and revoke the token on npmjs.com.

[npm trusted publishing documentation](https://docs.npmjs.com/trusted-publishers/)

## Publish whenever you want

Phren's release is **gated on the version + changelog already
being committed**, so do these two edits first:

1. **Bump the version** in `packages/cli/package.json` (e.g. `0.1.34`), and
   the same version in `packages/agent/package.json`, `.claude-plugin/plugin.json`
   (`version` and the `@phren/cli@<version>` MCP pin),
   `.claude-plugin/marketplace.json` and `PHREN_PIN` in `hooks/phren-hook.sh`.
   `pnpm run validate-docs` fails if any of them drift.
2. **Add a changelog entry** at the top of `CHANGELOG.md` with a matching
   header — it must start exactly with `## [0.1.34]`.
3. Commit both to `main` and push.

Then trigger the release:

4. Repo → **Actions** tab → **“Release”** workflow → **Run workflow**.
5. Enter the **version** — it must match `packages/cli/package.json` exactly
   (e.g. `0.1.34`).
6. **Run workflow.**

The workflow checks the package versions and changelog, then requires a
successful full release-candidate validation for the exact commit. It installs
dependencies, builds, lints, validates docs, and publishes the CLI, agent, and
code packages in order.

After each publish or reuse of an existing version, the workflow waits up to
10 minutes for the exact version to resolve on npm and retries failed installs
within that same window. Each attempt uses a fresh directory and cache with
lifecycle scripts disabled. The workflow checks the installed version.
The CLI must pass before the agent publishes, and the agent install also
resolves its exact CLI dependency. All three checks must pass before the
workflow creates and pushes the `vX.Y.Z` git tag.

If the version doesn't match `package.json`, or the changelog header is missing,
the workflow fails early **before** publishing — nothing is shipped.

### Tips

- **Versioning:** semver — patch for fixes, minor for features, major for breaking.
- Keep the changelog header format strict: `## [X.Y.Z]` at the start of a line.
- If npm staged a package for 2FA, approve it on npmjs.com, then rerun the
  release from the same commit. On a partial release, the rerun verifies
  versions already on npm and publishes the missing ones. If npm records a
  different commit for a CLI or agent version, bump the version before publishing.

## Verify it worked

```bash
npm view @phren/cli version   # should show the version you published
```
