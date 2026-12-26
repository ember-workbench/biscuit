// Livery options for the screenshots of the landing page. For each fictional company, the script
// runs the steps of ../screens.cjs on the live guide. Before each capture it moves the real Biscuit
// component into the product frame of that company, themes it, and takes the frame. After the
// capture it puts the component back, so the Ember app continues to work.
//
//   NODE_PATH=<node_modules with playwright> node docs/site/_src/livery/capture.cjs [outDir] [guide URL]
//
// It needs Playwright with Chromium and the `cwebp` command.
const { execFileSync } = require('node:child_process')
const { mkdirSync, statSync } = require('node:fs')
const { join } = require('node:path')
const assert = require('node:assert')
const { chromium } = require('playwright')
const liveries = require('./liveries.cjs')

const outDir = process.argv[2] ?? join(process.cwd(), 'livery')
const guide = process.argv[3] ?? 'https://ember-workbench.dev/biscuit/guide/'
const SCREENS = ['connect', 'links', 'approval', 'approved']

// The CSS that is the same for each livery: hide the guide, reset the guide inside the frame, lay out
// the frame. Each livery sets the --app-* and --biscuit-* values.
const BASE_CSS = `
html { color-scheme: light !important; font-size: 16px !important; scroll-padding-top: 0 !important; }
.wb-header, .guide-sidebar { position: static !important; }
body > :not(#livery-app) { display: none !important; }
body { margin: 0 !important; padding: 0 !important; background: var(--app-bg) !important; }
#livery-app {
  width: 1280px; min-height: 800px; box-sizing: border-box; display: grid;
  grid-template-columns: 232px 1fr; grid-template-rows: 56px 1fr;
  font-family: var(--app-font); font-size: var(--app-size); color: var(--app-text);
  background: var(--app-bg); line-height: 1.5; -webkit-font-smoothing: antialiased;
}
#livery-app * { box-sizing: border-box; }
/* :where keeps this reset weaker than the classes of biscuit.css, but later than the guide. */
:where(#livery-app) :is(h1, h2, h3, h4, p, ul, ol, dl, dd, form, label, figure) {
  color: inherit; margin: 0; padding: 0; font-size: inherit; font-weight: inherit; line-height: inherit;
  --pico-typography-spacing-vertical: 0;
}
:where(#livery-app) :is(ul, ol) { list-style: none; }
:where(#livery-app) li { list-style: none; margin: 0; }
#livery-app a { --pico-text-decoration: underline; }
#livery-app :is(button, input) {
  width: auto; margin: 0; font: inherit; line-height: 1.25; box-shadow: none; height: auto;
}
#livery-app code { background: none; padding: 0; color: inherit; font-size: 0.875em;
  font-family: var(--app-mono); }
#livery-app .lv-bar {
  grid-column: 1 / -1; display: flex; align-items: center; gap: 1.25rem; padding: 0 1.25rem;
  background: var(--app-bar-bg); color: var(--app-bar-text); border-bottom: 1px solid var(--app-bar-line);
}
#livery-app .lv-brand { display: flex; align-items: center; gap: 0.6rem; font-weight: 700;
  font-size: 1.05rem; letter-spacing: var(--app-brand-spacing, 0); font-family: var(--app-brand-font, inherit); }
#livery-app .lv-search { margin-inline-start: 1.5rem; flex: 0 1 360px; padding: 0.35rem 0.75rem;
  border-radius: var(--biscuit-radius); background: var(--app-search-bg); color: var(--app-bar-muted);
  font-size: 0.875rem; }
#livery-app .lv-user { margin-inline-start: auto; display: flex; align-items: center; gap: 0.6rem;
  font-size: 0.875rem; color: var(--app-bar-muted); }
#livery-app .lv-avatar { width: 30px; height: 30px; border-radius: 50%; display: grid; place-items: center;
  background: var(--app-avatar-bg); color: var(--app-avatar-text); font-weight: 700; font-size: 0.75rem; }
#livery-app .lv-nav { background: var(--app-nav-bg); border-inline-end: 1px solid var(--app-line);
  padding: 1rem 0.75rem; display: flex; flex-direction: column; gap: 0.15rem;
  justify-content: flex-start; align-items: stretch; }
#livery-app .lv-nav__head { font-size: 0.72rem; font-weight: 700; letter-spacing: 0.06em;
  text-transform: uppercase; color: var(--app-muted); padding: 0.9rem 0.6rem 0.35rem; }
#livery-app .lv-nav__item { display: flex; align-items: center; gap: 0.6rem; padding: 0.4rem 0.6rem;
  border-radius: var(--biscuit-radius); color: var(--app-nav-text); font-size: 0.9rem; }
#livery-app .lv-nav__item[aria-current] { background: var(--app-nav-active-bg);
  color: var(--app-nav-active-text); font-weight: 600; }
#livery-app .lv-nav__item--sub { padding-inline-start: 2.1rem; font-size: 0.85rem; }
#livery-app .lv-dot { width: 14px; height: 14px; border-radius: 4px; background: currentColor;
  opacity: 0.35; flex: none; }
#livery-app .lv-count { margin-inline-start: auto; font-size: 0.75rem; font-weight: 700;
  padding: 0 0.45rem; border-radius: 999px; background: var(--biscuit-accent); color: var(--biscuit-accent-text); }
#livery-app .lv-main { padding: var(--app-pad); min-width: 0; }
#livery-app .lv-crumbs { font-size: 0.85rem; color: var(--app-muted); display: flex; gap: 0.4rem; }
#livery-app .lv-crumbs span + span::before { content: var(--app-crumb-sep, '/'); margin-inline-end: 0.4rem; opacity: 0.7; }
#livery-app .lv-title { font-size: 1.6rem; font-weight: 700; margin: 0.3rem 0 0.2rem;
  font-family: var(--app-heading-font, inherit); letter-spacing: var(--app-heading-spacing, 0); color: var(--app-text); }
#livery-app .lv-lead { color: var(--app-muted); margin-block-end: var(--app-pad); max-width: 64ch; }
#livery-app .lv-panel { background: var(--biscuit-surface); border: 1px solid var(--app-line);
  border-radius: var(--app-panel-radius); padding: var(--app-panel-pad); box-shadow: var(--app-shadow); }
#livery-app .lv-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: var(--app-pad);
  align-items: start; }
#livery-app .lv-panel__title { font-weight: 700; margin-block-end: 0.6rem; font-size: 0.95rem; }

/* The Biscuit components, through their hooks where they have one. */
#livery-app .biscuit { font-family: var(--app-font); }
#livery-app .biscuit-button { padding: var(--app-btn-pad); min-height: 2.1rem; font-weight: 600;
  font-size: 0.875rem; }
#livery-app .biscuit-input { width: 18rem; padding: 0.35rem 0.6rem; margin: 0; }
#livery-app .biscuit-label { font-size: 0.85rem; flex-basis: 100%; }
#livery-app .biscuit-connect__title { font-size: 1.15rem; font-weight: 700; }
#livery-app .biscuit-connect__name { font-size: 1.05rem; font-weight: 700; }
#livery-app .biscuit-connect__connector { padding: var(--app-panel-pad); margin-block: var(--app-pad) 0; }
#livery-app .biscuit-connect__connections { margin-block: 0.5rem; }
#livery-app .biscuit-connect__auths { margin-block-start: 0.5rem; }
#livery-app .biscuit-connect__token { flex-basis: 100%; }
#livery-app .biscuit-approval { padding: var(--app-panel-pad); margin: 0; box-shadow: var(--app-shadow); }
/* The header of the card has no band of its own. */
#livery-app .biscuit-approval > header { margin: 0; padding: 0; background: none; border: 0; border-radius: 0; }
#livery-app .biscuit-risk { white-space: nowrap; }
#livery-app .biscuit-approval__title { font-size: 1.2rem; font-weight: 700; }
#livery-app .biscuit-approval__subtitle { font-weight: 700; margin-block: 0.9rem 0.3rem; }
#livery-app .biscuit-approval p { margin-block: 0.5rem; }
#livery-app .biscuit-approval__header p { margin: 0; }
#livery-app .biscuit-approval__action code { font-family: var(--app-mono); }
#livery-app .biscuit-fields__row { padding: 0.3rem 0; border-bottom: 1px solid var(--app-line); }
#livery-app .biscuit-record-list__title { font-weight: 700; margin-block-end: 0.5rem; }
#livery-app .biscuit-linked__connector { font-size: 0.75rem; font-weight: 700; text-transform: uppercase;
  letter-spacing: 0.06em; color: var(--app-muted); margin-block: 0.5rem 0.25rem; }
#livery-app .biscuit-record-list__item { display: flex; gap: var(--biscuit-gap); align-items: start; }
#livery-app .biscuit-record__title { font-size: 1.05rem; }
#livery-app .biscuit-work-item__key { font-family: var(--app-mono); color: var(--app-muted); font-weight: 600; }
#livery-app .lv-messages { display: grid; }
#livery-app .lv-messages > li { padding: 0.85rem 0; border-bottom: 1px solid var(--app-line); }
#livery-app .lv-messages > li:last-child { border-bottom: 0; }
#livery-app .biscuit-message__body { font-size: 1rem; }
`

