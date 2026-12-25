import { describe, expect, test } from 'vitest'
import { linksUrl, parseUrl, queryUrl, recordUrl, recordsUrl } from '../src/index.js'

const ref = { connector: 'a/b', type: 'c?d', id: 'é #1' }

describe('parseUrl', () => {
  test('reads each URL that the builders write', () => {
    expect(parseUrl(recordUrl(ref))).toStrictEqual({ kind: 'record', ref, options: {} })
    const options = { view: 'native', include: true } as const
    expect(parseUrl(recordUrl(ref, options))).toStrictEqual({ kind: 'record', ref, options })
    expect(parseUrl(linksUrl(ref))).toStrictEqual({ kind: 'links', ref })
    expect(parseUrl(recordsUrl([ref, ref]))).toStrictEqual({ kind: 'records', refs: [ref, ref] })
    expect(parseUrl(recordsUrl([]))).toStrictEqual({ kind: 'records', refs: [] })
    const query = { search: 'a&b?c', limit: 1 }
    expect(parseUrl(queryUrl(query, { view: 'shared', include: false }))).toStrictEqual({
      kind: 'query',
      query,
      options: { view: 'shared' },
    })
  })

  test('gives undefined for each other URL', () => {
    for (const url of [
      'https://app.test/record/a/b/c',
      'biscuit:',
      'biscuit:query',
      'biscuit:query?q=x',
      'biscuit:query?q=[1]',
      'biscuit:queries?q={}',
      'biscuit:records?ref=a:b:c&ref=a',
      'biscuit:record/a/b',
      'biscuit:record/a/b/c/d',
      'biscuit:record/a//c',
      'biscuit:record//b/c',
      'biscuit:record/a/b/',
      'biscuit:record/a/b/%zz',
      'biscuit:links/a/b',
      'biscuit:link/a/b/c',
    ]) {
      expect(parseUrl(url), url).toBeUndefined()
    }
    expect(parseUrl('biscuit:record/a/b/c?view=odd&include=2')).toStrictEqual({
      kind: 'record',
      ref: { connector: 'a', type: 'b', id: 'c' },
      options: {},
    })
  })
})
