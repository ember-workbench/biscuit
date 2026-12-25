// Hand-written actions for routes that the Benchdog code has and its OpenAPI document does not
// list. Each one was read from the route table of `packages/admin-api/src/index.ts` and its
// validators (Benchdog commit 725d9ea). No schema checks them: a Benchdog release can change them.
import type { JsonSchema, RestOperation, Risk } from '@biscuit-ts/core'

const NOTE = 'This route is not in the OpenAPI document of Benchdog. It was read from the code.'

const environment = {
  type: 'string',
  description: 'The environment name. An unknown name gives 404.',
} as const
const from = {
  type: 'string',
  format: 'date-time',
  description: 'The start of the time range, ISO 8601. Give `from` and `to` together.',
} as const
const to = {
  type: 'string',
  format: 'date-time',
  description: 'The end of the time range, ISO 8601. The range is 400 days or less.',
} as const
const reason = {
  type: 'string',
  minLength: 1,
  maxLength: 1000,
  description: 'Why. Benchdog writes it to the audit log of the Observe config.',
} as const

/** The parts of an action that differ. `operation` adds the rest. */
interface Route {
  readonly name: string
  readonly method: RestOperation['method']
  readonly path: string
  readonly risk: Risk
  readonly title: string
  readonly description: string
  readonly params: RestOperation['params']
  readonly input: JsonSchema
}

function operation(route: Route): RestOperation {
  const { name, method, path, risk, title, description, params, input } = route
  return {
    kind: 'rest',
    name: `benchdog.observe.${name}`,
    connector: 'benchdog',
    title,
    description: `${description} ${NOTE}`,
    risk,
    operation: `${method} ${path}`,
    generated: false,
    method,
    path,
    params,
    input,
  }
}

