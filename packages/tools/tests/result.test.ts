import { BiscuitError, UNTRUSTED_NOTICE, type Approval } from '@biscuit-ts/core'
import { describe, expect, it } from 'vitest'
import { errorResult, sanitizeOutput } from '../src/index.js'
import { byteLength, contentResult, pendingResult, plainResult } from '../src/result.js'
import { compactSchema, objectSchema } from '../src/schema.js'

describe('sanitizeOutput', () => {
  it('keeps an object that is in the output more than one time', () => {
    const user = { name: 'Ada' }
    expect(sanitizeOutput({ author: user, owner: user, all: [user, user] })).toEqual({
      author: user,
      owner: user,
      all: [user, user],
    })
    const loop: Record<string, unknown> = { name: 'loop' }
    loop['self'] = loop
    loop['list'] = [loop]
    expect(sanitizeOutput(loop)).toEqual({ name: 'loop', self: '[circular]', list: ['[circular]'] })
  })

  it('gives null for a date that is not valid, as JSON does', () => {
    expect(sanitizeOutput([new Date(0), new Date(Number.NaN)])).toEqual([
      '1970-01-01T00:00:00.000Z',
      null,
    ])
  })

  it('replaces what JSON cannot hold, and each credential', () => {
    const data = {
      fn: () => 1,
      symbol: Symbol('x'),
      gone: undefined,
      list: [undefined, 1n],
      buffer: new ArrayBuffer(3),
      view: new Uint8Array(4),
      nothing: null,
      token: 'abc',
      nested: { 'api-key': 'abc', password: 1, secret: { value: 'x' } },
    }
    expect(sanitizeOutput(data)).toStrictEqual({
      fn: null,
      symbol: null,
      list: [null, '1'],
      buffer: '[binary data, 3 bytes]',
      view: '[binary data, 4 bytes]',
      nothing: null,
      token: '[redacted]',
      nested: { 'api-key': '[redacted]', password: 1, secret: { value: 'x' } },
    })
    expect(sanitizeOutput({ token: 'abc' }, false)).toEqual({ token: 'abc' })
  })
})

describe('contentResult', () => {
  const options = (maxResultBytes: number, hint?: string) => ({
    maxResultBytes,
    redact: true,
    hint,
  })
  const items = Array.from({ length: 20 }, (_, id) => ({ id, body: 'x'.repeat(50) }))

  it('gives the full output up to the limit', () => {
    const full = contentResult({ a: 1 }, options(0))
    expect(full).toEqual({
      isError: false,
      status: 'done',
      text: JSON.stringify(full.structured),
      structured: { status: 'done', notice: UNTRUSTED_NOTICE, data: { a: 1 } },
      truncated: false,
    })
    const size = byteLength(full.text)
    expect(contentResult({ a: 1 }, options(size)).truncated).toBe(false)
    expect(contentResult({ a: 1 }, options(size - 1)).truncated).toBe(true)
  })

  it('shows the most items that fit, and drops the cursor', () => {
    for (const [data, list] of [
      [items, ''],
      [{ items, cursor: 'next', total: 20 }, 'items'],
    ] as const) {
      const result = contentResult(data, options(1000, 'Less.'), { list, fields: { action: 'a' } })
      const shown = result.structured['data'] as typeof items & { items?: typeof items }
      const count = (shown.items ?? shown).length
      expect(count).toBeGreaterThan(0)
      expect(result.structured).toStrictEqual({
        status: 'done',
        action: 'a',
        truncated: true,
        truncation: `[truncated] The output was too long. It shows the first ${count} of 20 items. Less.`,
        notice: UNTRUSTED_NOTICE,
        data: list === '' ? items.slice(0, count) : { items: items.slice(0, count), total: 20 },
      })
      expect(byteLength(result.text)).toBeLessThanOrEqual(1000)
      // One more item does not fit. An item has 65 bytes, and a comma.
      expect(byteLength(result.text) + 66).toBeGreaterThan(1000)
    }
  })

  it('cuts the text when no item fits, or when the list is not a list', () => {
    const big = [{ body: '"'.repeat(4000) }]
    for (const [data, list] of [
      [big, ''],
      [{ items: big }, 'items'],
      [{ items: big[0] }, 'items'],
      [big, 'items'],
      ['"'.repeat(4000), undefined],
      [{ items: [], more: big }, 'items'],
    ] as const) {
      const { structured, text, truncated } = contentResult(data, options(700), { list })
      expect(truncated).toBe(true)
      expect(byteLength(text)).toBeLessThanOrEqual(700)
      expect(JSON.stringify(data)).toContain(structured['data'])
      expect((structured['data'] as string).length).toBeGreaterThan(50)
      expect(structured['truncation']).toBe(
        `[truncated] The output was ${byteLength(JSON.stringify(data))} bytes. The limit is 700 bytes. ` +
          '"data" holds the start of the JSON text, and it is not complete. ' +
          'Ask for less: a smaller page size, a filter, or one record in place of a list.',
      )
    }
    expect(contentResult(undefined, options(10)).structured['data']).toBe('')
  })
})

