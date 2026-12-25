// The checks of the webhooks: the signature, the delivery id and the changes of each fixture.
import { isArray, isFunction, isPlainObject, isString } from '@sindresorhus/is'
import {
  isBiscuitError,
  type AuthContext,
  type Connector,
  type WebhookRequest,
} from '@biscuit-ts/core'
import type { WebhookCheckOptions, WebhookFixture } from './checks.js'
import {
  authContext,
  errorText,
  finish,
  makeHarness,
  recordCheckOptions,
  reportChanges,
  type Add,
  type Env,
} from './checks-env.js'
import type { Harness } from './harness.js'
import { holdsSecret } from './validate.js'
import { WEBHOOK_SCHEMES, webhookRequest } from './webhooks.js'

type WebhookSpec = NonNullable<Connector['webhooks']>

interface Signing {
  readonly signatureHeader: string | undefined
  readonly timestamped: boolean
}

/** `true` for a body with the send time of Linear in it. */
function hasLinearTime(body: unknown): body is Record<string, unknown> {
  return isPlainObject(body) && 'webhookTimestamp' in body
}

function signingOf(webhook: WebhookCheckOptions, fixture: WebhookFixture): Signing {
  const { scheme, prepareBody } = webhook
  const known = isString(scheme) ? WEBHOOK_SCHEMES[scheme] : undefined
  const bodyTime = scheme === 'linear' && hasLinearTime(parsed(fixture.body))
  return {
    signatureHeader: (webhook.signatureHeader ?? known?.signatureHeader)?.toLowerCase(),
    timestamped:
      webhook.timestamped ?? (known?.timestampHeader !== undefined || bodyTime || !!prepareBody),
  }
}

function parsed(body: unknown): unknown {
  if (!isString(body)) return body
  try {
    return JSON.parse(body) as unknown
  } catch {
    return undefined
  }
}

/** The body to sign. The send time in it is the given one. */
function bodyAt(webhook: WebhookCheckOptions, body: unknown, timestamp: Date): unknown {
  if (webhook.prepareBody) return webhook.prepareBody(parsed(body), timestamp)
  if (webhook.scheme !== 'linear') return body
  // Linear puts the send time in the body. A connector refuses an old one.
  const value = parsed(body)
  return hasLinearTime(value) ? { ...value, webhookTimestamp: timestamp.getTime() } : body
}

function signedRequest(
  webhook: WebhookCheckOptions,
  fixture: WebhookFixture,
  over: { secret?: string; timestamp?: Date } = {},
): WebhookRequest {
  const timestamp = over.timestamp ?? new Date()
  return webhookRequest(webhook.scheme, {
    secret: over.secret ?? webhook.secret,
    body: bodyAt(webhook, fixture.body, timestamp),
    timestamp,
    ...(fixture.headers ? { headers: fixture.headers } : {}),
    ...(fixture.query ? { query: fixture.query } : {}),
  })
}

interface Setup {
  readonly spec: WebhookSpec
  readonly webhook: WebhookCheckOptions
  readonly fixtures: readonly WebhookFixture[]
}

/** The options that the checks need. `undefined`: they are missing, and that is a problem. */
function webhookSetup(env: Env, add: Add): Setup | undefined {
  const { webhook, webhookFixtures } = env.options
  if (!webhook || !webhookFixtures || webhookFixtures.length === 0) {
    add(
      `${env.connector.id} webhooks`,
      'the connector has `webhooks`: pass `options.webhook` and one or more `options.webhookFixtures`',
    )
    return undefined
  }
  const spec = env.connector.webhooks
  return spec && { spec, webhook, fixtures: webhookFixtures }
}

/** One event of the service in the check of the signature. */
interface SignatureTrial {
  readonly env: Env
  readonly spec: WebhookSpec
  readonly context: AuthContext
  readonly subject: string
  readonly add: Add
}

async function mustRefuse(
  { env, spec, context, subject, add }: SignatureTrial,
  what: string,
  request: WebhookRequest,
): Promise<void> {
  try {
    await spec.verify(request, context)
    add(subject, `${what} was accepted. \`verify\` must throw WEBHOOK_SIGNATURE`)
  } catch (error) {
    if (!isBiscuitError(error, 'WEBHOOK_SIGNATURE')) {
      add(subject, `${what} must give WEBHOOK_SIGNATURE, got ${errorText(error)}`)
    } else if (holdsSecret(error, env.secretValues)) {
      add(subject, `the error for ${what} holds a secret`)
    }
  }
}

/** Each request that `verify` must refuse. */
async function checkRefusals(
  trial: SignatureTrial,
  webhook: WebhookCheckOptions,
  fixture: WebhookFixture,
  good: WebhookRequest,
): Promise<void> {
  const signing = signingOf(webhook, fixture)
  await mustRefuse(trial, 'a tampered body', { ...good, rawBody: `${good.rawBody} ` })
  await mustRefuse(
    trial,
    'a signature made with another secret',
    signedRequest(webhook, fixture, { secret: `${webhook.secret}-wrong` }),
  )
  if (signing.signatureHeader === undefined) {
    trial.add(trial.subject, 'pass `webhook.signatureHeader`, so the suite can remove the header')
  } else {
    const headers = { ...good.headers }
    delete headers[signing.signatureHeader]
    await mustRefuse(trial, `a request with no ${signing.signatureHeader} header`, {
      ...good,
      headers,
    })
  }
  if (signing.timestamped) {
    const old = new Date(Date.now() - (webhook.staleSeconds ?? 3600) * 1000)
    await mustRefuse(
      trial,
      'a stale timestamp',
      signedRequest(webhook, fixture, { timestamp: old }),
    )
  }
}

