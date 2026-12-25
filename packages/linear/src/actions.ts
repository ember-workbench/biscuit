import {
  actionsFrom,
  type Action,
  type GraphqlOperation,
  type JsonSchema,
  type OperationManifest,
} from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { operations as generated } from './.generated/index.js'
import { overrides, riskOf, type Override } from './overrides.js'

/**
 * Fields that hold a secret. The generated documents select each scalar, so these come with
 * them. They never go in a document: the result of an action can reach an agent.
 * `calendarHash` is the key of the private calendar feed of a user.
 */
export const SECRET_FIELDS: readonly string[] = [
  'calendarHash',
  'secret',
  'clientSecret',
  'webhookSecret',
]

const SECRET_LINE = new RegExp(`^[ \\t]*(?:${SECRET_FIELDS.join('|')})[ \\t]*\\n`, 'gm')

function withoutSecrets(schema: JsonSchema): JsonSchema {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && is.plainObject(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value)
          .filter(([name]) => !SECRET_FIELDS.includes(name))
          .map(([name, child]) => [name, is.plainObject(child) ? withoutSecrets(child) : child]),
      )
    } else if (key === 'required' && is.array(value)) {
      out[key] = value.filter(name => !(is.string(name) && SECRET_FIELDS.includes(name)))
    } else if (is.plainObject(value)) {
      out[key] = withoutSecrets(value)
    } else if (is.array(value)) {
      out[key] = value.map(item => (is.plainObject(item) ? withoutSecrets(item) : item))
    } else {
      out[key] = value
    }
  }
  return out
}

/** The variable names that a document declares. */
function variablesOf(document: string): Set<string> {
  const head = document.slice(0, document.indexOf('{'))
  return new Set([...head.matchAll(/\$(\w+)\s*:/g)].map(match => match[1] ?? ''))
}

/** The input schema with only the variables of a hand-made document. */
function inputFor(input: JsonSchema, document: string): JsonSchema {
  const names = variablesOf(document)
  const properties = is.plainObject(input['properties']) ? input['properties'] : {}
  const required = is.array(input['required']) ? input['required'] : []
  return {
    ...input,
    properties: Object.fromEntries(Object.entries(properties).filter(([name]) => names.has(name))),
    required: required.filter(name => is.string(name) && names.has(name)),
  }
}

/** The operation with no secret field in its document and in its output schema. */
function withoutSecretFields(operation: GraphqlOperation): GraphqlOperation {
  const document = operation.document.replace(SECRET_LINE, '')
  if (document === operation.document) return operation
  const { output } = operation
  return { ...operation, document, ...(output ? { output: withoutSecrets(output) } : {}) }
}

/** The operation after the review of a person. An own document has no generated output schema. */
function overridden(operation: GraphqlOperation, override: Override): GraphqlOperation {
  const { title, description, risk, document, pagination } = override
  const { output: _output, ...rest } = operation
  return {
    ...(document ? rest : operation),
    title,
    description,
    risk,
    generated: false,
    ...(document ? { document, input: inputFor(operation.input, document) } : {}),
    ...(pagination ? { pagination } : {}),
  }
}

/**
 * Makes the manifest of the connector from the generated one:
 * 1. takes each secret field out of the documents and the output schemas,
 * 2. sets the risk of each mutation by rule (`riskOf`),
 * 3. applies the reviewed overrides (`generated: false`).
 */
export function reviewed(operations: readonly OperationManifest[]): GraphqlOperation[] {
  return operations
    .filter(operation => operation.kind === 'graphql')
    .map(operation => {
      const risk = riskOf(operation.field, operation.risk)
      const next = withoutSecretFields({ ...operation, risk })
      const override = overrides[next.name]
      return override ? overridden(next, override) : next
    })
}

/** Each operation of the Linear schema as data, after the review. */
export const manifest: readonly GraphqlOperation[] = reviewed(generated)

/** Each action of the connector. `graphqlAction` posts to `<base URL>/graphql`. */
export const actions: readonly Action[] = actionsFrom(manifest)
