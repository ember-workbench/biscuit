// The checks that read the connector and do not run it: names, texts, schemas, risks, auth specs.
import { isArray, isBoolean, isFunction, isPlainObject, isString } from '@sindresorhus/is'
import { inputIssues, type Action, type Connector } from '@biscuit-ts/core'
import type { ConformanceOptions } from './checks.js'
import { errorText, type Add } from './checks-env.js'

const CONNECTOR_ID = /^[a-z][a-z0-9_-]*$/
const ACTION_NAME = /^[a-z][a-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/
const RISKS = new Set(['read', 'write', 'destructive', 'public'])
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const DESTRUCTIVE_WORDS = new Set(['delete', 'remove', 'destroy', 'archive', 'purge'])
const JSON_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

type AnyAction = Action & {
  kind?: string
  method?: string
  path?: string
  operationType?: string
}

/** Splits `deleteFile`, `remove_label` or `issue-archive` into lower case words. */
function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(word => word.toLowerCase())
}

/** Checks one name. `false`: it is not a name, so no other check of it makes sense. */
function checkActionName(action: Action, connectorId: string, add: Add): boolean {
  const name = String(action?.name)
  if (!isString(action?.name) || !ACTION_NAME.test(action.name)) {
    add(name, 'the name is not well-formed: use <connector>.<group>.<verb>')
    return false
  }
  if (action.connector !== connectorId) {
    add(name, `\`connector\` is "${action.connector}", not "${connectorId}"`)
  }
  if (!name.startsWith(`${connectorId}.`)) add(name, `the name must start with "${connectorId}."`)
  return true
}

function checkTypeNames({ types }: Connector, add: Add): void {
  const seen = new Set<string>()
  for (const type of types ?? []) {
    if (seen.has(type.name)) add(`type ${type.name}`, 'the type name is used two times')
    seen.add(type.name)
  }
}

export function checkNames(connector: Connector, add: Add): void {
  if (!isString(connector.id) || !CONNECTOR_ID.test(connector.id)) {
    add(String(connector.id), 'the connector id must be lower case letters, digits, "-" or "_"')
  }
  const seen = new Set<string>()
  for (const action of connector.actions ?? []) {
    if (!checkActionName(action, connector.id, add)) continue
    const { name } = action
    if (seen.has(name)) add(name, 'the name is used two times')
    seen.add(name)
  }
  checkTypeNames(connector, add)
}

/** What is wrong with the description. An agent picks a tool by it. */
function descriptionProblem({ title, description }: Action, min: number): string | undefined {
  if (!isString(description) || description.trim().length < min) {
    return `the description must have ${min} characters or more: an agent picks a tool by it`
  }
  if (isString(title) && description.trim() === title.trim()) {
    return 'the description only repeats the title'
  }
  return undefined
}

export function checkMeta(connector: Connector, options: ConformanceOptions, add: Add): void {
  const min = options.minDescriptionLength ?? 12
  for (const action of connector.actions ?? []) {
    const name = String(action?.name)
    if (!isString(action.title) || action.title.trim() === '') add(name, 'the title is missing')
    const problem = descriptionProblem(action, min)
    if (problem) add(name, problem)
    if (!RISKS.has(action.risk)) {
      add(name, `the risk ${JSON.stringify(action.risk)} is not read, write, destructive or public`)
    }
  }
}

type Schema = Readonly<Record<string, unknown>>

function checkTypeKeyword(type: unknown, path: string, out: string[]): void {
  if (type === undefined) return
  for (const name of isArray(type) ? type : [type]) {
    if (!isString(name) || !JSON_TYPES.has(name)) {
      out.push(`${path}/type ${JSON.stringify(name)} is not a JSON Schema type`)
    }
  }
}

function checkRef(ref: unknown, root: unknown, path: string, out: string[]): void {
  if (!isString(ref)) return
  if (!ref.startsWith('#')) {
    out.push(`${path}/$ref "${ref}" points outside the input schema`)
  } else if (ref !== '#' && pointer(root, ref) === undefined) {
    out.push(`${path}/$ref "${ref}" does not resolve`)
  }
}