export const undocumented: readonly RestOperation[] = [
  operation({
    name: 'listIssues',
    method: 'GET',
    path: '/observe/issues',
    risk: 'read',
    title: 'List the error issues',
    description:
      'Lists the error groups (issues) of an environment, each with its count, first and last time, and state. The default range is the last 14 days.',
    params: { environment: 'query', state: 'query', from: 'query', to: 'query' },
    input: {
      type: 'object',
      required: ['environment'],
      properties: {
        environment,
        state: { enum: ['open', 'resolved', 'ignored', 'regressed'] },
        from,
        to,
      },
    },
  }),
  operation({
    name: 'getIssue',
    method: 'GET',
    path: '/observe/issues/{fingerprint}',
    risk: 'read',
    title: 'Get an error issue',
    description:
      'Reads one issue by its fingerprint, with its newest error records and their stack frames.',
    params: {
      fingerprint: 'path',
      environment: 'query',
      from: 'query',
      to: 'query',
      limit: 'query',
    },
    input: {
      type: 'object',
      required: ['fingerprint', 'environment'],
      properties: {
        fingerprint: { type: 'string' },
        environment,
        from,
        to,
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      },
    },
  }),
  operation({
    name: 'setIssueState',
    method: 'PUT',
    path: '/observe/issues/{fingerprint}',
    risk: 'write',
    title: 'Set the state of an error issue',
    description:
      'Marks an issue open, resolved or ignored. `release` is the release with the fix, only for `resolved`. Needs the editor role.',
    params: { fingerprint: 'path' },
    input: {
      type: 'object',
      required: ['fingerprint', 'environment', 'state', 'reason'],
      properties: {
        fingerprint: { type: 'string' },
        environment,
        state: { enum: ['open', 'resolved', 'ignored'] },
        release: { type: 'string', minLength: 1 },
        reason,
      },
    },
  }),
  operation({
    name: 'listSourceMapReleases',
    method: 'GET',
    path: '/observe/releases',
    risk: 'read',
    title: 'List the releases with source maps',
    description:
      'Lists the releases of an environment that have uploaded source maps. A host with no source map store answers 404.',
    params: { environment: 'query' },
    input: { type: 'object', required: ['environment'], properties: { environment } },
  }),
  operation({
    name: 'listCodeReleases',
    method: 'GET',
    path: '/observe/code/releases',
    risk: 'read',
    title: 'List the code metadata of the releases',
    description:
      'Lists the repository, the commit and the path maps of each release and service, the newest release first.',
    params: { environment: 'query' },
    input: { type: 'object', required: ['environment'], properties: { environment } },
  }),
  operation({
    name: 'getRelease',
    method: 'GET',
    path: '/observe/releases/{release}',
    risk: 'read',
    title: 'Get the code metadata of a release',
    description:
      'Reads the repository, the commit and the path maps of each service of one release.',
    params: { release: 'path', environment: 'query' },
    input: {
      type: 'object',
      required: ['release', 'environment'],
      properties: { release: { type: 'string' }, environment },
    },
  }),
  operation({
    name: 'putRelease',
    method: 'PUT',
    path: '/observe/releases/{release}',
    risk: 'write',
    title: 'Set the code metadata of a release',
    description:
      'Sets the repository URL, the commit and the path maps of one service in one release. Needs the editor role.',
    params: { release: 'path' },
    input: {
      type: 'object',
      required: ['release', 'environment', 'service', 'reason'],
      properties: {
        release: { type: 'string' },
        environment,
        service: { type: 'string', minLength: 1, maxLength: 200 },
        repositoryUrl: { type: 'string', description: 'An https URL.' },
        commit: { type: 'string', pattern: '^[0-9a-fA-F]{7,40}$' },
        pathMaps: {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            required: ['from', 'to'],
            properties: {
              from: { type: 'string', minLength: 1, maxLength: 200 },
              to: { type: 'string', maxLength: 200 },
            },
          },
        },
        reason,
      },
    },
  }),
  operation({
    name: 'putAlertRule',
    method: 'PUT',
    path: '/observe/alerts/rules/{id}',
    risk: 'write',
    title: 'Add or change an alert rule',
    description:
      'Adds or changes an alert rule of an environment. A rule that fires sends a message to its channels. Needs the editor role.',
    params: { id: 'path' },
    input: {
      type: 'object',
      required: ['id', 'environment', 'rule', 'reason'],
      properties: {
        id: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' },
        environment,
        rule: {
          type: 'object',
          required: ['name', 'conditions', 'windowMinutes', 'channels', 'enabled'],
          properties: {
            name: { type: 'string', minLength: 1 },
            conditions: { type: 'array', minItems: 1, items: { type: 'object' } },
            windowMinutes: { type: 'integer', minimum: 1, maximum: 1440 },
            channels: { type: 'array', minItems: 1, items: { type: 'string' } },
            enabled: { type: 'boolean' },
          },
        },
        reason,
      },
    },
  }),
  operation({
    name: 'listReplays',
    method: 'GET',
    path: '/observe/replays',
    risk: 'read',
    title: 'List the session replays',
    description:
      'Lists the session replays of an environment. Give `from` and `to`, or `days` (1, 7 or 30; default 7). Filter with `q`, `signal` and `minDurationMs`.',
    params: {
      environment: 'query',
      from: 'query',
      to: 'query',
      days: 'query',
      q: 'query',
      signal: 'query',
      minDurationMs: 'query',
    },
    input: {
      type: 'object',
      required: ['environment'],
      properties: {
        environment,
        from,
        to,
        days: { enum: [1, 7, 30] },
        q: { type: 'string' },
        signal: {
          type: 'array',
          description: 'A replay must have each signal.',
          items: { enum: ['error', 'failed', 'rage', 'dead'] },
        },
        minDurationMs: { type: 'number', minimum: 0 },
      },
    },
  }),
  operation({
    name: 'getReplayTraces',
    method: 'GET',
    path: '/observe/replays/{replayId}/traces',
    risk: 'read',
    title: 'List the traces of a session replay',
    description: 'Lists the traces that belong to one session replay.',
    params: { replayId: 'path', environment: 'query' },
    input: {
      type: 'object',
      required: ['replayId', 'environment'],
      properties: { replayId: { type: 'string' }, environment },
    },
  }),
  operation({
    name: 'getReplayErrors',
    method: 'GET',
    path: '/observe/replays/{replayId}/errors',
    risk: 'read',
    title: 'List the errors of a session replay',
    description:
      'Lists the error records of one session replay, each with its issue fingerprint, its trace and its stack frames.',
    params: { replayId: 'path', environment: 'query' },
    input: {
      type: 'object',
      required: ['replayId', 'environment'],
      properties: { replayId: { type: 'string' }, environment },
    },
  }),
  operation({
    name: 'getAiUsage',
    method: 'GET',
    path: '/observe/ai',
    risk: 'read',
    title: 'Get the AI model usage',
    description:
      'Reads the usage of each AI model in a time range of an environment, from the telemetry.',
    params: { environment: 'query', from: 'query', to: 'query' },
    input: {
      type: 'object',
      required: ['environment', 'from', 'to'],
      properties: { environment, from, to },
    },
  }),
]
