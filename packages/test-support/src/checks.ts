// The checks of the connector conformance suite. Each check returns a list of problems, and
// each problem names the action, the resource or the fixture at fault. `connectorConformance`
// (in `conformance.ts`) turns each check into a vitest test.
import { isArray, isFunction } from '@sindresorhus/is'
import {
  defineConnector,
  type Connection,
  type Connector,
  type Credentials,
  type Json,
  type RecordRef,
} from '@biscuit-ts/core'
import { checkOAuth, checkTokenAuth } from './checks-auth.js'
import { errorText, secretValuesOf, type Add, type Env } from './checks-env.js'
import { checkLeaks, checkOrigin, checkRefresh } from './checks-http.js'
import { checkPatterns, checkSamples } from './checks-references.js'
import {
  checkAuthSpecs,
  checkInputs,
  checkMeta,
  checkNames,
  checkParity,
  checkRisks,
} from './checks-static.js'
import { checkFetch, checkPull, checkResume } from './checks-sync.js'
import { checkDelivery, checkSignature, checkWebhookChanges } from './checks-webhooks.js'
import type { FakeService, FakeServiceOptions } from './fake-service.js'
import type { WebhookScheme, WebhookSigner } from './webhooks.js'

export { adversarialTexts, patternEndsInTime } from './checks-references.js'

export type CheckId =
  | 'define'
  | 'actions.names'
  | 'actions.meta'
  | 'actions.input'
  | 'actions.risk'
  | 'parity'
  | 'auth.specs'
  | 'auth.oauth'
  | 'auth.token'
  | 'http.origin'
  | 'http.refresh'
  | 'http.leak'
  | 'webhooks.signature'
  | 'webhooks.delivery'
  | 'webhooks.changes'
  | 'sync.pull'
  | 'sync.resume'
  | 'sync.fetch'
  | 'references.pattern'
  | 'references.samples'

export interface Problem {
  readonly check: CheckId
  /** The action, the resource, the auth spec or the fixture at fault. */
  readonly subject: string
  readonly message: string
}

/** One webhook event of the service. A `Fixture` fits. */
export interface WebhookFixture {
  readonly name: string
  /** The event body. A value that is not a string is sent as JSON. */
  readonly body: unknown
  /** The other headers of the event, for example `x-github-event`. */
  readonly headers?: Readonly<Record<string, string>>
  readonly query?: Readonly<Record<string, string>>
}

export interface WebhookCheckOptions {
  /** A built-in scheme, or a function that returns the signature headers. */
  readonly scheme: WebhookScheme | WebhookSigner
  /** The value of the signing secret. Also put it in `secrets`, under the name the connector reads. */
  readonly secret: string
  /** The signature header, for the "missing header" check. Needed with a custom scheme. */
  readonly signatureHeader?: string
  /** `true` when a custom scheme signs a timestamp. Built-in schemes know it. */
  readonly timestamped?: boolean
  /** How old the stale request is, in seconds. Default 3600. */
  readonly staleSeconds?: number
  /** Changes the body before it is signed, for a timestamp in the body. */
  readonly prepareBody?: (body: unknown, timestamp: Date) => unknown
  /** The least number of changes that each fixture must give. Default 0. */
  readonly minChanges?: number
}

export interface SyncCheckOptions {
  /** The record to read again with `fetch`. Default: the first record of the pull. `false`: skip. */
  readonly refetch?: RecordRef | false
  /** `true` when the service has one page only, so no middle cursor exists. */
  readonly singlePage?: boolean
  readonly maxPages?: number
}

export interface ConformanceOptions {
  /** Adds the routes and the fixtures to the fake service. Runs for each check. */
  readonly routes?: (service: FakeService) => void
  /** Options of the fake service: `openapi`, `graphqlSchema`, `graphqlPath`, `baseUrl`. */
  readonly service?: Partial<FakeServiceOptions>
  /** The secrets of the connector, by name. `clientId` and `clientSecret` have fake defaults. */
  readonly secrets?: Readonly<Record<string, string>>
  readonly settings?: Readonly<Record<string, Json>>
  /** Fields of the test connection, for example `account` or `meta`. */
  readonly connection?: Partial<Omit<Connection, 'createdAt' | 'updatedAt' | 'connector'>>
  /** The credentials of the test connection. Default: the fake access token. */
  readonly credentials?: Credentials
  /** Other origins that can get credentials, for example an upload host. */
  readonly authOrigins?: readonly string[]

