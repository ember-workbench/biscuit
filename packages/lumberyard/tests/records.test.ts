import { describe, expect, it } from 'vitest'
import {
  commentToRecord,
  documentToRecord,
  noteUrl,
  rateLimit,
  resource,
  resources,
  threadsToRecords,
  threadToRecord,
  userToRecord,
  type Resource,
} from '../src/index.js'

const item = (
  type: string,
  attributes: Record<string, unknown> = {},
  relationships: Record<string, unknown> = {},
): Resource => ({ type, id: '1', attributes, relationships })
const one = (type: string, id: string) => ({ data: { type, id } })
const ref = (type: string, id: string) => ({ connector: 'lumberyard', type, id })
const APP = { appUrl: 'https://kb.test/', org: 'acme' }

describe('documentToRecord', () => {
  it('gives an unknown status the state open, also a name that each object has', () => {
    for (const status of ['parked', 'constructor', '__proto__']) {
      expect(documentToRecord(item('document', { status })).shared).toMatchObject({
        state: 'open',
        stateLabel: status,
      })
    }
  })
})

describe('rateLimit', () => {
  const at = (value: string) =>
    rateLimit({ status: 429, headers: new Headers({ 'retry-after': value }) })

  it('gives no reset time for a wait that is not a time', () => {
    for (const value of ['', 'soon', '1e300']) expect(at(value)).toEqual({ remaining: 0 })
  })
})