describe('plainResult', () => {
  it('cuts a result that is too long, with the hint', () => {
    const data = { actions: 'é'.repeat(1000) }
    const options = { maxResultBytes: 600, redact: true }
    expect(plainResult(data, { ...options, maxResultBytes: 0 }).structured).toEqual({
      status: 'done',
      ...data,
    })
    const cut = plainResult(data, options)
    expect(cut).toMatchObject({ status: 'done', truncated: true, isError: false })
    expect(byteLength(cut.text)).toBeLessThanOrEqual(600)
    expect(JSON.stringify(data)).toContain(cut.structured['partial'])
    expect((cut.structured['partial'] as string).length).toBeGreaterThan(20)
    expect(cut.structured['truncation']).toBe(
      `[truncated] The output was ${byteLength(JSON.stringify(data))} bytes. The limit is 600 bytes. ` +
        'Ask for less: a smaller page size, a filter, or one record in place of a list.',
    )
    expect(plainResult(data, { ...options, hint: 'Less.' }).structured['truncation']).toMatch(
      /The limit is 600 bytes\. Less\.$/,
    )
  })
})

describe('pendingResult', () => {
  it('gives the reason only when there is one', () => {
    const approval = { id: 'a1', action: 'x.y', risk: 'write' } as Approval
    expect(pendingResult(approval).structured).not.toHaveProperty('reason')
    expect(
      pendingResult({ ...approval, reason: 'r'.repeat(600) }).structured['reason'],
    ).toHaveLength(500)
  })
})

describe('errorResult', () => {
  const structured = (...args: ConstructorParameters<typeof BiscuitError>) =>
    errorResult(new BiscuitError(...args)).structured

  it('gives the issues of an input, 20 at most', () => {
    const errors = Array.from({ length: 30 }, (_, path) => ({ path }))
    expect(structured('INVALID_INPUT', 'Bad.', { details: { errors } })).toStrictEqual({
      status: 'error',
      code: 'INVALID_INPUT',
      message: 'Bad.',
      issues: errors.slice(0, 20),
      hint: 'Correct the input and call the tool again.',
    })
    expect(structured('INVALID_INPUT', 'Bad.', { details: { errors: 'x' } })).not.toHaveProperty(
      'issues',
    )
  })

  it('gives the text and the errors of the service as untrusted content', () => {
    expect(
      structured('UPSTREAM', 'Down.', { status: 502, details: { body: 'b'.repeat(600) } }),
    ).toStrictEqual({
      status: 'error',
      code: 'UPSTREAM',
      message: 'Down.',
      upstreamStatus: 502,
      upstream: { notice: UNTRUSTED_NOTICE, data: `${'b'.repeat(499)}…` },
    })
    const errors = Array.from({ length: 12 }, (_, path) => ({ path, token: 'abc' }))
    expect(structured('UPSTREAM', 'Down.', { details: { errors, body: 'b' } })['upstream']).toEqual(
      {
        notice: UNTRUSTED_NOTICE,
        data: errors.slice(0, 10).map(({ path }) => ({ path, token: '[redacted]' })),
      },
    )
    expect(structured('REFUSED', 'No.', { details: { errors } })).toStrictEqual({
      status: 'error',
      code: 'REFUSED',
      message: 'No.',
      hint: 'The policy of the host app refused this call. Do not try it again.',
    })
  })

  it('gives the time to try again only when the service gave one', () => {
    const at = (rateLimit: unknown) =>
      structured('RATE_LIMITED', 'Slow.', { details: { rateLimit } })['retryAt']
    expect(at({ remaining: 0, resetAt: '2026-01-01T00:00:00Z' })).toBe('2026-01-01T00:00:00Z')
    expect(at({ remaining: 0 })).toBeUndefined()
    expect(at('soon')).toBeUndefined()
    expect(structured('CONFIG', 'x', { details: 'text' as never })).toStrictEqual({
      status: 'error',
      code: 'CONFIG',
      message: 'x',
    })
  })
})