function navHtml(nav) {
  return nav
    .map(([kind, label, extra]) =>
      kind === 'head'
        ? `<p class="lv-nav__head">${label}</p>`
        : `<p class="lv-nav__item${kind === 'sub' ? ' lv-nav__item--sub' : ''}"${
            extra ? ' aria-current="page"' : ''
          }>${kind === 'sub' ? '' : '<span class="lv-dot"></span>'}${label}${
            typeof extra === 'number' ? `<span class="lv-count">${extra}</span>` : ''
          }</p>`,
    )
    .join('')
}

// The frame of the product. `body` is HTML with the slots `<slot name="…">` that the component
// nodes go into.
function shellHtml(l, s) {
  const page = l.pages[s]
  return `
<header class="lv-bar">
  <span class="lv-brand">${l.mark}<span>${l.name}</span></span>
  <span class="lv-search">${l.search}</span>
  <span class="lv-user">${l.user}<span class="lv-avatar">${l.initials}</span></span>
</header>
<nav class="lv-nav" aria-label="${l.name}">${navHtml(page.nav)}</nav>
<main class="lv-main">
  <p class="lv-crumbs">${page.crumbs.map(c => `<span>${c}</span>`).join('')}</p>
  <h1 class="lv-title">${page.title}</h1>
  <p class="lv-lead">${page.lead}</p>
  ${page.body}
</main>`
}

