// One operation of the OpenAPI document, from one endpoint of the SDK.
import { camel, upperFirst, type Endpoint } from './endpoints.ts'
import { distinctLists, flatten, type Dict, type Flat, type Schemas } from './schemas.ts'

export interface ReportEntry {
  readonly endpoint: string
  readonly module: string
  readonly operation: string
  readonly operationId?: string
  /** `extracted`: from the SDK type. `permissive`: the type could not be converted. */
  readonly input: 'extracted' | 'permissive'
  readonly output: 'extracted' | 'none'
  /** The number of object variants of the request type that were flattened. */
  readonly variants: number
  readonly notes: readonly string[]
}

const ANY_VALUE = 'Any JSON value. The SDK type of this endpoint could not be converted.'

type Place = 'path' | 'query' | 'body' | 'form'

/** The place of each key in the request. A path key wins over a query key, and so on. */
function placesOf(endpoint: Endpoint): Map<string, Place> {
  const places = new Map<string, Place>()
  for (const key of endpoint.bodyParams) places.set(key, 'body')
  for (const key of endpoint.formDataParams) places.set(key, 'form')
  for (const key of endpoint.queryParams) places.set(key, 'query')
  for (const key of endpoint.pathParams) places.set(key, 'path')
  return places
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** The input of an endpoint: the place and the schema of each key. */
class Input {
  readonly notes: string[] = []
  readonly flat: Flat | undefined
  private readonly places: Map<string, Place>
  private readonly endpoint: Endpoint

  constructor(endpoint: Endpoint, schemas: Schemas) {
    this.endpoint = endpoint
    this.places = placesOf(endpoint)
    try {
      const type = schemas.schema(`${upperFirst(endpoint.name)}Parameters`)
      this.flat = flatten(schemas.variants(type))
    } catch (error) {
      this.notes.push(`input: ${messageOf(error)}`)
    }
    if (this.flat) this.compare(this.flat)
  }

  /** Notes each difference between the keys of the type and the lists of the endpoint. */
  private compare({ properties, variants }: Flat): void {
    this.placeExtras(Object.keys(properties).filter(key => !this.places.has(key)))
    for (const key of this.places.keys()) {
      if (!(key in properties)) this.notes.push(`the key "${key}" is in a list and not in the type`)
    }
    if (variants > 1) this.notes.push(`flattened ${variants} variants of the request type`)
  }

  /** The keys of the type that are in no list. */
  private placeExtras(extra: readonly string[]): void {
    const { bodyParams, formDataParams, method } = this.endpoint
    // The SDK lists no body key for a body that is one named type (the views endpoints).
    // `Client.ts` sends each other key of the arguments as the body there. So does this.
    const wholeBody = bodyParams.length === 0 && formDataParams.length === 0
    if (extra.length > 0 && wholeBody && method !== 'GET') {
      for (const key of extra) this.places.set(key, 'body')
      this.notes.push(`the SDK lists no body keys: ${extra.length} keys of the type go in the body`)
      return
    }
    // The SDK does not send a key that is in no list. This schema leaves it out too.
    for (const key of extra) {
      this.notes.push(`dropped "${key}": in the type and in no parameter list`)
    }
  }

  private schemaOf(key: string): Dict {
    return this.flat?.properties[key] ?? { description: ANY_VALUE }
  }

  private isRequired(key: string): boolean {
    return this.flat?.required.includes(key) ?? false
  }

  /** The keys of some places. With a converted type: only the keys that the type has. */
  private keysIn(...wanted: readonly Place[]): string[] {
    const { flat } = this
    return [...this.places]
      .filter(([key, place]) => wanted.includes(place) && (!flat || key in flat.properties))
      .map(([key]) => key)
  }

  parameters(): Dict[] {
    return this.keysIn('path', 'query').map(name => {
      const isPath = this.places.get(name) === 'path'
      return {
        name,
        in: this.places.get(name),
        required: isPath || this.isRequired(name),
        schema: isPath && !this.flat ? { type: 'string' } : this.schemaOf(name),
      }
    })
  }

  requestBody(): Dict | undefined {
    const keys = this.keysIn('body', 'form')
    if (keys.length === 0) return undefined
    const required = keys.filter(key => this.isRequired(key))
    const anyOf = this.requiredOfVariants(keys, required)
    const schema: Dict = {
      type: 'object',
      properties: Object.fromEntries(keys.map(key => [key, this.schemaOf(key)])),
      additionalProperties: this.flat ? this.flat.open : true,
      ...(required.length > 0 ? { required } : {}),
      ...(anyOf ? { anyOf } : {}),
    }
    const isForm = this.endpoint.formDataParams.length > 0
    const media = isForm ? 'multipart/form-data' : 'application/json'
    return { required: true, content: { [media]: { schema } } }
  }

  /** The keys that each variant needs next to the `required` ones. */
  private requiredOfVariants(
    keys: readonly string[],
    required: readonly string[],
  ): Dict[] | undefined {
    const sets = (this.flat?.requiredSets ?? []).map(set =>
      set.filter(key => keys.includes(key) && !required.includes(key)),
    )
    const distinct = distinctLists(sets)
    // An empty list means one variant needs no extra key: then there is no rule to keep.
    if (distinct.length < 2 || distinct.some(set => set.length === 0)) return undefined
    return distinct.map(set => ({ required: set }))
  }
}

/** The facts of the SDK that the actions need, as an extension of the operation. */
function sdkFacts({ name, module, formDataParams, headers }: Endpoint): Dict {
  return {
    endpoint: name,
    module,
    ...(formDataParams.length > 0 ? { formDataParams } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  }
}

/** The schema of the response type, or why there is none. */
function responseOf(endpoint: Endpoint, schemas: Schemas): { schema?: Dict; notes: string[] } {
  try {
    return { schema: schemas.schema(`${upperFirst(endpoint.name)}Response`), notes: [] }
  } catch (error) {
    return { notes: [`output: ${messageOf(error)}`] }
  }
}

/** The parameters and the body of the request, when it has them. */
function requestOf(input: Input): Dict {
  const parameters = input.parameters()
  const requestBody = input.requestBody()
  return {
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(requestBody ? { requestBody } : {}),
  }
}

/** Makes the operation of an endpoint and its line in the report. */
export function operationOf(
  endpoint: Endpoint,
  operationId: string,
  schemas: Schemas,
): { operation: Dict; entry: ReportEntry } {
  const input = new Input(endpoint, schemas)
  const { schema, notes } = responseOf(endpoint, schemas)
  const { name, module, method, path, summary } = endpoint
  const content = schema ? { content: { 'application/json': { schema } } } : {}
  const operation = {
    operationId,
    tags: [camel(module)],
    ...(summary ? { summary } : {}),
    ...requestOf(input),
    responses: { '200': { description: 'OK', ...content } },
    'x-notion-sdk': sdkFacts(endpoint),
  }
  const entry: ReportEntry = {
    endpoint: name,
    module,
    operation: `${method} ${path}`,
    operationId,
    input: input.flat ? 'extracted' : 'permissive',
    output: schema ? 'extracted' : 'none',
    variants: input.flat?.variants ?? 0,
    notes: [...input.notes, ...notes],
  }
  return { operation, entry }
}
