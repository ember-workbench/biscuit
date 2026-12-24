import { describe, expect, it } from 'vitest'
import { sanitizeOutput } from '../src/index.js'
import { contentResult, plainResult } from '../src/result.js'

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
})

describe('a limit that is shorter than the marker', () => {
  it('gives no data, and it does not run for ever', () => {
    const options = { maxResultBytes: 10, redact: true }
    expect(contentResult('x'.repeat(100), options).structured['data']).toBe('')
    expect(plainResult({ text: 'x'.repeat(100) }, options).structured['partial']).toBe('')
  })
})
