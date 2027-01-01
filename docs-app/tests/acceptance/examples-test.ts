// The live examples of the Ember page and the Marquetry page, against the in-page API.
import { module, test } from 'qunit'
import { setupApplicationTest } from 'ember-qunit'
import { click, fillIn, find, findAll, settled, visit, waitFor } from '@ember/test-helpers'
import { setupNoConsoleErrors } from 'docs-app/tests/helpers/console'

const text = (selector: string) => find(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

module('Acceptance | live examples', function (hooks) {
  setupApplicationTest(hooks)
  setupNoConsoleErrors(hooks)

  test('Ember: the resources read the mirror through the in-page API', async function (assert) {
    await visit('/ember')
    await waitFor('[data-resources-records] [data-biscuit-record]')
    await settled()
    assert.strictEqual(findAll('[data-resources-records] [data-biscuit-record]').length, 2)
    assert.ok(text('[data-resources-links]').includes('mentions'), 'the links resource')

    await fillIn('[data-resources-search]', 'webhook')
    assert.strictEqual(findAll('[data-resources-records] [data-biscuit-record]').length, 1)
    assert.ok(text('[data-resources-records]').includes('Retry the webhook after a 429'))
  })

  test('Ember: BiscuitConnect lists the connectors and takes a pasted token', async function (assert) {
    await visit('/ember')
    await waitFor('[data-biscuit-connect] [data-biscuit-connector]')
    await settled()
    assert.strictEqual(findAll('[data-biscuit-connect] [data-biscuit-connector]').length, 2)

    // The OAuth start: the page answers a fixed address, and `@navigate` shows it.
    await click('[data-biscuit-connector="github"] [data-biscuit-start="user"]')
    assert.ok(text('[data-connect-note]').includes('https://github.com/login/oauth/authorize'))
  })

  test('Ember: the sync status panel shows the seeded resources', async function (assert) {
    await visit('/ember')
    await waitFor('[data-biscuit-sync] [data-biscuit-resource]')
    await settled()
    assert.strictEqual(findAll('[data-biscuit-sync] [data-biscuit-resource]').length, 3)
    assert.ok(text('[data-biscuit-sync]').includes('issues'))
  })

  test('Ember: a public write waits, and Approve runs it', async function (assert) {
    await visit('/ember')
    await waitFor('[data-approvals-ask]')
    await click('[data-approvals-ask]')
    await waitFor('[data-biscuit-approval]')
    assert.ok(text('[data-approvals-note]').includes('One write waits'))
    assert.dom('[data-biscuit-approval]').hasAttribute('data-biscuit-risk', 'public')

    await click('[data-biscuit-approve]')
    assert.ok(text('[data-approvals-note]').includes('approved'))
  })

  test('Ember: the views of the shared types show text of a service as text', async function (assert) {
    await visit('/ember')
    await waitFor('[data-records-demo]')
    assert.ok(text('[data-records-demo]').includes('Who can review <b>this</b> today?'))
    assert.dom('[data-records-demo] b').doesNotExist()
    assert.strictEqual(findAll('[data-records-demo] a').length, 3, 'the unsafe address is no link')
  })

  test('Marquetry: Render shows the catalog entries, and refuses props that are not listed', async function (assert) {
    await visit('/marquetry')
    await waitFor('[data-marquetry-demo] [data-biscuit-linked] [data-biscuit-record]')
    await settled()
    assert
      .dom('[data-biscuit-card="BiscuitRecordCard"]')
      .includesText('Retry the webhook after a 429')
    assert.dom('[data-biscuit-card="BiscuitLinkedRecords"]').includesText('Who can review')
    assert
      .dom('[data-biscuit-card="BiscuitWorkItemCard"]')
      .includesText('A card from <b>inline</b> props')
    assert.dom('[data-marquetry-demo] b').doesNotExist()
    assert.dom('[data-marquetry-refused] [data-biscuit-approval]').doesNotExist()
    assert.dom('[data-marquetry-refused] [data-biscuit-approve]').doesNotExist()
  })

  test('a connector page shows the counts of the built connector', async function (assert) {
    await visit('/slack')
    assert.strictEqual(text('[data-connector-facts="slack"] [data-facts-total]'), '208')
    await visit('/github')
    assert.strictEqual(text('[data-connector-facts="github"] [data-facts-total]'), '1283')
    await visit('/kiln')
    assert.ok(text('[data-facts-webhooks]').includes('no webhooks'))
  })
})