/** The keywords of one schema that do not hold another schema. */
function checkKeywords(schema: Schema, root: unknown, path: string, out: string[]): void {
  checkTypeKeyword(schema.type, path, out)
  const { required } = schema
  if (required !== undefined && (!isArray(required) || !required.every(isString))) {
    out.push(`${path}/required must be a list of strings`)
  }
  if (schema.enum !== undefined && (!isArray(schema.enum) || schema.enum.length === 0)) {
    out.push(`${path}/enum must be a list that is not empty`)
  }
  checkRef(schema.$ref, root, path, out)
}

type Child = readonly [schema: unknown, path: string]

/** The schemas in a keyword that maps names to schemas, for example `properties`. */
function mapChildren(map: unknown, path: string, out: string[]): Child[] {
  if (map === undefined) return []
  if (!isPlainObject(map)) {
    out.push(`${path} must be an object`)
    return []
  }
  return Object.entries(map).map(([name, child]) => [child, `${path}/${name}`])
}

/** The schemas in a keyword that has a list of schemas, for example `allOf`. */
function listChildren(list: unknown, path: string, out: string[]): Child[] {
  if (list === undefined) return []
  if (isArray(list)) return list.map((child, index) => [child, `${path}/${index}`])
  out.push(`${path} must be a list`)
  return []
}

/** Each schema in a schema. It reads a keyword after the caller has checked the ones before it. */
function* childrenOf(schema: Schema, path: string, out: string[]): Generator<Child> {
  for (const key of ['properties', 'patternProperties', '$defs', 'definitions']) {
    yield* mapChildren(schema[key], `${path}/${key}`, out)
  }
  for (const key of ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains']) {
    if (schema[key] !== undefined) yield [schema[key], `${path}/${key}`]
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
    yield* listChildren(schema[key], `${path}/${key}`, out)
  }
}

function schemaProblems(schema: unknown, root: unknown, path: string, out: string[]): void {
  if (out.length >= 5 || isBoolean(schema)) return
  if (!isPlainObject(schema)) {
    out.push(`${path || '(input)'} is not a schema object`)
    return
  }
  checkKeywords(schema, root, path, out)
  for (const [child, childPath] of childrenOf(schema, path, out)) {
    schemaProblems(child, root, childPath, out)
  }
}

