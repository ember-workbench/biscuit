import { Validator } from '@cfworker/json-schema'
import { BiscuitError } from './errors.js'
import type { ActionMeta, JsonSchema } from './types.js'

export interface InputIssue {
  /** A JSON pointer in the input, for example `/labels/0`. Empty for the input itself. */
  readonly path: string
  readonly message: string
}

// One validator for each schema object, made on first use: a connector can have 1,300 actions.
const WRAPPERS = new Set([
  'properties',
  'patternProperties',
  'additionalProperties',
  'items',
  'prefixItems',
  'allOf',
  '$ref',
])
const validators = new WeakMap<JsonSchema, Validator>()

function validatorOf(schema: JsonSchema, label: string): Validator {
  let validator = validators.get(schema)
  if (!validator) {
    try {
      validator = new Validator(
        schema as ConstructorParameters<typeof Validator>[0],
        '2020-12',
        false,
      )
    } catch {
      throw new BiscuitError('CONFIG', `${label} is invalid.`)
    }
    validators.set(schema, validator)
  }
  return validator
}

/** Checks an input against the input schema of an action. Returns the issues, deepest first. */
export function inputIssues(action: ActionMeta, input: unknown): InputIssue[] {
  return issuesOf(action.input, input, `${action.name}: the input schema`)
}

/**
 * Checks any value against a JSON Schema (draft 2020-12). Returns the issues, deepest first, and
 * `[]` for a valid value. Throws `BiscuitError('CONFIG')` when the schema itself is invalid.
 * `inputIssues` uses it with the input schema of an action.
 */
export function schemaIssues(schema: JsonSchema, value: unknown): InputIssue[] {
  return issuesOf(schema, value, 'The schema')
}

type Unit = ReturnType<Validator['validate']>['errors'][number]

const pathOf = ({ instanceLocation }: Unit): string => instanceLocation.replace(/^#/, '')

/** Each issue one time. A keyword that only repeats the error of a child gives none. */
function distinctIssues(errors: readonly Unit[]): InputIssue[] {
  const seen = new Set<string>()
  const issues: InputIssue[] = []
  for (const unit of errors) {
    if (WRAPPERS.has(unit.keyword)) continue
    const path = pathOf(unit)
    const key = `${path}\n${unit.keyword}`
    if (seen.has(key)) continue
    seen.add(key)
    issues.push({
      path,
      message: unit.keyword === 'false' ? 'This value is not allowed here.' : unit.error,
    })
  }
  return issues
}

function issuesOf(schema: JsonSchema, input: unknown, label: string): InputIssue[] {
  let result
  try {
    result = validatorOf(schema, label).validate(input)
  } catch (error) {
    if (error instanceof BiscuitError) throw error
    throw new BiscuitError('CONFIG', `${label} cannot be used.`)
  }
  if (result.valid) return []
  const issues = distinctIssues(result.errors)
  if (issues.length > 0) return issues
  const [first] = result.errors
  if (!first) return [{ path: '', message: 'The input is invalid.' }]
  return [{ path: pathOf(first), message: first.error }]
}

/** Throws `BiscuitError('INVALID_INPUT')` with the paths when the input does not match. */
export function validateInput(action: ActionMeta, input: unknown): void {
  const issues = inputIssues(action, input)
  if (issues.length === 0) return
  const paths = [...new Set(issues.map(issue => issue.path || '(input)'))].slice(0, 5).join(', ')
  throw new BiscuitError('INVALID_INPUT', `${action.name}: invalid input at ${paths}.`, {
    details: { errors: issues.slice(0, 50) },
  })
}
