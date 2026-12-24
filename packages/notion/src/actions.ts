import {
  BiscuitError,
  defineAction,
  restAction,
  type Action,
  type ActionContext,
  type JsonSchema,
  type RestOperation,
} from '@biscuit-ts/core'
import { isNonEmptyString, isPlainObject, isString } from '@sindresorhus/is'
import { operations } from './.generated/index.js'
import { notionHttp } from './http.js'
import { applyOverrides, AVAILABILITY_NOTE, derived, type DerivedAction } from './overrides.js'

/** Runs an action with the `Notion-Version` of the settings. */
function versioned<A extends Action>(action: A): A {
  return {
    ...action,
    run: (context: ActionContext, input: unknown) =>
      action.run({ ...context, http: notionHttp(context) }, input),
  }
}

// ───────────────────────────── Multipart uploads ─────────────────────────────

// The SDK sends `file` as a form-data file part with a file name (`Client.ts`, buildFormData).
// A JSON input cannot hold a Blob, so these two actions take the bytes as text or as base64.
const FILE_INPUT: JsonSchema = {
  type: 'object',
  required: ['data'],
  additionalProperties: false,
  properties: {
    data: { type: 'string', description: 'The content of the file, as `encoding` says.' },
    encoding: {
      type: 'string',
      enum: ['utf8', 'base64'],
      description: '`utf8` (default): `data` is the text of the file. `base64`: `data` is bytes.',
    },
    filename: { type: 'string', description: 'The file name, with its extension.' },
    content_type: { type: 'string', description: 'The MIME type of the file.' },
  },
}

interface FileInput {
  readonly data: string
  readonly encoding?: 'utf8' | 'base64'
  readonly filename?: string
  readonly content_type?: string
}

function fileBlob(name: string, file: unknown): { blob: Blob; filename?: string } {
  if (!isPlainObject(file) || !isString(file['data'])) {
    throw new BiscuitError('INVALID_INPUT', `${name}: "file.data" must be a string.`)
  }
  const input = file as unknown as FileInput
  const bytes =
    input.encoding === 'base64' ? Buffer.from(input.data, 'base64') : Buffer.from(input.data)
  const blob = new Blob(
    [bytes],
    isNonEmptyString(input.content_type) ? { type: input.content_type } : {},
  )
  return { blob, ...(isNonEmptyString(input.filename) ? { filename: input.filename } : {}) }
}

function pathId(name: string, key: string, value: unknown): string {
  if (!isNonEmptyString(value) || value === '.' || value === '..') {
    throw new BiscuitError(
      'INVALID_INPUT',
      `${name}: the path value "${key}" is missing or invalid.`,
    )
  }
  return encodeURIComponent(value)
}

/** The form with the file, and with each extra key that has a text. */
function uploadForm(
  name: string,
  values: Readonly<Record<string, unknown>>,
  extraKeys: readonly string[],
): FormData {
  const { blob, filename } = fileBlob(name, values['file'])
  const form = new FormData()
  if (filename === undefined) form.append('file', blob)
  else form.append('file', blob, filename)
  for (const key of extraKeys) {
    const value = values[key]
    if (isString(value)) form.append(key, value)
  }
  return form
}

function uploadAction(base: RestOperation, upload: Upload): Action {
  const { idKey, title, description, extraKeys } = upload
  const properties: Record<string, JsonSchema> = {
    [idKey]: { type: 'string', description: 'The id in the path.' },
    file: FILE_INPUT,
  }
  for (const key of extraKeys) properties[key] = { type: 'string' }
  return defineAction({
    name: base.name,
    connector: base.connector,
    title,
    description,
    risk: base.risk,
    operation: base.operation,
    generated: false,
    ...(base.output ? { output: base.output } : {}),
    input: { type: 'object', required: [idKey, 'file'], additionalProperties: false, properties },
    async run(context, input: unknown) {
      const values = isPlainObject(input) ? input : {}
      const form = uploadForm(base.name, values, extraKeys)
      const url = base.path.replace(`{${idKey}}`, pathId(base.name, idKey, values[idKey]))
      const response = await context.http.request({
        method: base.method,
        url,
        body: form,
        ...(context.signal ? { signal: context.signal } : {}),
      })
      return response.data
    },
  })
}

// ───────────────────────────── Fixed-body actions ─────────────────────────────

function derivedAction(spec: DerivedAction, base: RestOperation): Action {
  const pathKeys = [...base.path.matchAll(/\{([^{}]+)\}/g)].map(match => match[1]!)
  const baseProperties = isPlainObject(base.input['properties']) ? base.input['properties'] : {}
  const properties: Record<string, unknown> = {}
  for (const key of pathKeys) properties[key] = baseProperties[key] ?? { type: 'string' }
  const operation: RestOperation = {
    kind: 'rest',
    name: spec.name,
    connector: base.connector,
    title: spec.title,
    description: spec.description,
    risk: spec.risk,
    generated: false,
    method: base.method,
    path: base.path,
    params: Object.fromEntries(pathKeys.map(key => [key, 'path' as const])),
    input: {
      type: 'object',
      required: pathKeys,
      additionalProperties: false,
      properties,
      ...(isPlainObject(base.input['$defs']) ? { $defs: base.input['$defs'] } : {}),
    },
    ...(base.output ? { output: base.output } : {}),
  }
  const inner = restAction(operation)
  return {
    ...inner,
    run: (context, input) => {
      const values = isPlainObject(input) ? input : {}
      const path = Object.fromEntries(pathKeys.map(key => [key, values[key]]))
      // The fixed body comes last: an input key cannot replace it.
      return inner.run(context, { ...path, ...spec.body })
    },
  }
}

// ───────────────────────────── All actions ─────────────────────────────

interface Upload {
  /** The path parameter with the id. */
  readonly idKey: string
  readonly title: string
  readonly description: string
  /** More keys of the form. */
  readonly extraKeys: readonly string[]
}

/** The operations that take a file. */
const UPLOADS: ReadonlyMap<string, Upload> = new Map([
  [
    'notion.fileUploads.send',
    {
      idKey: 'file_upload_id',
      title: 'Send the bytes of a file upload',
      description:
        'Sends the content of a file to an upload that `notion.fileUploads.create` made. ' +
        'Give the content as text, or as base64 with `encoding: base64`. For a ' +
        'multi-part upload, send each part with its `part_number`, then call ' +
        '`notion.fileUploads.complete`.',
      extraKeys: ['part_number'],
    },
  ],
  [
    'notion.agentSkills.uploadSkill',
    {
      idKey: 'id',
      title: 'Upload a skill',
      description: `Uploads a skill file to a page of a Skills database. ${AVAILABILITY_NOTE}`,
      extraKeys: [],
    },
  ],
])

function build(): Action[] {
  const rest = applyOverrides(operations.filter(operation => operation.kind === 'rest'))
  const byName = new Map(rest.map(operation => [operation.name, operation]))
  const main = rest.map(operation => {
    const upload = UPLOADS.get(operation.name)
    return upload ? uploadAction(operation, upload) : restAction(operation)
  })
  const fixed = derived.map(spec => {
    const base = byName.get(spec.base)
    if (base) return derivedAction(spec, base)
    throw new BiscuitError('CONFIG', `No generated action ${spec.base} for ${spec.name}.`)
  })
  return [...main, ...fixed].map(versioned)
}

/** Each action of the connector: one for each SDK operation, plus the fixed-body actions. */
export const actions: readonly Action[] = build()