// The component nodes for each screen: the slot name and the selector in the guide.
const SLOTS = {
  connect: { connect: '[data-biscuit-connect]' },
  links: {
    record: '[data-demo-joined] [data-biscuit-card="BiscuitRecordCard"]',
    linked: '[data-demo-joined] [data-biscuit-card="BiscuitLinkedRecords"]',
  },
  approval: { approval: '[data-demo-approval] [data-biscuit-card="BiscuitApproval"]' },
  approved: {
    messages: '[data-demo-messages] .demo-messages',
    approval: '[data-demo-approval] [data-biscuit-card="BiscuitApproval"]',
  },
}

async function capture(page, l, screen, work) {
  await page.evaluate(
    ({ css, html, slots }) => {
      const style = document.createElement('style')
      style.id = 'livery-style'
      style.textContent = css
      document.head.append(style)
      const app = document.createElement('div')
      app.id = 'livery-app'
      app.innerHTML = html
      document.body.append(app)
      // Each node goes into its slot. A comment keeps its place in the guide.
      window.__livery = Object.entries(slots).map(([name, selector]) => {
        const node = document.querySelector(selector)
        if (!node) throw new Error(`No node for ${selector}`)
        const mark = document.createComment('livery')
        node.replaceWith(mark)
        app.querySelector(`slot[name="${name}"]`).replaceWith(node)
        if (node.matches('.demo-messages')) node.classList.add('lv-messages')
        return { node, mark }
      })
    },
    { css: BASE_CSS + l.css, html: shellHtml(l, screen), slots: SLOTS[screen] },
  )
  await page.evaluate(async () => {
    await document.fonts.ready
    await Promise.all(
      [...document.images].map(i =>
        i.complete
          ? null
          : new Promise(r => i.addEventListener('load', r) || i.addEventListener('error', r)),
      ),
    )
  })
  // WCAG AA contrast of each text node against the nearest opaque background.
  // shortcut: it does not blend semi-transparent layers or read opacity; good enough for flat UIs.
  const low = await page.evaluate(() => {
    const rgb = c => (c.match(/[\d.]+/g) || []).map(Number)
    const lum = ([r, g, b]) =>
      [r, g, b]
        .map(v => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0)
    const bg = el => {
      for (; el; el = el.parentElement) {
        const c = rgb(getComputedStyle(el).backgroundColor)
        if (c.length === 3 || c[3] === 1) return c.slice(0, 3)
      }
      return [255, 255, 255]
    }
    const out = []
    const walk = document.createTreeWalker(
      document.getElementById('livery-app'),
      NodeFilter.SHOW_TEXT,
    )
    while (walk.nextNode()) {
      const el = walk.currentNode.parentElement
      const text = walk.currentNode.textContent.trim()
      if (!text || !el.checkVisibility() || el.closest('.biscuit-visually-hidden')) continue
      const s = getComputedStyle(el)
      const a = lum(rgb(s.color)),
        b = lum(bg(el))
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
      const size = parseFloat(s.fontSize),
        large = size >= 24 || (size >= 18.66 && s.fontWeight >= 700)
      if (ratio < (large ? 3 : 4.5)) out.push(`${ratio.toFixed(2)} "${text.slice(0, 40)}"`)
    }
    return out
  })
  if (low.length) console.warn(`${l.option}/${screen} low contrast:\n  ${low.join('\n  ')}`)

  // No guide chrome may show in the frame.
  assert.equal(await page.locator('.wb-header').isVisible(), false)
  assert.equal(await page.locator('.guide-sidebar').isVisible(), false)

  const png = join(work, `screen-${screen}.png`)
  await page.locator('#livery-app').screenshot({ path: png, animations: 'disabled' })
  execFileSync('cwebp', ['-quiet', '-q', '86', png, '-o', join(work, `screen-${screen}.webp`)])

  // Put the guide back as it was.
  await page.evaluate(() => {
    for (const { node, mark } of window.__livery) {
      node.classList.remove('lv-messages')
      mark.replaceWith(node)
    }
    document.getElementById('livery-app').remove()
    document.getElementById('livery-style').remove()
  })
  return png
}

