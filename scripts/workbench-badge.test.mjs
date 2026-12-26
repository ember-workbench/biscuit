// The landing page links back to the Ember Workbench page, which lists all of Joe's Ember tools.
// Run with `node --test scripts/*.test.mjs`.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

const html = readFileSync(new URL('../docs/site/index.html', import.meta.url), 'utf8')
const footer = html.match(/<footer[\s\S]*?<\/footer>/)?.[0] ?? ''
const top = html.slice(0, html.indexOf('<main'))

describe('docs/site Ember Workbench badge', () => {
  it('links the footer to the Workbench page with an absolute URL', () => {
    assert.match(
      footer,
      /<a href="https:\/\/ember-workbench\.dev\/"[\s\S]*?(Part of|More from) Ember Workbench<\/a/,
    )
  })

  it('shows the Workbench logo as decoration only', () => {
    assert.match(footer, /<img\s+src="https:\/\/ember-workbench\.dev\/images\/logo\.svg"\s+alt=""/)
  })

  it('shows the gem of Biscuit one time above the content: in the header', () => {
    assert.equal(top.match(/src="logo\.svg"/g)?.length, 1)
  })
})

describe('docs/site claims', () => {
  it('has no npm badge, and the demo section points to the guide', () => {
    assert.doesNotMatch(html, /img\.shields\.io|badge\.fury\.io/)
    assert.doesNotMatch(html, /<section id="demo"[^>]*\bhidden\b/)
    assert.match(html, /<div id="demo-root">[\s\S]*?href="guide\/#\/demo"/)
  })
})
