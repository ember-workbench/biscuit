---
'@biscuit-ts/cli': minor
---

The new `@biscuit-ts/cli` package has the `biscuit` command. It copies the source of a Biscuit
connector or an Ember component into your app, as the `add` command of shadcn/ui does:
`npx @biscuit-ts/cli add notion`. `list` shows the parts: the seven connectors, `github-base`,
six Ember components and the Marquetry catalog. `add` again updates a copy that you did not
change, and `--dry-run`, `--diff` and `--view` show the changes first.
