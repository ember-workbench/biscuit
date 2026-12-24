// Reads the method table of the SDK: each `bindApiCall<Args, Response>(this, 'name')`.
import ts from 'typescript'

export interface SdkMethod {
  /** The Slack method, for example `chat.postMessage`. */
  readonly method: string
  readonly argsType: string
  readonly responseType: string
  /** `true` when the SDK lets a caller pass no argument object. */
  readonly optionalArgs: boolean
  /** `true` for a method that the SDK runs as several HTTP calls (`files.uploadV2`). */
  readonly composite: boolean
  readonly description?: string
  readonly docs?: string
  readonly deprecated: boolean
}

/** The text of a JSDoc comment on one line. A link becomes its label. */
export function cleanDoc(text: string): string {
  return text
    .replace(/\{@link\s+(\S+?)(?:\s+([^}]*))?\}/g, (_all, url: string, label?: string) =>
      label?.trim() ? label.trim() : url,
    )
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s+\.$/, '.')
    .trim()
}

type Property = ts.PropertyAssignment | ts.PropertyDeclaration

function isProperty(node: ts.Node): node is Property {
  return ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)
}

function tagText(tag: ts.JSDocTag | undefined, source: ts.SourceFile): string | undefined {
  if (!tag) return undefined
  // `getTextOfJSDocComment` drops the URL of a link, so the raw text is read.
  const raw = tag.getText(source).replace(new RegExp(`^@${tag.tagName.text}\\s*`), '')
  return cleanDoc(raw.replace(/^\s*\*\s?/gm, ''))
}

function docsOf(
  node: Property,
  source: ts.SourceFile,
): Pick<SdkMethod, 'description' | 'docs' | 'deprecated'> {
  const docs = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc)
  const tags = docs.flatMap(doc => [...(doc.tags ?? [])])
  const tag = (name: string): ts.JSDocTag | undefined =>
    tags.find(item => item.tagName.text === name)
  const description = tagText(tag('description'), source)
  const url = /https?:\/\/[^\s}]+/.exec(tag('see')?.getText(source) ?? '')?.[0]
  return {
    ...(description ? { description } : {}),
    ...(url ? { docs: url } : {}),
    deprecated: tag('deprecated') !== undefined,
  }
}

interface Binding {
  readonly binder: string
  readonly args: ts.TypeNode
  readonly response: ts.TypeNode
  /** The name of the method, when the call gives it. */
  readonly name: string | undefined
}

/** The call that binds a method. `undefined` for each other value of a property. */
function bindingOf(call: ts.Expression | undefined): Binding | undefined {
  if (!call || !ts.isCallExpression(call)) return undefined
  const binder = ts.isIdentifier(call.expression) ? call.expression.text : ''
  if (!/^bind(ApiCall|FilesUploadV2)/.test(binder)) return undefined
  const [args, response] = call.typeArguments ?? []
  if (!args || !response) return undefined
  const literal = call.arguments[1]
  return {
    binder,
    args,
    response,
    name: literal && ts.isStringLiteral(literal) ? literal.text : undefined,
  }
}

function boundMethod(
  node: Property,
  trail: readonly string[],
  source: ts.SourceFile,
): SdkMethod | undefined {
  const binding = bindingOf(node.initializer)
  if (!binding) return undefined
  const { binder, args, response, name } = binding
  return {
    method: name ?? [...trail, node.name.getText(source)].join('.'),
    argsType: args.getText(source),
    responseType: response.getText(source),
    optionalArgs: binder === 'bindApiCallWithOptionalArgument',
    composite: binder === 'bindFilesUploadV2',
    ...docsOf(node, source),
  }
}

export function readMethods(source: ts.SourceFile): SdkMethod[] {
  const out: SdkMethod[] = []
  const visit = (node: ts.Node, trail: readonly string[]): void => {
    const property = isProperty(node) ? node : undefined
    const method = property && boundMethod(property, trail, source)
    if (method) {
      out.push(method)
      return
    }
    const name = property ? [...trail, property.name.getText(source)] : trail
    ts.forEachChild(node, child => visit(child, name))
  }
  visit(source, [])
  return out
}