  /** The least length of a description. Default 12. */
  readonly minDescriptionLength?: number
  /** Names of `read` actions that use a mutating method on purpose (a POST `/query`). */
  readonly readExceptions?: readonly string[]
  /** The operation ids of the service schema, from codegen (FR-3). */
  readonly schemaOperations?: readonly string[]

  readonly oauth?: {
    /** More fields of the fake token response, for example `team` for Slack. */
    readonly token?: Readonly<Record<string, unknown>>
  }
  /** The callback parameters of a `custom` auth spec, by its index in `connector.auth`. */
  readonly customAuth?: Readonly<Record<number, Readonly<Record<string, string>>>>
  /** Inputs to run, by action name. The outputs and the errors are scanned for the fake token. */
  readonly actionSamples?: Readonly<Record<string, unknown>>

  readonly webhook?: WebhookCheckOptions
  readonly webhookFixtures?: readonly WebhookFixture[]

  /** Options for each sync resource, by its name. */
  readonly sync?: Readonly<Record<string, SyncCheckOptions>>
  /** The native types whose records need `text`. Default: message and work-item types. */
  readonly searchableTypes?: readonly string[]

  /** A text with a URL or a key, and the ref that it must give. `null`: no ref. */
  readonly referenceSamples?: readonly { text: string; ref: RecordRef | null }[]
  /** The time box of each pattern, in ms. Default 2000. */
  readonly referenceTimeoutMs?: number

  /** Checks to leave out. Say why in a comment. */
  readonly skip?: readonly CheckId[]
}

export interface Check {
  readonly id: CheckId
  readonly title: string
  /** Why the check does not apply to this connector, when it does not. */
  readonly skipped?: string
  run(): Promise<Problem[]>
}

export interface CheckResult {
  readonly id: CheckId
  readonly title: string
  readonly skipped?: string
  readonly problems: readonly Problem[]
}

/** The checks that do not run the connector, so they also work when the runtime refuses it. */
const STATIC: ReadonlySet<CheckId> = new Set([
  'define',
  'actions.names',
  'actions.meta',
  'actions.input',
  'actions.risk',
  'parity',
  'auth.specs',
  'references.pattern',
])

function isRefused(connector: Connector): boolean {
  try {
    defineConnector(connector)
    return false
  } catch {
    return true
  }
}

/** Makes one check. `notApplicable` says why the connector does not need it. */
type MakeCheck = (
  id: CheckId,
  title: string,
  body: (add: Add) => void | Promise<void>,
  notApplicable?: string | false,
) => Check

/** Runs the body of a check. A body that throws is a problem too. */
async function problemsOf(
  id: CheckId,
  connector: Connector,
  body: (add: Add) => void | Promise<void>,
): Promise<Problem[]> {
  const problems: Problem[] = []
  const add: Add = (subject, message) => {
    problems.push({ check: id, subject, message })
  }
  try {
    await body(add)
  } catch (error) {
    add(connector?.id ?? 'connector', `the check itself failed: ${errorText(error)}`)
  }
  return problems
}

function checkMaker(connector: Connector, options: ConformanceOptions): MakeCheck {
  const skip = new Set(options.skip ?? [])
  const refused = isRefused(connector)
  const reasonToSkip = (id: CheckId, notApplicable: string | false): string | undefined => {
    if (skip.has(id)) return 'in `options.skip`'
    if (notApplicable) return notApplicable
    return refused && !STATIC.has(id) ? '`defineConnector` refused the connector' : undefined
  }
  return (id, title, body, notApplicable = false) => {
    const skipped = reasonToSkip(id, notApplicable)
    return {
      id,
      title,
      ...(skipped === undefined ? {} : { skipped }),
      run: () => problemsOf(id, connector, body),
    }
  }
}

function staticChecks({ connector, options }: Env, check: MakeCheck): Check[] {
  return [
    check('define', '`defineConnector` accepts the connector', add => {
      try {
        defineConnector(connector)
      } catch (error) {
        add(String(connector?.id), errorText(error))
      }
    }),
    check('actions.names', 'ids and action names are well-formed, unique and prefixed', add =>
      checkNames(connector, add),
    ),
    check('actions.meta', 'each action has a title, a useful description and a valid risk', add =>
      checkMeta(connector, options, add),
    ),
    check('actions.input', 'each input compiles as JSON Schema', add =>
      checkInputs(connector, add),
    ),
    check('actions.risk', 'no mutating or destructive action is labelled `read`', add =>
      checkRisks(connector, options, add),
    ),
    check(
      'parity',
      'each schema operation has an action or a reason to skip it (FR-3)',
      add => checkParity(connector, options, add),
      !options.schemaOperations && 'no `options.schemaOperations`',
    ),
    check('auth.specs', 'each auth spec lists its secrets', add => checkAuthSpecs(connector, add)),
  ]
}

