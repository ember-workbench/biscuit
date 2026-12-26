// The pure functions of the tool components: the views of a tool output, the records, the
// groups of links and the map of components. No component renders here.
import { module, test } from 'qunit'
import {
  BiscuitActionTool,
  MAX_LINKED_RECORDS,
  biscuitToolComponentFor,
  biscuitToolComponents,
  biscuitToolComponentsFor,
  groupLinks,
  hasCursor,
  linksOf,
  readToolResult,
  recordsOf,
} from '@biscuit-ts/marquetry'

const NOTICE = 'Data of a service.'
const done = { status: 'done', notice: NOTICE, data: 1 }
const view = { kind: 'done', data: 1, truncated: false, partial: false }

module('marquetry | readToolResult', function () {
  test('takes each form that a transport gives', function (assert) {
    const text = JSON.stringify(done)
    for (const output of [
      done,
      text,
      { structured: done },
      { structuredContent: done },
      { content: [{ type: 'image' }, null, { type: 'text', text: 1 }, { type: 'text', text }] },
      JSON.stringify({ structured: done }),
      { notice: NOTICE, data: 1 },
    ]) {
      assert.deepEqual(readToolResult(output), view as never, JSON.stringify(output))
    }
  })

  test('gives another value back as unknown', function (assert) {
    const nested = (levels: number): unknown =>
      levels === 0
        ? done
        : { content: [{ type: 'text', text: JSON.stringify(nested(levels - 1)) }] }
    for (const value of [
      undefined,
      null,
      1,
      'text',
      '[1]',
      [done],
      {},
      { data: 1 },
      { data: 1, notice: 2 },
      { notice: NOTICE },
      { status: 'pending' },
      { status: 'approved', approvalId: 'a1' },
      { content: [{ type: 'image', text: JSON.stringify(done) }] },
      { status: 'pending_approval', approvalId: '' },
      { status: 'later', content: [{ type: 'text', text: JSON.stringify(done) }] },
      { content: [] },
      { content: 'x' },
    ]) {
      assert.deepEqual(readToolResult(value), { kind: 'unknown', value }, JSON.stringify(value))
    }
    assert.strictEqual(readToolResult(nested(2)).kind, 'done')
    assert.strictEqual(readToolResult(nested(3)).kind, 'unknown', 'too many texts in a text')
  })

  test('reads a pending result', function (assert) {
    const pending = { kind: 'pending', approvalId: 'a1' } as const
    assert.deepEqual(readToolResult({ status: 'pending', approvalId: 'a1' }), pending)
    assert.deepEqual(
      readToolResult({ status: 'pending_approval', approvalId: 'a1', action: 'x.y' }),
      {
        ...pending,
        action: 'x.y',
      },
    )
  })

  test('reads an error, and cuts a long text', function (assert) {
    assert.deepEqual(readToolResult({ status: 'error' }), {
      kind: 'error',
      code: 'ERROR',
      message: 'The tool failed.',
    })
    const long = 'x'.repeat(600)
    assert.deepEqual(readToolResult({ status: 'error', code: long, message: long, hint: long }), {
      kind: 'error',
      code: `${long.slice(0, 40)}…`,
      message: `${long.slice(0, 500)}…`,
      hint: `${long.slice(0, 500)}…`,
    })
    const exact = 'x'.repeat(500)
    assert.deepEqual(readToolResult({ status: 'error', code: 'A', message: exact, hint: '' }), {
      kind: 'error',
      code: 'A',
      message: exact,
    })
  })

  test('reads a done result', function (assert) {
    assert.deepEqual(
      readToolResult({ status: 'done', total: 2, truncated: true, truncation: 'x' }),
      {
        kind: 'done',
        data: { total: 2 },
        truncated: true,
        partial: false,
      },
    )
    assert.deepEqual(
      readToolResult({ status: 'done', action: 'x.y', data: '{"a', truncated: true }),
      {
        kind: 'done',
        action: 'x.y',
        data: '{"a',
        truncated: true,
        partial: true,
      },
    )
    assert.deepEqual(readToolResult({ status: 'done', data: 'text', truncated: 'yes' }), {
      kind: 'done',
      data: 'text',
      truncated: false,
      partial: false,
    })
  })
})

