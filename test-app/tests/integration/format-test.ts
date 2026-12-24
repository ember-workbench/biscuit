import { module, test } from 'qunit'
import {
  backfillSummary,
  connectReturn,
  fieldsOf,
  parseSyncIssue,
  safeUrl,
  syncRow,
  waitText,
} from '@biscuit-ts/ember'
import { syncState } from 'test-app/tests/helpers/fixtures'

const NOW = Date.parse('2026-12-11T10:00:00.000Z')
const at = (minutes: number): string => new Date(NOW + minutes * 60_000).toISOString()

module('format', function () {
  test('connectReturn: reads the connector and the connection, or the error', function (assert) {
    const none = { kind: 'none' }
    for (const url of [undefined, '', 'http://[', '/x', '/x?connector=', '/x?connector=a']) {
      assert.deepEqual(connectReturn(url), none, String(url))
    }
    assert.deepEqual(connectReturn('/x?connector=a&connection='), none)
    assert.deepEqual(connectReturn(new URL('http://a.test/?connector=a&connection=b')), {
      kind: 'connected',
      connector: 'a',
      connectionId: 'b',
    })
    assert.deepEqual(connectReturn('?connector=a&connection=b&error=refused'), {
      kind: 'error',
      connector: 'a',
      code: 'refused',
      message: 'The connection was refused.',
    })
    for (const code of ['', 'odd', 'constructor']) {
      assert.deepEqual(connectReturn(`?connector=a&error=${code}`), {
        kind: 'error',
        connector: 'a',
        code: 'unknown',
        message: 'The connection did not complete.',
      })
    }
  })

  test('syncRow: says what the problem is, and when the next runs are', function (assert) {
    const row = (error?: string) =>
      syncRow({ connectionId: 'c', resource: 'r', phase: 'poll', records: 1, error } as never, NOW)
    assert.deepEqual(row(), {
      resource: 'r',
      phase: 'poll',
      phaseLabel: 'Polling',
      records: 1,
      issue: { kind: 'none' },
      issueText: '',
    })
    assert.strictEqual(row('failed 1 time: x').issueText, 'Failed 1 time. Last error: x')
    assert.strictEqual(row('failed 3 times: ').issueText, 'Failed 3 times in a row.')
    assert.strictEqual(row('odd').issueText, 'Failed 1 time. Last error: odd')
    const waits = row(`rate-limited until ${at(5)}`)
    assert.strictEqual(waits.waitUntil, at(5))
    assert.strictEqual(waits.issueText, 'Waits for the rate limit of the service: about 5 minutes.')
    assert.strictEqual(
      row(`rate-limited until ${at(-5)}`).issueText,
      'Waited for the rate limit of the service. The next run starts soon.',
    )
    assert.strictEqual(parseSyncIssue('rate-limited until soon').kind, 'failed')
    const full = syncRow(syncState({ phase: 'backfill' }), NOW)
    assert.strictEqual(full.phaseLabel, 'Backfill')
    assert.strictEqual(full.lastRunAt, '2026-12-11T09:55:00.000Z')
    assert.strictEqual(full.nextRunAt, '2026-12-11T10:05:00.000Z')
  })

  test('waitText: rounds to minutes and hours', function (assert) {
    const texts = [-1, 0, 0.4, 1, 89, 90, 200].map(minutes => waitText(at(minutes), NOW))
    assert.deepEqual(texts, [
      undefined,
      undefined,
      'less than a minute',
      'about 1 minute',
      'about 89 minutes',
      'about 2 hours',
      'about 3 hours',
    ])
    assert.strictEqual(waitText('soon', NOW), undefined)
  })

  test('backfillSummary: a percent only with a total, and 100 only at the end', function (assert) {
    const busy = [
      { phase: 'poll', records: 900 },
      { phase: 'backfill', records: 100 },
    ] as const
    assert.deepEqual(backfillSummary(busy), {
      active: true,
      resourcesDone: 1,
      resourcesTotal: 2,
      records: 1000,
      text:
        '1 of 2 started resources finished. 1,000 records read. ' +
        'Progress is not known: the service gives no total.',
    })
    for (const total of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.strictEqual(backfillSummary(busy, total).percent, undefined)
    }
    assert.strictEqual(backfillSummary(busy, 3000).percent, 33)
    assert.strictEqual(backfillSummary(busy, 10).percent, 99)
    const done = backfillSummary([{ phase: 'poll', records: 1 }], 2000)
    assert.strictEqual(done.percent, 100)
    assert.strictEqual(
      done.text,
      '1 of 1 started resource finished. 1 record read. 100% of about 2,000.',
    )
  })

  test('fieldsOf and safeUrl: plain text, and only web addresses', function (assert) {
    assert.deepEqual(fieldsOf(null), [])
    assert.deepEqual(
      fieldsOf({ a: undefined, b: 5, c: [1] }).map(field => [field.text, field.isStructured]),
      [
        ['', false],
        ['5', false],
        ['[\n  1\n]', true],
      ],
    )
    const [long] = fieldsOf('x'.repeat(241))
    assert.strictEqual(long?.preview, `${'x'.repeat(240)}…`)
    assert.strictEqual(fieldsOf('a\n'.repeat(9))[0]?.preview, `${'a\n'.repeat(7)}a…`)
    assert.strictEqual(safeUrl('javascript:alert(1)'), undefined)
    assert.strictEqual(safeUrl('no address'), undefined)
    assert.strictEqual(safeUrl('http://a.test'), 'http://a.test/')
  })
})
