import { module, test } from 'qunit'
import { setupApplicationTest } from 'ember-qunit'
import { visit } from '@ember/test-helpers'
import { role } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { PaletteHarness, ScribeHarness } from '@scribe-ts/test-support'

// `should` is there at run time (test-helper registers it). The Scribe harness comes from another
// copy of the harness types, so the type of the palette does not show it.
const absent = (palette: PaletteHarness) =>
  (palette as unknown as { should: { be: { absent(): Promise<void> } } }).should.be.absent()

module('Acceptance | guide palette', function (hooks) {
  setupApplicationTest(hooks)

  test('Mod+K opens the palette, and a hit opens its page', async function () {
    await visit('/')
    const palette = new PaletteHarness(ember())
    await absent(palette)

    await ScribeHarness.at(ember(), role('main')).self.press('ControlOrMeta+k')
    await palette.type('write a connector')
    await palette.labels.should.include('Write a connector')

    await palette.choose('Write a connector')
    await absent(palette)
    await ScribeHarness.at(ember(), role('heading', { level: 1 })).text.should.equal(
      'Write a connector',
    )
  })

  test('the search of the header opens the palette on a section of a page', async function () {
    await visit('/')
    await ScribeHarness.at(ember(), role('link', { name: /^Search this site/ })).self.click()
    const palette = new PaletteHarness(ember())
    await palette.type('leases')
    await palette.labels.should.include('The worker › Leases')
  })
})
