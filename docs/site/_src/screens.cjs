// Takes the screenshots of the landing page from the guide: the connect flow, and three states of
// the demo. The services in the guide are fake and the agent is a script.
//
//   node docs/site/_src/screens.cjs [guide URL]
//
// The default URL is the live guide. For a local build, run `pnpm guide:build`, serve
// docs/site (see ../README.md) and give http://localhost:8766/guide/. It needs Playwright with
// Chromium and the `cwebp` command.
const { execFileSync } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { chromium } = require('playwright')

const guide = process.argv[2] ?? 'https://ember-workbench.dev/biscuit/guide/'
const out = join(__dirname, '..', 'images')
const work = mkdtempSync(join(tmpdir(), 'biscuit-screens-'))

// The PNG from Playwright becomes a WebP for the page.
async function save(locator, name) {
  // The header and the sidebar of the guide are sticky. They must not cover the element.
  await locator.page().addStyleTag({
    content: '.wb-header, .guide-sidebar { position: static !important; }',
  })
  const png = join(work, `${name}.png`)
  await locator.screenshot({ path: png, animations: 'disabled' })
  execFileSync('cwebp', ['-quiet', '-q', '86', png, '-o', join(out, `${name}.webp`)])
}

async function main() {
  const browser = await chromium.launch()
  const page = await browser.newPage({
    viewport: { width: 1100, height: 900 },
    deviceScaleFactor: 2,
    colorScheme: 'light',
  })

  // The connect flow: the buttons that start OAuth, and the token forms.
  await page.goto(`${guide}#/ember`)
  const connect = page.locator('[data-biscuit-connect]').first()
  await connect.waitFor()
  await connect.locator('[data-biscuit-connector="github"]').waitFor()
  await save(connect, 'screen-connect')

  // The demo, step by step, with the selectors of docs-app/tests/acceptance/demo-test.ts.
  await page.goto(`${guide}#/demo`)
  const step = page.locator('[data-demo-step]')
  await page.locator('[data-demo-step]:not([disabled])').waitFor()

  await step.click()
  await step.click()
  await page
    .locator('[data-demo-joined] [data-biscuit-linked] [data-biscuit-record]')
    .first()
    .waitFor()
  await save(page.locator('[data-demo-joined]'), 'screen-links')

  await step.click()
  await page.locator('[data-demo-approval] [data-biscuit-approval]').waitFor()
  await save(page.locator('[data-demo-approval]'), 'screen-approval')

  await page.locator('[data-biscuit-approve]').click()
  await page.locator('[data-demo-messages] [data-biscuit-record]').first().waitFor()
  await page.locator('[data-demo-status]', { hasText: 'Approved' }).waitFor()
  await save(page.locator('[data-demo-messages]'), 'screen-approved')

  await browser.close()
}

main()
  .catch(error => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => rmSync(work, { recursive: true, force: true }))
