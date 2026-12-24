import { describe, expect, it } from 'vitest'
import { fakeService, holdsSecret } from '../src/index.js'

const BASE = 'https://api.widgets.test/v1'

describe('holdsSecret', () => {
  const pem = '-----BEGIN KEY-----\nabc"def\\ghi\n-----END KEY-----'

  it('finds a secret with a line break or a quote in a JSON value', () => {
    expect(holdsSecret({ meta: { key: pem } }, [pem])).toBe(true)
    expect(holdsSecret(Object.assign(new Error('no'), { details: { key: pem } }), [pem])).toBe(true)
    expect(holdsSecret({ meta: { key: 'abc' } }, [pem])).toBe(false)
  })

  it('finds such a secret in a JSON body that goes to another origin', async () => {
    const service = fakeService({ baseUrl: BASE })
    service.on('POST', 'https://other.test/x', { ok: true })
    await service.fetch('https://other.test/x', {
      method: 'POST',
      body: JSON.stringify({ key: pem }),
    })
    expect(service.authLeaks([pem])).toHaveLength(1)
  })
})
