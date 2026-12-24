import type { Pagination, Risk } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { matches, unique, words, type Filter } from './util.js'

/** One operation of a REST schema, as the overrides see it. */
export interface RestSourceOperation {
  readonly kind: 'rest'
  /** The stable id for the parity check: `POST /repos/{owner}/{repo}/issues`. */
  readonly operation: string
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  readonly path: string
  readonly operationId?: string
  readonly tags: readonly string[]
  readonly summary?: string
  readonly description?: string
  readonly deprecated: boolean
  /** The name that codegen gives with no override. */
  readonly defaultName: string
  /** The operation object of the schema, as it is in the file. */
  readonly raw: Readonly<Record<string, unknown>>
}

/** One root field of a GraphQL schema, as the overrides see it. */
export interface GraphqlSourceOperation {
  readonly kind: 'graphql'
  /** The stable id for the parity check: `Mutation.issueCreate`. */
  readonly operation: string
  readonly operationType: 'query' | 'mutation'
  readonly field: string
  /** The return type as GraphQL text, for example `IssuePayload!`. */
  readonly returnType: string
  readonly description?: string
  readonly deprecated: boolean
  readonly defaultName: string
}

export type SourceOperation = RestSourceOperation | GraphqlSourceOperation

export interface ReadOptions<Op extends SourceOperation = SourceOperation> {
  /** The connector id, for example `github`. */
  readonly connector: string
  /** Names an action. Return `undefined` to keep the default name. */
  readonly name?: (operation: Op, defaultName: string) => string | undefined
  /** Sets the risk. Return `undefined` to keep the default risk. */
  readonly risk?: (operation: Op, defaultRisk: Risk) => Risk | undefined
  /** Keep only these operations. Strings match the operation id, the schema id or the name. */
  readonly include?: Filter<Op>
  /** Drop these operations. */
  readonly exclude?: Filter<Op>
  /** Changes the detected pagination. Return `undefined` for none. */
  readonly pagination?: (operation: Op, detected: Pagination | undefined) => Pagination | undefined
  /** Set to `false` to leave the output schemas out. Default `true`. */
  readonly output?: boolean
  /** Gets each warning: a dropped parameter, a renamed duplicate and so on. */
  readonly warn?: (message: string) => void
}

const DESTRUCTIVE = new Set(['delete', 'remove', 'destroy', 'archive', 'purge'])

/** `true` when a word of the name is delete, remove, destroy, archive or purge. */
export function destructiveName(name: string): boolean {
  return words(name).some(word => DESTRUCTIVE.has(word.toLowerCase()))
}

/**
 * The default risk. A read is a GET or a GraphQL query. A DELETE, or a write whose name has a
 * destructive word, is `destructive`. Each other write is `write`. It never returns `public`.
 */
export function defaultRisk(operation: SourceOperation): Risk {
  const verb = operation.kind === 'rest' ? operation.method : operation.operationType
  if (verb === 'GET' || verb === 'query') return 'read'
  if (verb === 'DELETE') return 'destructive'
  const { defaultName } = operation
  const id = operation.kind === 'rest' ? (operation.operationId ?? defaultName) : operation.field
  return destructiveName(id) ? 'destructive' : 'write'
}

/** The risk of an operation, after the override. */
export function chosenRisk<Op extends SourceOperation>(options: ReadOptions<Op>, source: Op): Risk {
  return options.risk?.(source, defaultRisk(source)) ?? defaultRisk(source)
}

/** The pagination of an operation, after the override. */
export function chosenPagination<Op extends SourceOperation>(
  options: ReadOptions<Op>,
  source: Op,
  detected: Pagination | undefined,
): Pagination | undefined {
  return options.pagination ? options.pagination(source, detected) : detected
}

export function keep<Op extends SourceOperation>(operation: Op, options: ReadOptions<Op>): boolean {
  const id = operation.kind === 'rest' ? operation.operationId : operation.field
  const keys = [operation.operation, operation.defaultName, ...(is.string(id) ? [id] : [])]
  if (options.include && !matches(options.include, operation, keys)) return false
  if (options.exclude && matches(options.exclude, operation, keys)) return false
  return true
}

/** Gives each operation its final name. A duplicate gets `2`, `3`… in schema order. */
export class Namer<Op extends SourceOperation> {
  private readonly used = new Set<string>()

  constructor(private readonly options: ReadOptions<Op>) {}

  name(operation: Op): string {
    const wanted = this.options.name?.(operation, operation.defaultName) ?? operation.defaultName
    const name = unique(wanted, this.used)
    if (name !== wanted) {
      this.options.warn?.(`${operation.operation}: the name "${wanted}" is taken, used "${name}"`)
    }
    return name
  }
}
