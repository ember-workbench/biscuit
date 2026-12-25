// Reads the operation of a GraphQL document with a few patterns. No schema is needed.
import type { FakeGraphqlCall } from './fake-service.js'

type OperationHeader = Pick<FakeGraphqlCall, 'operationType' | 'operationName'> & {
  /** The index after the header. */
  readonly end: number
}

/** The header of the named operation, or of the first one. The short form has none. */
function headerOf(text: string, operationName: string | undefined): OperationHeader {
  const none: OperationHeader = { operationType: 'query', operationName: undefined, end: 0 }
  // The short form: `{ viewer { id } }`. A field can have the name `query`.
  if (/^\s*\{/.test(text)) return none
  const header = /(?:^|[\s}])(query|mutation|subscription)\b\s*([A-Za-z_]\w*)?/g
  for (let match = header.exec(text); match; match = header.exec(text)) {
    if (operationName !== undefined && match[2] !== operationName) continue
    return {
      operationType: match[1] as FakeGraphqlCall['operationType'],
      operationName: match[2],
      end: header.lastIndex,
    }
  }
  return none
}

/** Skips the variable definitions, which can hold braces in default values. */
function afterVariables(text: string, start: number): number {
  let index = start + text.slice(start).search(/\S|$/)
  if (text[index] !== '(') return index
  let depth = 0
  for (; index < text.length; index += 1) {
    if (text[index] === '(') depth += 1
    else if (text[index] === ')' && --depth === 0) break
  }
  return index
}

/** Reads the type, the name and the first root field of a GraphQL document. No schema needed. */
export function parseGraphqlOperation(
  query: string,
  operationName?: string,
): Pick<FakeGraphqlCall, 'operationType' | 'field' | 'responseKey' | 'operationName'> | undefined {
  const text = query.replace(/#[^\n]*/g, ' ')
  const header = headerOf(text, operationName)
  const open = text.indexOf('{', afterVariables(text, header.end))
  if (open === -1) return undefined
  const field = /^\s*(?:([A-Za-z_]\w*)\s*:\s*)?([A-Za-z_]\w*)/.exec(text.slice(open + 1))
  if (!field?.[2]) return undefined
  return {
    operationType: header.operationType,
    operationName: operationName ?? header.operationName,
    field: field[2],
    responseKey: field[1] ?? field[2],
  }
}
