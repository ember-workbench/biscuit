# Contributing

pnpm workspace, Node >= 22.12. Packages import each other's **built** output, so run
`pnpm build` after changing `@biscuit-ts/core` before testing a package that depends on it.

The plan is `docs/prd/2026-12-11-biscuit-plan.md`.

## The gate

Run all of these before pushing. CI runs the same.

```bash
pnpm install
pnpm format:check
pnpm build
pnpm lint
pnpm typecheck
pnpm test
pnpm test:ember   # QUnit in headless Chrome, through test-app/
```

`packages/`, `test-app/` and `docs-app/` start empty. Each command passes with no packages, and
`pnpm test:ember` does nothing until `test-app/` exists.

## Ember

`packages/ember` is a v2 addon built with `@embroider/addon-dev`. `test-app/` tests its
components in a real Ember build. Each component has a harness class, and the tests use the
harness, not selectors.

## The website

`docs/site` is the landing page; `pnpm guide:build` builds the guide (`docs-app/`) into
`docs/site/guide`. `pages.yml` deploys `docs/site` to https://ember-workbench.dev/biscuit/.

To preview, assembled the way Pages deploys it:

```bash
pnpm build && pnpm guide:build
rm -rf _site && cp -R docs/site _site
python3 -m http.server 8766 --directory _site   # http://localhost:8766/
```

## Releasing

The [release kit](https://github.com/ember-workbench/release-kit) manages releases through `.github/workflows/release.yml`.
Each push to `main` starts Changesets and CI in parallel.
Changesets opens a draft version PR when changesets are pending. Updates preserve its draft or ready state.

1. Add a changeset with `pnpm changeset` for each change to a published package.
2. Review the proposed versions and changelogs in the version PR.
3. Select **Ready for review** to run product tests. All draft PRs skip these tests.
4. Merge the version PR after the checks pass.

After CI passes on the merge commit, the release App verifies the version changes and creates the tag.
The tag starts automatic publication. You can ignore the generic Changesets suggestion to publish manually.
The npm job uses trusted publishing with provenance and skips published versions.
The optional `NPM_TOKEN` supports packages without trusted publishing.

The RubyGems and PyPI jobs run `node scripts/prepack-native.mjs` in disposable checkouts.
It copies the version from `packages/core/package.json` into the gem and Django package before each build.
Keep the development versions and lockfiles unchanged in the version PR.
Configure both trusted publishers for `ember-workbench/biscuit`, workflow `release.yml`, and environment `release`.

For the local tools, install dependencies in an adjacent `release-kit` checkout with `npm ci`.

**A new package** cannot publish through OIDC until its name is on npm: npm sets a trusted
publisher only for a name that exists. Before the version PR that adds the package merges, claim
the name from your laptop with `node ../release-kit/tools/claim.mjs <name> --yes`. It publishes a
deprecated 0.0.0 stub with 2FA, and sets `ember-workbench/biscuit` / `release.yml` as the trusted
publisher. The tag release then publishes the first real version through OIDC.

Automatic tagging requires a version PR from the release App. Configure the App once per repository.

1. Create a GitHub App (Settings → Developer settings → GitHub Apps → New) with webhooks off and
   repository permissions **Contents: read and write** and **Pull requests: read and write**.
2. Install it on this repository.
3. Generate a private key, then in this repository (Settings → Secrets and variables → Actions)
   add the variable `RELEASE_APP_CLIENT_ID` (the App's client ID) and the secret
   `RELEASE_APP_PRIVATE_KEY` (the whole `.pem` file).

**First release checklist** (needs the maintainer):

1. Create the `@biscuit-ts` npm org.
2. Create the release App, install it, and add `RELEASE_APP_CLIENT_ID` / `RELEASE_APP_PRIVATE_KEY`.
3. Claim each new name with `node ../release-kit/tools/claim.mjs <name> --yes`. The script sets
   `ember-workbench/biscuit` / `release.yml` as the trusted publisher.
4. Merge the version PR. The release App tags it after CI passes.