describe('compactSchema', () => {
  it('keeps the types, the keys and the enums, and cuts what is long', () => {
    const text = 'd'.repeat(200)
    const schema = {
      type: 'object',
      title: 'gone',
      description: ` ${text} `,
      required: ['a'],
      additionalProperties: false,
      properties: {
        a: { enum: Array.from({ length: 25 }, (_, index) => index), description: 1 },
        b: { enum: Array.from({ length: 20 }, (_, index) => index), default: 1, minimum: 0 },
        c: { type: 'array', items: { type: 'string', pattern: 'x' } },
        d: { anyOf: [{ type: 'string' }, 'x'], oneOf: [], allOf: 'x', items: 'x' },
        e: 'x',
        f: { additionalProperties: true, required: 'x', properties: 'x', const: 1, format: 'f' },
      },
    }
    expect(compactSchema(schema)).toStrictEqual({
      type: 'object',
      description: `${'d'.repeat(119)}…`,
      required: ['a'],
      additionalProperties: false,
      properties: {
        a: { enum: [...Array.from({ length: 20 }, (_, index) => index), '…'] },
        b: { enum: Array.from({ length: 20 }, (_, index) => index), default: 1, minimum: 0 },
        c: { type: 'array', items: { type: 'string' } },
        d: { anyOf: [{ type: 'string' }, {}], oneOf: [] },
        e: {},
        f: { const: 1, format: 'f' },
      },
    })
  })

  it('stops at the depth', () => {
    const deep = (levels: number): Record<string, unknown> =>
      levels === 0 ? { type: 'string' } : { type: 'object', properties: { p: deep(levels - 1) } }
    const cut = (levels: number): Record<string, unknown> =>
      levels === 0 ? { type: 'object' } : { type: 'object', properties: { p: cut(levels - 1) } }
    expect(compactSchema(deep(9))).toEqual(cut(3))
    expect(compactSchema(deep(9), 1)).toEqual(cut(1))
    const nested = (key: string) => ({ [key]: [{ [key]: [{ type: 'string', [key]: [] }] }] })
    for (const key of ['anyOf', 'oneOf', 'allOf']) {
      expect(compactSchema(nested(key), 1)).toEqual({ [key]: [{}] })
    }
    expect(compactSchema({ items: { items: { type: 'string' } } }, 1)).toEqual({ items: {} })
  })

  it('reads a local $ref, and gives an empty schema for one that is not there', () => {
    const schema = {
      $defs: { 'a/b~c': { type: 'string' }, list: [{ type: 'number' }] },
      properties: {
        a: { $ref: '#/$defs/a~1b~0c' },
        b: { $ref: '#/$defs/none/deeper' },
        c: { $ref: 'https://x.test/schema', type: 'number' },
        d: { $ref: 1, type: 'boolean' },
        e: { $ref: '#/$defs/constructor' },
      },
    }
    expect(compactSchema(schema)).toEqual({
      properties: {
        a: { type: 'string' },
        b: {},
        c: { type: 'number' },
        d: { type: 'boolean' },
        e: {},
      },
    })
  })
})

describe('objectSchema', () => {
  it('puts the type object at the root', () => {
    const schema = { type: 'object', properties: {} }
    expect(objectSchema(schema)).toBe(schema)
    expect(objectSchema({ anyOf: [] })).toEqual({ anyOf: [], type: 'object' })
  })
})

describe('a limit that is shorter than the marker', () => {
  it('gives no data, and it does not run for ever', () => {
    const options = { maxResultBytes: 10, redact: true }
    expect(contentResult('x'.repeat(100), options).structured['data']).toBe('')
    expect(plainResult({ text: 'x'.repeat(100) }, options).structured['partial']).toBe('')
  })
})
