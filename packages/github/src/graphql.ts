import { isArray, isPlainObject, isString } from '@sindresorhus/is'
import { BiscuitError, defineAction, type Action, type JsonSchema } from '@biscuit-ts/core'
import { Kind, parse, type DocumentNode } from 'graphql'
import { hostsFor } from './hosts.js'
import { githubRateLimit } from './rate-limit.js'

/** The input of `github.graphql.query` and `github.graphql.mutate`. */
export interface GraphqlInput {
  /** The GraphQL document. */
  readonly query: string
  readonly variables?: Readonly<Record<string, unknown>>
  /** The operation to run, when the document has more than one. */
  readonly operationName?: string
}

const input: JsonSchema = {
  type: 'object',
  required: ['query'],
  additionalProperties: false,
  properties: {
    query: { type: 'string', minLength: 1, description: 'The GraphQL document.' },
    variables: { type: 'object', description: 'The variables of the document.' },
    operationName: {
      type: 'string',
      description: 'The operation to run, when the document has more than one.',
    },
  },
}

function parseDocument(name: string, source: unknown): DocumentNode {
  if (!isString(source) || source.trim() === '') {
    throw new BiscuitError('INVALID_INPUT', `${name}: "query" must be a GraphQL document.`)
  }
  try {
    return parse(source, { noLocation: true })
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'syntax error'
    throw new BiscuitError('INVALID_INPUT', `${name}: the document does not parse: ${reason}`)
  }
}

/** The operation types of a document: `query`, `mutation`, `subscription`. */
export function operationTypes(document: DocumentNode): Set<string> {
  const types = new Set<string>()
  for (const definition of document.definitions) {
    if (definition.kind === Kind.OPERATION_DEFINITION) types.add(definition.operation)
  }
  return types
}

function graphqlAction(
  meta: Pick<Action, 'name' | 'title' | 'description' | 'risk'>,
  check: (types: Set<string>) => string | undefined,
  baseUrl: string | undefined,
): Action<GraphqlInput> {
  return defineAction<GraphqlInput>({
    ...meta,
    connector: 'github',
    input,
    generated: false,
    async run(context, value) {
      const types = operationTypes(parseDocument(meta.name, value?.query))
      const problem =
        types.size === 0
          ? 'the document has no operation.'
          : types.has('subscription')
            ? 'a subscription cannot run over HTTP.'
            : check(types)
      if (problem) throw new BiscuitError('INVALID_INPUT', `${meta.name}: ${problem}`)
      const { graphql } = hostsFor(baseUrl, context.settings, context.connection)
      const response = await context.http.request<{ data?: unknown; errors?: unknown }>({
        method: 'POST',
        url: graphql,
        json: {
          query: value.query,
          ...(value.variables === undefined ? {} : { variables: value.variables }),
          ...(value.operationName === undefined ? {} : { operationName: value.operationName }),
        },
        ...(context.signal ? { signal: context.signal } : {}),
      })
      const payload = isPlainObject(response.data) ? response.data : {}
      const errors: unknown[] = isArray(payload['errors']) ? payload['errors'] : []
      if (errors.length > 0) {
        const list = errors.slice(0, 10).map(error => {
          const item = isPlainObject(error) ? error : {}
          return {
            message: isString(item['message']) ? item['message'] : 'Unknown error',
            ...(isString(item['type']) ? { type: item['type'] } : {}),
            ...(isArray(item['path']) ? { path: item['path'].join('.') } : {}),
          }
        })
        // GitHub reports a used-up limit with HTTP 200 here, so the client does not see it.
        const limited = list.some(item => item.type === 'RATE_LIMITED')
        const rateLimit = limited ? githubRateLimit(response) : undefined
        throw new BiscuitError(
          limited ? 'RATE_LIMITED' : 'UPSTREAM',
          `${meta.name}: GraphQL error: ${list[0]!.message}`,
          {
            status: response.status,
            details: { errors: list, ...(rateLimit ? { rateLimit: { ...rateLimit } } : {}) },
          },
        )
      }
      return payload['data']
    },
  })
}

/**
 * The two GraphQL actions. The REST schema does not cover the GraphQL API, so these are the
 * way to reach it: `github.graphql.query` (risk `read`) and `github.graphql.mutate` (`write`).
 */
export function graphqlActions(baseUrl?: string): readonly Action[] {
  return [
    graphqlAction(
      {
        name: 'github.graphql.query',
        title: 'Run a GraphQL query',
        description:
          'Runs a read-only query of the GitHub GraphQL API and returns `data`. Use it for ' +
          'what REST does not have, for example `search(query: "is:pr head:branch", type: ' +
          'ISSUE, first: 20)`. Pass values in `variables`. A document with a mutation is ' +
          'refused: use `github.graphql.mutate` for that.',
        risk: 'read',
      },
      types =>
        types.has('mutation') ? 'the document has a mutation. This action only reads.' : undefined,
      baseUrl,
    ),
    graphqlAction(
      {
        name: 'github.graphql.mutate',
        title: 'Run a GraphQL mutation',
        description:
          'Runs a mutation of the GitHub GraphQL API and returns `data`. The document must ' +
          'have a mutation. A mutation can change or delete data and other people can see ' +
          'the result. Prefer a REST action when one does the same.',
        risk: 'write',
      },
      types =>
        types.has('mutation')
          ? undefined
          : 'the document has no mutation. Use github.graphql.query.',
      baseUrl,
    ) as Action,
  ] as readonly Action[]
}
