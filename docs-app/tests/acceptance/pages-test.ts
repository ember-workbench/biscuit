import { module, test } from 'qunit'
import { setupApplicationTest } from 'ember-qunit'
import { find, findAll, visit } from '@ember/test-helpers'
import { pages } from 'docs-app/router'
import { setupNoConsoleErrors } from 'docs-app/tests/helpers/console'

module('Acceptance | pages', function (hooks) {
  setupApplicationTest(hooks)
  setupNoConsoleErrors(hooks)

  for (const group of pages) {
    for (const page of group.items) {
      test(`${group.title} › ${page.title} renders`, async function (assert) {
        await visit(page.route === 'index' ? '/' : `/${page.route}`)
        assert.dom('main h1').exists({ count: 1 }, 'one h1')
        assert.ok((find('main h1')?.textContent ?? '').trim().length > 3, 'the heading has text')
        assert.ok((find('main')?.textContent ?? '').trim().length > 400, 'the page has content')
        for (const sample of findAll('[data-sample]')) {
          const code = sample.querySelector('pre code')?.textContent ?? ''
          assert.ok(
            code.trim().length > 20,
            `${sample.getAttribute('data-sample')} shows its source`,
          )
        }
        for (const example of findAll('[data-example]')) {
          const demo = example.querySelector('.example-demo')
          assert.ok((demo?.textContent ?? '').trim().length > 0, 'the live example renders')
          assert.ok(
            (example.querySelector('details pre code')?.textContent ?? '').trim().length > 20,
            'the live example shows its source',
          )
        }
      })
    }
  }

  test('the contents list each page', async function (assert) {
    await visit('/')
    const total = pages.reduce((sum, group) => sum + group.items.length, 0)
    assert.dom('.guide-sidebar nav a').exists({ count: total })
  })
})