// The four screens in a 2 by 2 grid, 1600 pixels wide, for a quick comparison.
async function sheet(browser, l, pngs, file) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 400 } })
  const imgs = pngs
    .map(
      p =>
        `<img src="data:image/png;base64,${require('node:fs').readFileSync(p).toString('base64')}">`,
    )
    .join('')
  await page.setContent(`<style>
    body { margin: 0; background: #e5e7eb; font: 600 18px system-ui; }
    h1 { margin: 0; padding: 16px 20px 0; font-size: 20px; color: #111827; }
    div { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; padding: 16px 20px 20px; align-items: start; }
    img { width: 100%; display: block; box-shadow: 0 1px 4px rgb(0 0 0 / 0.25); }
  </style><h1>${l.option}. ${l.name} (${l.style})</h1><div>${imgs}</div>`)
  await page.evaluate(() => Promise.all([...document.images].map(i => i.decode())))
  await page.screenshot({ path: file, fullPage: true })
  await page.close()
}

async function run(browser, l) {
  const work = join(outDir, l.option)
  mkdirSync(work, { recursive: true })
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
    colorScheme: 'light',
  })
  const pngs = []

  await page.goto(`${guide}#/ember`)
  await page.locator('[data-biscuit-connect] [data-biscuit-connector="github"]').first().waitFor()
  pngs.push(await capture(page, l, 'connect', work))

  // The demo, with the selectors of ../screens.cjs.
  await page.goto(`${guide}#/demo`)
  const step = page.locator('[data-demo-step]')
  await page.locator('[data-demo-step]:not([disabled])').waitFor()
  await step.click()
  await step.click()
  await page
    .locator('[data-demo-joined] [data-biscuit-linked] [data-biscuit-record]')
    .first()
    .waitFor()
  pngs.push(await capture(page, l, 'links', work))

  await step.click()
  await page.locator('[data-demo-approval] [data-biscuit-approval]').waitFor()
  pngs.push(await capture(page, l, 'approval', work))

  await page.locator('[data-biscuit-approve]').click()
  await page.locator('[data-demo-messages] [data-biscuit-record]').nth(1).waitFor()
  await page.locator('[data-demo-status]', { hasText: 'Approved' }).waitFor()
  pngs.push(await capture(page, l, 'approved', work))
  await page.close()

  await sheet(browser, l, pngs, join(work, 'sheet.png'))
  for (const s of SCREENS) assert.ok(statSync(join(work, `screen-${s}.webp`)).size > 10_000)
}

async function main() {
  const browser = await chromium.launch()
  const only = process.env.LIVERY
  for (const l of liveries) if (!only || only === l.option) await run(browser, l)
  await browser.close()
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