function authChecks(env: Env, check: MakeCheck): Check[] {
  const { connector, options } = env
  const auth = isArray(connector?.auth) ? connector.auth : []
  const hasOAuth = auth.some(
    (spec, index) =>
      spec.type === 'oauth2' || (spec.type === 'custom' && options.customAuth?.[index]),
  )
  const hasToken = auth.some(spec => spec.type === 'token')
  return [
    check(
      'auth.oauth',
      'an OAuth round trip works and `identify` returns an account',
      add => checkOAuth(env, add),
      !hasOAuth && 'no oauth2 spec, and no `options.customAuth`',
    ),
    check(
      'auth.token',
      'a token connection works and `identify` returns an account',
      add => checkTokenAuth(env, add),
      !hasToken && 'no token spec',
    ),
  ]
}

function httpChecks(env: Env, check: MakeCheck): Check[] {
  return [
    check('http.origin', 'credentials go only to the origin of the connector', add =>
      checkOrigin(env, add),
    ),
    check('http.refresh', 'a 401 leads to one refresh attempt', add => checkRefresh(env, add)),
    check('http.leak', 'no error and no output holds the fake token', add => checkLeaks(env, add)),
  ]
}

function webhookChecks(env: Env, check: MakeCheck): Check[] {
  const reason = env.connector?.webhooks === undefined && 'no webhooks'
  return [
    check(
      'webhooks.signature',
      'a good signature is accepted; a tampered body, a wrong secret, a missing header and a stale timestamp are refused',
      add => checkSignature(env, add),
      reason,
    ),
    check('webhooks.delivery', '`deliveryId` is stable', add => checkDelivery(env, add), reason),
    check(
      'webhooks.changes',
      'each fixture event gives valid changes',
      add => checkWebhookChanges(env, add),
      reason,
    ),
  ]
}

function syncChecks(env: Env, check: MakeCheck): Check[] {
  const resources = env.connector?.sync ?? []
  const reason = resources.length === 0 && 'no sync resources'
  const hasFetch = resources.some(resource => isFunction(resource.fetch))
  return [
    check(
      'sync.pull',
      'each resource pulls its fixture pages to `done` and gives valid records',
      add => checkPull(env, add),
      reason,
    ),
    check(
      'sync.resume',
      'each resource can start again from a middle cursor',
      add => checkResume(env, add),
      reason,
    ),
    check(
      'sync.fetch',
      '`fetch` reads a record again for a `refetch` change',
      add => checkFetch(env, add),
      !hasFetch && 'no sync resource has `fetch`',
    ),
  ]
}

function referenceChecks(env: Env, check: MakeCheck): Check[] {
  const { connector, options } = env
  const hasReferences = (connector?.references ?? []).length > 0
  return [
    check(
      'references.pattern',
      'each reference pattern has the `g` flag and is not slow on a long text',
      add => checkPatterns(env, add),
      !hasReferences && 'no references',
    ),
    check(
      'references.samples',
      'the sample texts resolve to the expected refs',
      add => checkSamples(env, add),
      !options.referenceSamples && 'no `options.referenceSamples`',
    ),
  ]
}

/** The checks of a connector, in order. A check that does not apply has `skipped`. */
export function conformanceChecks(connector: Connector, options: ConformanceOptions = {}): Check[] {
  const env: Env = { connector, options, secretValues: secretValuesOf(options) }
  const check = checkMaker(connector, options)
  return [staticChecks, authChecks, httpChecks, webhookChecks, syncChecks, referenceChecks].flatMap(
    group => group(env, check),
  )
}

/** Runs each check that applies. Returns the result of each, with its problems. */
export async function runConformance(
  connector: Connector,
  options: ConformanceOptions = {},
): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  for (const check of conformanceChecks(connector, options)) {
    results.push({
      id: check.id,
      title: check.title,
      ...(check.skipped === undefined ? {} : { skipped: check.skipped }),
      problems: check.skipped === undefined ? await check.run() : [],
    })
  }
  return results
}

/** The problems as text, one for each line: `subject: message`. */
export function formatProblems(problems: readonly Problem[], max = 40): string {
  const lines = problems.slice(0, max).map(problem => `  - ${problem.subject}: ${problem.message}`)
  if (problems.length > max) lines.push(`  … and ${problems.length - max} more`)
  return lines.join('\n')
}
