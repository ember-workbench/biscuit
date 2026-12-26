# @biscuit-ts/cli

## 0.2.0

### Minor Changes

- 02f6744: The new `@biscuit-ts/cli` package has the `biscuit` command. It copies the source of a Biscuit
  connector or an Ember component into your app, as the `add` command of shadcn/ui does:
  `npx @biscuit-ts/cli add notion`. `list` shows the parts: the seven connectors, `github-base`,
  six Ember components and the Marquetry catalog. `add` again updates a copy that you did not
  change, and `--dry-run`, `--diff` and `--view` show the changes first.

### Patch Changes

- 5e73037: `add` finds the package manager of a monorepo: it looks for the lockfile, or for `packageManager`
  in `package.json`, from the folder of your app up to the root of your Git repo. Before, it ran
  `npm install` in an app of a pnpm, yarn or bun monorepo.

  It also stops when the folder of `--cwd` does not exist, and when `--path` is empty and the record
  has another path. It names the JSON file that is not valid, and it accepts a folder such as `..foo`.