export async function checkSignature(env: Env, add: Add): Promise<void> {
  const setup = webhookSetup(env, add)
  if (!setup) return
  const { spec, webhook, fixtures } = setup
  const fixture = fixtures[0] as WebhookFixture
  const subject = `webhook fixture "${fixture.name}"`
  const h = await makeHarness(env)
  const context = authContext(env, h)

  const good = signedRequest(webhook, fixture)
  try {
    await spec.verify(good, context)
  } catch (error) {
    add(subject, `a good signature was refused: ${errorText(error)}`)
    return
  }

  await checkRefusals({ env, spec, context, subject, add }, webhook, fixture, good)

  // The same through the runtime: nothing is applied for a bad signature.
  const refused = await h.deliver({ ...good, rawBody: `${good.rawBody} ` })
  if (refused.status !== 401) {
    add(subject, `the runtime answered ${refused.status} to a tampered body, expected 401`)
  }
}

/** The same event 30 seconds before. `undefined`: its body or its headers do not show the time. */
function olderRequest(
  webhook: WebhookCheckOptions,
  fixture: WebhookFixture,
): WebhookRequest | undefined {
  if (webhook.prepareBody || webhook.scheme === 'linear') return undefined
  if (!signingOf(webhook, fixture).timestamped) return undefined
  return signedRequest(webhook, fixture, { timestamp: new Date(Date.now() - 30_000) })
}

/** The id of an event is the same each time that the service sends it. */
function checkDeliveryId(
  deliveryId: (request: WebhookRequest) => string | undefined,
  request: WebhookRequest,
  resend: () => WebhookRequest | undefined,
  report: (message: string) => void,
): void {
  const first = deliveryId(request)
  const second = deliveryId(request)
  if (first !== undefined && (!isString(first) || first === '')) {
    report('`deliveryId` must return a string that is not empty, or `undefined`')
  }
  if (first !== second) report('`deliveryId` gives two ids for one request')
  // A resend of the service has a new signature and a new timestamp, but the same event.
  const again = resend()
  if (again && deliveryId(again) !== first) {
    report('`deliveryId` changes when the service sends the event again')
  }
}

export async function checkDelivery(env: Env, add: Add): Promise<void> {
  const setup = webhookSetup(env, add)
  if (!setup || !isFunction(setup.spec.deliveryId)) return
  const { spec, webhook, fixtures } = setup
  for (const fixture of fixtures) {
    const report = (message: string): void => add(`webhook fixture "${fixture.name}"`, message)
    const request = signedRequest(webhook, fixture)
    try {
      checkDeliveryId(
        event => spec.deliveryId?.(event),
        request,
        () => olderRequest(webhook, fixture),
        report,
      )
    } catch (error) {
      report(`\`deliveryId\` threw: ${errorText(error)}`)
    }
  }
}

/** Checks the changes of an event. `false`: they are not a list, so the event goes no further. */
function checkChanges(
  { env, subject, add }: Pick<SignatureTrial, 'env' | 'subject' | 'add'>,
  changes: unknown,
  minChanges: number | undefined,
): boolean {
  if (!isArray(changes)) {
    add(subject, '`changes` must return a list')
    return false
  }
  if (changes.length < (minChanges ?? 0)) {
    add(subject, `\`changes\` gave ${changes.length} changes, expected ${minChanges} or more`)
  }
  const options = recordCheckOptions(env)
  reportChanges(env, changes, options, message => add(subject, message))
  if (holdsSecret(changes, env.secretValues)) add(subject, 'a change holds a token')
  return true
}

/** The runtime takes the event too. */
async function checkAnswer(
  { subject, add }: Pick<SignatureTrial, 'subject' | 'add'>,
  h: Harness,
  request: WebhookRequest,
): Promise<void> {
  const { status, body } = await h.deliver(request)
  if (status !== 200) add(subject, `the runtime answered ${status} (${body}), expected 200`)
}

/** Sends one event through `account`, `verify`, `changes` and the runtime. */
async function checkEvent(
  trial: Pick<SignatureTrial, 'env' | 'spec' | 'subject' | 'add'>,
  webhook: WebhookCheckOptions,
  request: WebhookRequest,
): Promise<void> {
  const { env, spec, subject, add } = trial
  const account = spec.account(request)
  if (account !== undefined && (!isString(account) || account === '')) {
    add(subject, '`account` must return a string that is not empty, or `undefined`')
    return
  }
  const h = await makeHarness(env, account === undefined ? {} : { connection: { account } })
  const verified = await spec.verify(request, authContext(env, h))
  // With a response it is a challenge: the service gets an answer and nothing is applied.
  if (!verified?.response) {
    const changes = await spec.changes(request, h.context())
    if (!checkChanges(trial, changes, webhook.minChanges)) return
    await checkAnswer(trial, h, request)
  }
  finish(env, h, subject, add)
}

export async function checkWebhookChanges(env: Env, add: Add): Promise<void> {
  const setup = webhookSetup(env, add)
  if (!setup) return
  const { spec, webhook, fixtures } = setup
  for (const fixture of fixtures) {
    const subject = `webhook fixture "${fixture.name}"`
    const request = signedRequest(webhook, fixture)
    try {
      await checkEvent({ env, spec, subject, add }, webhook, request)
    } catch (error) {
      add(subject, `the event failed: ${errorText(error)}`)
    }
  }
}
