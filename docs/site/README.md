# The Biscuit site

The landing page of Biscuit: https://ember-workbench.dev/biscuit/. It is static and hand-written.
There is no build step. It follows the Ember Workbench brand rules
(https://ember-workbench.dev/BRAND.md).

| File                                            | What it is                                                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------------- |
| `index.html`, `site.css`                        | The page: its live parts and its own styles.                                           |
| `logo.svg`, `favicon.svg`                       | The gem: two boards and the wafer that joins them.                                     |
| `social-card.png`, `apple-touch-icon.png`       | Rendered by `_src/render.cjs`. Do not edit them.                                       |
| `_src/social-card.html`                         | The source of the share image.                                                         |
| `images/screen-*.webp`                          | Screenshots of the guide in the Brindlemoor livery. Made by `_src/livery/capture.cjs`. |
| `workbench-footer.css`, `workbench-landing.css` | Written by the footer kit. Do not edit them.                                           |
| `prism-glimmer.js`                              | Code colours for `.gts` files. The guide loads it.                                     |
| `llms.txt`, `robots.txt`                        | For agents and crawlers.                                                               |

The page is dark. The colour of Biscuit is purple: `#8f3fd4` (`--a`) for marks, and `#c195e7`
(`--at`) for links and text on the dark ground.

## Preview

```bash
python3 -m http.server 8766 --directory docs/site   # http://localhost:8766/
```

`guide/` is the guide app. Run `pnpm guide:build` first, or that link gives a 404.

## Change the page

- After a change of the headline or the gem, run `node docs/site/_src/render.cjs`. It needs
  Playwright with Chromium.
- The header and the footer are between markers in `index.html`. Do not edit them. Change
  `workbench-footer.json` at the repo root, then run `node scripts/workbench-footer/footer.mjs`.
  `node --test scripts/*.test.mjs` fails when they are not current.
- After a change of the components or the demo in the guide, run
  `LIVERY=A node docs/site/_src/livery/capture.cjs /tmp/livery`, then copy
  `/tmp/livery/A/screen-*.webp` to `images/`. It needs Playwright with Chromium and the `cwebp`
  command. `_src/screens.cjs` takes the same screens without a livery.
- Run `pnpm exec prettier --check docs/site`.
- Check the page as BRAND.md section 9 says: 1440 and 390 wide.
