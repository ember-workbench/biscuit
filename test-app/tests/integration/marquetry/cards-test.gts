// The cards of the shared types, rendered by the real `<Render>` of Marquetry from a spec.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import type { Spec } from '@ember-marquetry/core'
import { Render, type MarquetryError } from '@ember-marquetry/ember'
import { biscuitCatalog, biscuitRegistry } from '@biscuit-ts/marquetry'
import {
  BiscuitCardHarness,
  MarquetryPageHarness,
  specOf,
} from 'test-app/tests/harnesses/marquetry'
import { api, setupApi } from 'test-app/tests/helpers/api'
import { axeViolations } from 'test-app/tests/helpers/axe'

const XSS = '<img src=x onerror="window.__biscuitXss = true"><script>window.__biscuitXss = true</script>'
/** The elements that the markup of `XSS` can add to the page. */
const MARKUP = '#ember-testing img, #ember-testing script, #ember-testing a'
const LINKS = '#ember-testing a, #ember-testing img, #ember-testing [href], #ember-testing [src]'
const flag = () => (window as unknown as { __biscuitXss?: boolean }).__biscuitXss

module('marquetry | cards of the shared types', function (hooks) {
  setupRenderingTest(hooks)
  setupApi(hooks)
  hooks.beforeEach(() => {
    delete (window as unknown as { __biscuitXss?: boolean }).__biscuitXss
  })

  const errors: MarquetryError[] = []
  hooks.beforeEach(() => {
    errors.length = 0
  })
  const onError = (error: MarquetryError) => errors.push(error)

  async function show(spec: Spec) {
    // A request to the API from one of these cards fails the test: they hold their data.
    api()
    await render(
      <template>
        <div data-mq-page>
          <Render @spec={{spec}} @catalog={{biscuitCatalog}} @registry={{biscuitRegistry}} @onError={{onError}} />
        </div>
      </template>,
    )
    return { card: new BiscuitCardHarness(ember()), page: new MarquetryPageHarness(ember()) }
  }

  test('BiscuitWorkItemCard shows the shared object of a query result', async function (assert) {
    const { card, page } = await show(
      specOf('BiscuitWorkItemCard', {
        type: 'work-item',
        title: 'The build fails on main',
        key: '#42',
        state: 'in-progress',
        stateLabel: 'In review',
        kind: 'issue',
        labels: ['bug', 'p1'],
        body: 'The job stops at the lint step.',
        connector: 'github',
        url: 'https://github.com/acme/app/issues/42',
      }),
    )

    await page.elements.should.eql(['main'])
    await page.fallbacks.should.eql([])
    await card.name.should.equal('BiscuitWorkItemCard')
    await card.elementId.should.equal('main')
    await card.recordKinds.should.eql(['work-item'])
    const item = card.record()
    await item.title.should.equal('#42 The build fails on main')
    await item.key.should.equal('#42')
    await item.workState.should.equal('In progress (In review)')
    await item.labels.should.eql(['bug', 'p1'])
    await item.body.should.equal('The job stops at the lint step.')
    await item.linkHref.should.equal('https://github.com/acme/app/issues/42')
    await item.linkRel.should.equal('noopener noreferrer')
    await card.source.should.equal('From github')
    assert.deepEqual(errors, [])
    assert.deepEqual(await axeViolations(), [])
  })

  test('BiscuitPersonCard shows the person and loads no image', async function (assert) {
    const { card } = await show(
      specOf('BiscuitPersonCard', {
        name: 'Hubot',
        handle: '@hubot',
        email: 'hubot@example.test',
        bot: true,
        // An image address of generated UI could carry data to another host.
        avatarUrl: 'https://attacker.example.test/pixel.png?data=secret',
        connector: 'slack',
        url: 'https://acme.slack.example.test/team/U1',
      }),
    )

    await card.name.should.equal('BiscuitPersonCard')
    const person = card.record()
    await person.kind.should.equal('person')
    await person.title.should.equal('Hubot')
    await person.handle.should.equal('@hubot')
    await person.email.should.equal('hubot@example.test')
    await person.isBot.should.be.true()
    await person.hasAvatar.should.be.false()
    await card.source.should.equal('From slack')
    assert.strictEqual(document.querySelectorAll('#ember-testing img').length, 0, 'no image element')
    assert.deepEqual(errors, [])
    assert.deepEqual(await axeViolations(), [])
  })

  test('BiscuitMessageCard shows the text, the author and the time', async function (assert) {
    const { card } = await show(
      specOf('BiscuitMessageCard', {
        type: 'message',
        body: 'The deploy is done.',
        author: { connector: 'slack', type: 'user', id: 'U123' },
        sentAt: '2026-12-11T09:00:00.000Z',
        connector: 'slack',
        url: 'https://acme.slack.example.test/archives/C1/p1',
      }),
    )

    await card.name.should.equal('BiscuitMessageCard')
    const message = card.record()
    await message.kind.should.equal('message')
    await message.body.should.equal('The deploy is done.')
    await message.author.should.equal('U123')
    await message.time.should.equal('2026-12-11T09:00:00.000Z')
    await message.linkHref.should.equal('https://acme.slack.example.test/archives/C1/p1')
    assert.deepEqual(errors, [])
    assert.deepEqual(await axeViolations(), [])
  })

  test('BiscuitThreadCard shows the title, the container and the resolved mark', async function (assert) {
    const { card } = await show(
      specOf('BiscuitThreadCard', {
        title: 'Deploy failed',
        container: '#ops',
        startedAt: '2026-12-10T08:00:00.000Z',
        resolved: true,
      }),
    )

    await card.name.should.equal('BiscuitThreadCard')
    const thread = card.record()
    await thread.kind.should.equal('thread')
    await thread.title.should.equal('Deploy failed')
    await thread.container.should.equal('In #ops')
    await thread.isResolved.should.be.true()
    await thread.hasLink.should.be.false()
    await card.source.should.be.null()
    assert.deepEqual(errors, [])
    assert.deepEqual(await axeViolations(), [])
  })

  test('BiscuitRepoCard shows the name, the visibility and the branch', async function (assert) {
    const { card } = await show(
      specOf('BiscuitRepoCard', {
        name: 'app',
        fullName: 'acme/app',
        description: 'The app.',
        private: true,
        defaultBranch: 'main',
        connector: 'github',
        url: 'https://github.com/acme/app',
      }),
    )

    await card.name.should.equal('BiscuitRepoCard')
    const repo = card.record()
    await repo.kind.should.equal('repo')
    await repo.title.should.equal('acme/app')
    await repo.visibility.should.equal('Private')
    await repo.branch.should.equal('Default branch: main')
    await repo.description.should.equal('The app.')
    assert.deepEqual(errors, [])
    assert.deepEqual(await axeViolations(), [])
  })

  test('BiscuitEventCard shows the time, the status and the people', async function (assert) {
    const { card } = await show(
      specOf('BiscuitEventCard', {
        type: 'event',
        title: 'Planning',
        start: '2026-03-09T16:00:00Z',
        end: '2026-03-09T17:00:00Z',
        timeZone: 'America/Vancouver',
        status: 'confirmed',
        transparency: 'busy',
        location: 'Room 4',
        meetingUrl: 'https://meet.example.test/abc',
        organizer: { name: 'Ada' },
        attendees: [{ name: 'Grace', response: 'tentative' }],
        recurrence: { rule: 'FREQ=WEEKLY;BYDAY=MO', exceptions: ['2026-03-16T16:00:00Z'] },
        connector: 'cal',
        url: 'https://cal.example.test/e/1',
      }),
    )

    await card.name.should.equal('BiscuitEventCard')
    const event = card.record()
    await event.kind.should.equal('event')
    await event.title.should.equal('Planning')
    await event.start.should.equal('2026-03-09T16:00:00Z')
    await event.eventStatus.should.equal('Confirmed')
    await event.transparency.should.equal('Busy')
    await event.repeats.should.be.true()
    await event.location.should.equal('Room 4')
    await event.meetingHref.should.equal('https://meet.example.test/abc')
    await event.organizer.should.equal('Organizer: Ada')
    await event.attendees.should.eql(['Grace (Maybe)'])
    await card.source.should.equal('From cal')
    assert.deepEqual(errors, [])
    assert.deepEqual(await axeViolations(), [])
  })

  test('markup in a prop of the model shows as text, in each card', async function (assert) {
    const spec: Spec = {
      root: 'list',
      elements: {
        // The list holds the six shared types as inline records.
        list: {
          type: 'BiscuitRecordList',
          props: {
            title: XSS,
            records: [
              { shared: { type: 'person', name: XSS, handle: XSS, email: XSS }, connector: XSS },
              { shared: { type: 'message', body: XSS, sentAt: XSS } },
              { shared: { type: 'thread', title: XSS, container: XSS } },
              {
                shared: { type: 'work-item', title: XSS, body: XSS, key: XSS, state: 'open', stateLabel: XSS, kind: XSS, labels: [XSS] },
              },
              { shared: { type: 'repo', name: XSS, fullName: XSS, description: XSS, defaultBranch: XSS } },
              {
                shared: { type: 'event', title: XSS, description: XSS, start: XSS, end: XSS, timeZone: XSS, status: 'confirmed', transparency: 'busy', location: XSS, meetingUrl: XSS, organizer: { name: XSS }, attendees: [{ name: XSS, response: 'accepted' }] },
              },
            ],
          },
        },
      },
      state: {},
    }
    const { card } = await show(spec)

    await card.listTitle.should.equal(XSS)
    await card.recordKinds.should.eql(['person', 'message', 'thread', 'work-item', 'repo', 'event'])
    await card.record(0).title.should.equal(XSS)
    await card.record(0).handle.should.equal(XSS)
    await card.record(1).body.should.equal(XSS)
    await card.record(2).title.should.equal(XSS)
    await card.record(3).body.should.equal(XSS)
    await card.record(3).labels.should.eql([XSS])
    await card.record(4).description.should.equal(XSS)
    await card.record(5).title.should.equal(XSS)
    await card.record(5).location.should.equal(XSS)
    await card.record(5).attendees.should.eql([`${XSS} (Accepted)`])
    await card.source.should.equal(`From ${XSS}`)
    await card.markupCount.should.equal(0)
    assert.strictEqual(document.querySelectorAll(MARKUP).length, 0)
    await settled()
    assert.strictEqual(flag(), undefined, 'no handler of the markup ran')
    assert.deepEqual(errors, [])
  })

  for (const [name, props] of [
    ['BiscuitPersonCard', { name: XSS, handle: XSS, email: XSS }],
    ['BiscuitMessageCard', { body: XSS }],
    ['BiscuitThreadCard', { title: XSS, container: XSS }],
    ['BiscuitWorkItemCard', { title: XSS, body: XSS, key: XSS, state: 'open', kind: XSS, labels: [XSS] }],
    ['BiscuitRepoCard', { name: XSS, description: XSS, defaultBranch: XSS }],
  ] as const) {
    test(`${name}: markup stays text`, async function (assert) {
      const { card } = await show(specOf(name, { ...props, connector: XSS }))

      assert.true((await card.text()).includes(XSS), 'the markup is in the page as text')
      await card.markupCount.should.equal(0)
      assert.strictEqual(document.querySelectorAll(MARKUP).length, 0)
      await settled()
      assert.strictEqual(flag(), undefined, 'no handler of the markup ran')
    })
  }

  for (const url of [
    'javascript:alert(document.cookie)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'data:text/html,<script>window.__biscuitXss = true</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//attacker.example.test/x',
    'not a url',
  ]) {
    test(`an address that is not http or https makes no link: ${url}`, async function (assert) {
      const spec: Spec = {
        root: 'list',
        elements: {
          list: {
            type: 'BiscuitRecordList',
            props: {
              records: [
                { shared: { type: 'person', name: 'A', avatarUrl: url }, url },
                { shared: { type: 'message', body: 'B' }, url },
                { shared: { type: 'thread', title: 'C' }, url },
                { shared: { type: 'work-item', title: 'D', state: 'open', kind: 'issue' }, url },
                { shared: { type: 'repo', name: 'E' }, url },
              ],
            },
          },
        },
        state: {},
      }
      const { card } = await show(spec)

      await card.recordCount.should.equal(5)
      await card.linkCount.should.equal(0)
      await card.imageCount.should.equal(0)
      assert.strictEqual(document.querySelectorAll(LINKS).length, 0)
      assert.strictEqual(flag(), undefined)
    })
  }

  test('an http and an https address make a link that opens safely', async function () {
    const { card } = await show(
      specOf('BiscuitRecordList', {
        records: [
          { shared: { type: 'repo', name: 'one' }, url: 'https://github.com/acme/one' },
          { shared: { type: 'repo', name: 'two' }, url: 'http://git.example.test/two' },
        ],
      }),
    )

    await card.linkCount.should.equal(2)
    await card.record(0).linkHref.should.equal('https://github.com/acme/one')
    await card.record(1).linkHref.should.equal('http://git.example.test/two')
    await card.record(1).linkRel.should.equal('noopener noreferrer')
    await card.record(1).linkTarget.should.equal('_blank')
  })

  test('<Render> removes one prop that is not listed, and the card still shows', async function (assert) {
    const { card, page } = await show(specOf('BiscuitRepoCard', { name: 'app', html: '<b>bold</b>' }))

    await page.fallbacks.should.eql([])
    await card.record().title.should.equal('app')
    assert.false((await card.text()).includes('bold'), 'the prop that is not listed is not shown')
  })

  test('<Render> shows its fallback for props that cannot be repaired', async function (assert) {
    const { page } = await show(specOf('BiscuitWorkItemCard', { title: 'A', kind: 'issue', state: 'closed' }))

    await page.fallbacks.should.eql(['main'])
    await page.elements.should.eql([])
    assert.strictEqual(errors.length > 0, true, '@onError got the problem')
  })
})