function pointer(root: unknown, ref: string): unknown {
  let current: unknown = root
  for (const raw of ref.replace(/^#\/?/, '').split('/')) {
    if (raw === '') continue
    const key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~')
    if (isArray(current)) current = current[Number(key)]
    else if (isPlainObject(current)) current = current[key]
    else return undefined
  }
  return current
}

/** What is wrong in the input schema. A schema that looks good must compile too. */
function inputProblems(action: Action): string[] {
  const found: string[] = []
  schemaProblems(action.input, action.input, '', found)
  if (found.length > 0) return found
  try {
    inputIssues(action, {})
    return []
  } catch (error) {
    return [`the schema does not compile (${errorText(error)})`]
  }
}

export function checkInputs(connector: Connector, add: Add): void {
  for (const action of connector.actions ?? []) {
    const name = String(action?.name)
    if (!isPlainObject(action.input)) {
      add(name, '`input` must be a JSON Schema object')
      continue
    }
    if (action.input.type !== 'object') {
      add(name, "`input` must have `type: 'object'`: the input of an action is an object")
      continue
    }
    for (const message of inputProblems(action)) add(name, `input schema: ${message}`)
  }
}

/** `true` when the schema of the service says that the operation changes nothing. */
function isProvenRead({ kind, method, operationType }: AnyAction): boolean {
  if (kind === 'rest') return isString(method)
  return kind === 'graphql' && operationType === 'query'
}

/** The first word or the last word of the verb, when it says that something is deleted. */
function destructiveWord(name: string): string | undefined {
  const last = words(name.split('.').at(-1) ?? '')
  return [last[0], last.at(-1)].find(word => word !== undefined && DESTRUCTIVE_WORDS.has(word))
}

/** Why the operation of the service is not a read. */
function mutation(action: AnyAction): string | undefined {
  const method = isString(action.method) ? action.method.toUpperCase() : undefined
  if (action.kind === 'rest' && method !== undefined && !SAFE_METHODS.has(method)) {
    return (
      `the risk is \`read\` but the method is ${method} ${action.path ?? ''}. ` +
      'Label it write, destructive or public, or list it in `readExceptions`'
    )
  }
  if (action.kind === 'graphql' && action.operationType === 'mutation') {
    return 'the risk is `read` but the operation is a GraphQL mutation'
  }
  return undefined
}

/** Why an action with the risk `read` is not a read. */
function falseRead(action: AnyAction): string | undefined {
  const problem = mutation(action)
  if (problem) return problem
  // A schema says that these change nothing. For the rest, the name is the only sign.
  if (isProvenRead(action)) return undefined
  const verb = destructiveWord(String(action.name))
  if (!verb) return undefined
  return `the name says "${verb}" but the risk is \`read\`. Label it destructive, or list it in \`readExceptions\``
}

export function checkRisks(connector: Connector, options: ConformanceOptions, add: Add): void {
  const exceptions = new Set(options.readExceptions ?? [])
  for (const action of (connector.actions ?? []) as AnyAction[]) {
    if (action.risk !== 'read' || exceptions.has(action.name)) continue
    const problem = falseRead(action)
    if (problem) add(action.name, problem)
  }
}

/** The schema operations that an action covers. */
function operationsOf({ actions }: Connector): ReadonlySet<string> {
  const covered = new Set<string>()
  for (const { operation } of actions ?? []) {
    if (isString(operation)) covered.add(operation)
  }
  return covered
}

function checkReasons(skipped: NonNullable<Connector['skipped']>, add: Add): void {
  for (const [operation, reason] of Object.entries(skipped)) {
    if (!isString(reason) || reason.trim() === '') {
      add(operation, 'the entry in `connector.skipped` has no reason')
    }
  }
}

export function checkParity(connector: Connector, options: ConformanceOptions, add: Add): void {
  const covered = operationsOf(connector)
  const skipped = connector.skipped ?? {}
  checkReasons(skipped, add)
  for (const operation of options.schemaOperations ?? []) {
    if (covered.has(operation) || Object.hasOwn(skipped, operation)) continue
    add(operation, 'the schema operation has no action and no entry in `connector.skipped`')
  }
}

type Spec = Connector['auth'][number]

/** The client id and the two URLs of an OAuth flow. */
function checkOAuthSpec(spec: Extract<Spec, { type: 'oauth2' }>, subject: string, add: Add): void {
  if (!spec.secrets.includes('clientId')) {
    add(subject, '`secrets` must list "clientId": the OAuth flow reads it')
  }
  for (const key of ['authorizeUrl', 'tokenUrl'] as const) {
    if (!isString(spec[key]) || !/^https:\/\//.test(spec[key])) {
      add(subject, `\`${key}\` must be an https URL`)
    }
  }
}

function areNames(names: unknown): boolean {
  return isArray(names) && names.every(name => isString(name) && name !== '')
}

function checkAuthSpec(spec: Spec, subject: string, add: Add): void {
  if (!areNames(spec.secrets)) {
    add(subject, '`secrets` must list the secret names that the spec reads')
    return
  }
  if (spec.type === 'custom') {
    if (!isFunction(spec.complete)) add(subject, '`complete` is missing')
    return
  }
  if (spec.type === 'oauth2') checkOAuthSpec(spec, subject, add)
  if (spec.type !== 'oauth2' && spec.type !== 'token') return
  if (!isFunction(spec.identify)) add(subject, '`identify` is missing')
}

export function checkAuthSpecs(connector: Connector, add: Add): void {
  if (!isArray(connector.auth) || connector.auth.length === 0) {
    add(connector.id, 'the connector has no auth spec')
    return
  }
  connector.auth.forEach((spec, index) => {
    checkAuthSpec(spec, `auth[${index}] (${spec.type})`, add)
  })
}
