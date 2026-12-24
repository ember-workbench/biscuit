// Fixture files. Each one says where its payload came from, so nobody takes an invented
// payload for a recorded one.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { isPlainObject, isString } from '@sindresorhus/is'
import { reply, type FakeReply } from './reply.js'

/**
 * Where a payload came from.
 * - `recorded`: a real response or event of the service, with the secrets removed.
 * - `schema-example`: an example in the published schema of the service.
 * - `vendor-sdk`: a sample or a type of the SDK of the vendor.
 * - `hand-made`: a person or an agent wrote it. It proves nothing about the service.
 */
export type FixtureSourceKind = 'recorded' | 'schema-example' | 'vendor-sdk' | 'hand-made'

export interface FixtureSource {
  readonly kind: FixtureSourceKind
  /** The file, the URL or the schema pointer. Needed for each kind but `hand-made`. */
  readonly from?: string
  readonly note?: string
}

const KINDS = new Set(['recorded', 'schema-example', 'vendor-sdk', 'hand-made'])

/** One fixture: a body with its source, and a status and headers for a response or an event. */
export class Fixture<T = unknown> {
  readonly name: string
  readonly source: FixtureSource
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: T

  constructor(
    name: string,
    value: {
      source: FixtureSource
      status?: number
      headers?: Readonly<Record<string, string>>
      body: T
    },
  ) {
    this.name = name
    this.source = value.source
    this.status = value.status ?? 200
    this.headers = value.headers ?? {}
    this.body = value.body
  }

  /** The fixture as a response of the fake service. */
  reply(): FakeReply {
    return reply(this.body, { status: this.status, headers: this.headers })
  }
}

/** Makes a fixture in code. Use it for a payload that a test builds. */
export function fixture<T>(
  body: T,
  source: FixtureSource = { kind: 'hand-made' },
  init: { status?: number; headers?: Readonly<Record<string, string>>; name?: string } = {},
): Fixture<T> {
  return new Fixture(init.name ?? 'inline', { source, body, ...init })
}

/** Throws when the source of the payload is not known. */
function checkSource(name: string, source: unknown): void {
  if (!isPlainObject(source) || !isString(source.kind) || !KINDS.has(source.kind)) {
    throw new Error(
      `Fixture ${name}: "source.kind" must be recorded, schema-example, vendor-sdk or hand-made.`,
    )
  }
  if (source.kind !== 'hand-made' && (!isString(source.from) || source.from.trim() === '')) {
    throw new Error(`Fixture ${name}: a ${source.kind} fixture needs "source.from".`)
  }
}

function parseFixture(name: string, value: unknown): Fixture {
  if (!isPlainObject(value)) throw new Error(`Fixture ${name}: the file must hold an object.`)
  checkSource(name, value.source)
  if (!('body' in value)) throw new Error(`Fixture ${name}: "body" is missing.`)
  if (value.status !== undefined && !Number.isInteger(value.status)) {
    throw new Error(`Fixture ${name}: "status" must be a number.`)
  }
  if (value.headers !== undefined && !isPlainObject(value.headers)) {
    throw new Error(`Fixture ${name}: "headers" must be an object.`)
  }
  return new Fixture(name, value as unknown as ConstructorParameters<typeof Fixture>[1])
}

/**
 * Reads one fixture file:
 * `{ "source": { "kind": "...", "from": "..." }, "status"?: 200, "headers"?: {}, "body": ... }`.
 */
export function recordedFixture<T = unknown>(file: string): Fixture<T> {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`Fixture ${file}: cannot read the file (${(error as Error).message}).`, {
      cause: error,
    })
  }
  return parseFixture(file, value) as Fixture<T>
}

/**
 * Reads each `.json` file below a directory. The key is the path with no extension and with
 * `/` between the parts: `issues/list.page-1`.
 */
export function loadFixtures(dir: string): Record<string, Fixture> {
  const out: Record<string, Fixture> = {}
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry)
      if (statSync(path).isDirectory()) walk(path)
      else if (entry.endsWith('.json')) {
        const key = relative(dir, path).slice(0, -'.json'.length).split(sep).join('/')
        out[key] = recordedFixture(path)
      }
    }
  }
  walk(dir)
  return out
}
