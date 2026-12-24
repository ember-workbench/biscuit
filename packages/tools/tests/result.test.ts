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
})
