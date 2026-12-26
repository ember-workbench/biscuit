// Renders ../social-card.png (1200 x 630) from ../index.html, and ../apple-touch-icon.png
// (180 x 180) from ../favicon.svg. Run it when the headline or the gem changes:
//
//   node docs/site/_src/render.cjs
//
// It needs Playwright with Chromium (`npx playwright install chromium`).
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { chromium } = require('playwright')

const site = join(__dirname, '..')

async function main() {
  const browser = await chromium.launch()

  const card = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await card.goto(pathToFileURL(join(site, 'index.html')).href, { waitUntil: 'networkidle' })
  const { renderCard } = await import('../../../scripts/workbench-footer/card.mjs')
  await renderCard(card, join(site, 'social-card.png'))

  // The icon has no round corners of its own: iOS cuts the corners.
  const gem = readFileSync(join(site, 'favicon.svg'), 'utf8')
  const icon = await browser.newPage({ viewport: { width: 180, height: 180 } })
  await icon.setContent(
    `<style>body{margin:0}svg{display:block;width:180px;height:180px}svg>rect{rx:0}</style>${gem}`,
  )
  await icon.screenshot({ path: join(site, 'apple-touch-icon.png') })

  await browser.close()
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