module('marquetry | recordsOf, linksOf and hasCursor', function () {
  const ref = { connector: 'acme', type: 'issue', id: '1' }

  test('reads the records, the hits or one record', function (assert) {
    const one = { key: '0:acme:issue:1', record: { ...ref, data: null } }
    assert.deepEqual(recordsOf(ref), [one])
    assert.deepEqual(recordsOf({ hits: [ref] }), [one])
    assert.deepEqual(recordsOf({ records: [], hits: [ref] }), [])
    const shared = { type: 'person', name: 'Ada' }
    assert.deepEqual(
      recordsOf({
        records: [
          { ...ref, id: '' },
          'x',
          { ...ref, title: 'T', url: 'https://x', shared, snippet: 'S' },
        ],
      }),
      [
        {
          key: '2:acme:issue:1',
          record: { ...ref, data: null, title: 'T', url: 'https://x', shared: shared as never },
          snippet: 'S',
        },
      ],
    )
    const odd = { ...ref, title: 1, url: null, shared: { type: 1 }, snippet: '' }
    assert.deepEqual(recordsOf(odd), [one])
    for (const data of ['x', { hits: 1 }, { ...ref, type: undefined }])
      assert.strictEqual(recordsOf(data), undefined)
  })

  test('reads the links and the cursor', function (assert) {
    assert.deepEqual(linksOf({ links: [1] }), [1])
    for (const data of ['x', {}, { links: 'x' }]) assert.strictEqual(linksOf(data), undefined)
    assert.true(hasCursor({ cursor: 'a' }))
    for (const data of ['x', {}, { cursor: '' }]) assert.false(hasCursor(data))
  })
})

module('marquetry | groupLinks', function () {
  const at = (connector: string, id: string) => ({ connector, type: 'issue', id })
  const item = (connector: string, id: string, relation: string) => ({
    key: JSON.stringify([connector, 'issue', id, relation]),
    ref: at(connector, id),
    relation,
  })

  test('gives the other end of each link one time, in groups', function (assert) {
    const me = at('a', '1')
    const links = [
      { from: me, to: at('b', '2'), relation: 'mentions' },
      { from: at('b', '3'), to: me, relation: 'mentions' },
      { from: me, to: at('b', '2'), relation: 'mentions' },
      { from: me, to: at('b', '2'), relation: 'same-person' },
      { from: me, to: at('a', '4') },
      { from: me },
      { from: 'x', to: me },
      null,
    ]
    assert.deepEqual(groupLinks(links, me), [
      {
        connector: 'b',
        items: [
          item('b', '2', 'mentions'),
          item('b', '3', 'mentions'),
          item('b', '2', 'same-person'),
        ],
      },
      { connector: 'a', items: [item('a', '4', 'linked')] },
    ])
    assert.deepEqual(
      groupLinks(links.slice(1, 2)).map(group => group.items[0]?.ref),
      [me],
      'with no record: the `to` end',
    )
    const near = [
      { ...me, id: '9' },
      { ...me, type: 'x' },
      { ...me, connector: 'z' },
    ]
    for (const to of near) {
      assert.deepEqual(groupLinks([{ from: at('b', '2'), to }], me)[0]?.items[0]?.ref, to)
    }
  })

  test('stops at the limit', function (assert) {
    const links = Array.from({ length: MAX_LINKED_RECORDS + 5 }, (_, id) => ({
      from: at('a', '1'),
      to: at('b', String(id)),
    }))
    assert.strictEqual(groupLinks(links)[0]?.items.length, MAX_LINKED_RECORDS)
  })
})

module('marquetry | the map of tool components', function () {
  test('gives a component for each tool of one action', function (assert) {
    const map = biscuitToolComponentsFor([
      'github_issues_create',
      { name: 'slack_post' },
      '',
      { name: 1 } as never,
      'biscuit_find_actions',
    ])
    assert.deepEqual(Object.keys(map), [
      ...Object.keys(biscuitToolComponents),
      'github_issues_create',
      'slack_post',
    ])
    assert.strictEqual(map['slack_post'], BiscuitActionTool)
    assert.true(Object.isFrozen(map))
    const only = biscuitToolComponentsFor(['a_x', 'b_x'], { only: name => name.startsWith('a') })
    assert.true('a_x' in only)
    assert.false('b_x' in only)
  })

  test('gives the component of one name', function (assert) {
    assert.strictEqual(
      biscuitToolComponentFor('biscuit_query'),
      biscuitToolComponents['biscuit_query'],
    )
    assert.strictEqual(biscuitToolComponentFor('biscuit_find_actions'), undefined)
    assert.strictEqual(biscuitToolComponentFor('constructor'), BiscuitActionTool)
  })
})
