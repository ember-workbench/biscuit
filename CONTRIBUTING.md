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

A release is cut by pushing a tag. Nothing publishes on merge.

1. PRs that change a published package carry a changeset (`pnpm changeset`). While any are
   pending on `main`, CI keeps a "chore: version packages" PR open with the next version and
   the changelogs.
   The gem and the Python package have the version of the npm packages. `pnpm changeset version`
   (`scripts/changeset.mjs`) sets it in their files and their lockfiles. It does not change their
   changelogs.
2. Merge that PR.
3. Tag the merge commit with the new version and push the tag:

   ```bash
   git switch main && git pull
   git tag -a v1.2.3 -m v1.2.3
   git push origin v1.2.3
   ```

`release.yml` checks that the tag is on `main` and matches every public package's version,
publishes whatever is not already on npm through `scripts/release-kit/publish.mjs` (OIDC trusted
publishing with provenance; an optional `NPM_TOKEN` secret publishes a package that has no trust
setting yet), then creates the GitHub release. If a run fails, re-run it: it skips what is
already published.

`release.yml` and `scripts/release-kit/` come from the Ember Workbench release kit. Do not edit
them. Change `release-kit.json`, then run `node scripts/release-kit/release-kit.mjs`. The test
`scripts/release-kit.test.mjs` fails when they are not current. `scripts/release-kit/README.md`
has the details.

**A new package** cannot publish through OIDC until its name is on npm: npm sets a trusted
publisher only for a name that exists. Before the version PR that adds the package merges, claim
the name from your laptop with `node scripts/release-kit/claim.mjs <name> --yes`. It publishes a
deprecated 0.0.0 stub with 2FA, and sets `ember-workbench/biscuit` / `release.yml` as the trusted
publisher. The tag release then publishes the first real version through OIDC.

The version PR is opened by a GitHub App, not `GITHUB_TOKEN`: GitHub runs no workflows for
pushes made with `GITHUB_TOKEN`, so the PR would never get its required checks. One App serves
every repository that uses this workflow. To set it up:

1. Create a GitHub App (Settings → Developer settings → GitHub Apps → New) with webhooks off and
   repository permissions **Contents: read and write** and **Pull requests: read and write**.
2. Install it on this repository.
3. Generate a private key, then in this repository (Settings → Secrets and variables → Actions)
   add the variable `RELEASE_APP_CLIENT_ID` (the App's client ID) and the secret
   `RELEASE_APP_PRIVATE_KEY` (the whole `.pem` file).

Until the App is configured, `release.yml`'s version job is skipped rather than failing.

**First release checklist** (needs the maintainer):

1. Create the `@biscuit-ts` npm org.
2. Create the release App, install it, and add `RELEASE_APP_CLIENT_ID` / `RELEASE_APP_PRIVATE_KEY`.
3. Claim each new name with `node scripts/release-kit/claim.mjs <name> --yes`. The script sets
   `ember-workbench/biscuit` / `release.yml` as the trusted publisher.
4. Merge the version PR, then push the tag.
