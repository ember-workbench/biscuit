// The endpoint consts of the SDK, and the operation id of each one.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

export interface Endpoint {
  /** The name of the const in the SDK, for example `createPage`. */
  readonly name: string
  /** The SDK module, for example `pages`. */
  readonly module: string
  readonly method: string
  /** For example `/pages/{page_id}`. */
  readonly path: string
  readonly pathParams: readonly string[]
  readonly queryParams: readonly string[]
  readonly bodyParams: readonly string[]
  readonly formDataParams: readonly string[]
  readonly headers: Readonly<Record<string, string>>
  readonly summary?: string
}

function stringList(node: ts.Expression | undefined): string[] {
  if (!node || !ts.isArrayLiteralExpression(node)) return []
  return node.elements.filter(ts.isStringLiteralLike).map(element => element.text)
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const member of object.properties) {
    if (ts.isPropertyAssignment(member) && member.name.getText() === name) {
      return member.initializer
    }
  }
  return undefined
}

/** `(p) => \`pages/${p.page_id}/move\`` gives `/pages/{page_id}/move`. */
function pathTemplate(node: ts.Expression | undefined, endpoint: string): string {
  if (!node || !ts.isArrowFunction(node)) throw new Error(`${endpoint}: no path function`)
  const body = node.body
  if (ts.isNoSubstitutionTemplateLiteral(body) || ts.isStringLiteral(body)) return `/${body.text}`
  if (!ts.isTemplateExpression(body)) throw new Error(`${endpoint}: the path is not a template`)
  let path = body.head.text
  for (const span of body.templateSpans) {
    const expression = span.expression
    if (!ts.isPropertyAccessExpression(expression)) {
      throw new Error(`${endpoint}: a path part is not a parameter`)
    }
    path += `{${expression.name.text}}${span.literal.text}`
  }
  return `/${path}`
}

function summaryOf(statement: ts.VariableStatement): string | undefined {
  const docs = ts.getJSDocCommentsAndTags(statement).filter(ts.isJSDoc)
  const comment = docs.at(-1)?.comment
  const text = comment === undefined ? undefined : ts.getTextOfJSDocComment(comment)
  return text?.replaceAll(/\s+/g, ' ').trim().replace(/\.$/, '') || undefined
}

/** The fixed headers of an endpoint. */
function headersOf(value: ts.ObjectLiteralExpression): Record<string, string> {
  const headers: Record<string, string> = {}
  const raw = property(value, 'headers')
  if (!raw || !ts.isObjectLiteralExpression(raw)) return headers
  for (const member of raw.properties) {
    if (ts.isPropertyAssignment(member) && ts.isStringLiteral(member.initializer)) {
      headers[member.name.getText().replaceAll(/["']/g, '')] = member.initializer.text
    }
  }
  return headers
}

/** The object of a const: `{ … }` or `{ … } as const`. */
function objectOf(declaration: ts.VariableDeclaration): ts.ObjectLiteralExpression | undefined {
  const { initializer } = declaration
  const value = initializer && ts.isAsExpression(initializer) ? initializer.expression : initializer
  return value && ts.isObjectLiteralExpression(value) ? value : undefined
}

/** The endpoint of a const. `undefined`: the const is something else. */
function endpointOf(
  declaration: ts.VariableDeclaration,
  file: string,
  summary: string | undefined,
): Endpoint | undefined {
  const value = objectOf(declaration)
  const method = value && property(value, 'method')
  if (!method || !ts.isStringLiteral(method) || !property(value, 'path')) return undefined
  const name = declaration.name.getText()
  return {
    name,
    module: file.replace(/\.ts$/, ''),
    method: method.text.toUpperCase(),
    path: pathTemplate(property(value, 'path'), name),
    pathParams: stringList(property(value, 'pathParams')),
    queryParams: stringList(property(value, 'queryParams')),
    bodyParams: stringList(property(value, 'bodyParams')),
    formDataParams: stringList(property(value, 'formDataParams')),
    headers: headersOf(value),
    ...(summary ? { summary } : {}),
  }
}

/** The endpoints of one module. */
function endpointsIn(folder: string, file: string): Endpoint[] {
  const text = readFileSync(join(folder, 'api-endpoints', file), 'utf8')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true)
  return source.statements
    .filter(ts.isVariableStatement)
    .flatMap(statement =>
      statement.declarationList.declarations
        .map(declaration => endpointOf(declaration, file, summaryOf(statement)))
        .filter(endpoint => endpoint !== undefined),
    )
}

/** Each endpoint. One with fixed headers (a streaming variant) comes after the plain ones. */
export function readEndpoints(folder: string, files: readonly string[]): Endpoint[] {
  return files
    .flatMap(file => endpointsIn(folder, file))
    .sort((a, b) => Object.keys(a.headers).length - Object.keys(b.headers).length)
}

export const camel = (text: string): string =>
  text.replaceAll(/[-_ ]+(\w)/g, (_, letter: string) => letter.toUpperCase())
export const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)
const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1)

/**
 * `createPage` in `pages` gives `create`. `getPageProperty` gives `getProperty`. The noun of
 * the group goes away when it comes right after the verb, or when it starts the name. A name
 * that would be empty, or that another endpoint of the group has, keeps the SDK name.
 */
function shortVerb(endpoint: Endpoint, group: string): string {
  const plural = upperFirst(group)
  const singular = plural.replace(/s$/, '')
  const { name } = endpoint
  const head = /^[a-z]+/.exec(name)?.[0] ?? ''
  const rest = name.slice(head.length)
  for (const noun of [plural, singular]) {
    if (rest.startsWith(noun) && !/^[a-z]/.test(rest.slice(noun.length))) {
      return head + rest.slice(noun.length)
    }
    if (upperFirst(name).startsWith(noun) && name.length > noun.length) {
      const tail = name.slice(noun.length)
      if (!/^[a-z]/.test(tail)) return lowerFirst(tail)
    }
  }
  return name
}

export function operationIds(endpoints: readonly Endpoint[]): Map<Endpoint, string> {
  const ids = new Map<Endpoint, string>()
  const byGroup = new Map<string, Endpoint[]>()
  for (const endpoint of endpoints) {
    const group = camel(endpoint.module)
    byGroup.set(group, [...(byGroup.get(group) ?? []), endpoint])
  }
  for (const [group, list] of byGroup) {
    const short = list.map(endpoint => shortVerb(endpoint, group))
    list.forEach((endpoint, index) => {
      const verb = short[index]!
      const clash = short.filter(other => other === verb).length > 1
      ids.set(endpoint, `${group}/${clash ? endpoint.name : verb}`)
    })
  }
  return ids
}
