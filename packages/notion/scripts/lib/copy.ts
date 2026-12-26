// A copy of the endpoint modules of the SDK, with JSDoc comments.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

/** The text of some `//` lines, as the text of one JSDoc block. */
function docText(text: string, lines: readonly ts.CommentRange[]): string {
  return (
    lines
      .map(range => text.slice(range.pos + 2, range.end).trim())
      .filter(line => !/^(cspell|eslint|prettier)[:-]/.test(line))
      .join(' ')
      .replaceAll('*/', '*\\/')
      // A leading `@` would start a JSDoc tag.
      .replace(/^@/, '\\@')
  )
}

/** The `//` lines in front of a property or a type alias. None, when it has a block comment. */
function lineComments(text: string, node: ts.Node): readonly ts.CommentRange[] {
  if (!ts.isPropertySignature(node) && !ts.isTypeAliasDeclaration(node)) return []
  const ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []
  const hasBlock = ranges.some(range => range.kind === ts.SyntaxKind.MultiLineCommentTrivia)
  if (hasBlock) return []
  return ranges.filter(range => range.kind === ts.SyntaxKind.SingleLineCommentTrivia)
}

// The SDK documents most properties with `//` comments. The schema generator reads JSDoc only.
// So the copy turns the `//` lines in front of a property or a type alias into one JSDoc block.
function withJsDoc(fileName: string, text: string): string {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022, true)
  const edits: { pos: number; end: number; text: string }[] = []
  const visit = (node: ts.Node): void => {
    const lines = lineComments(text, node)
    const [first] = lines
    const last = lines.at(-1)
    const body = docText(text, lines)
    if (first && last && body !== '') {
      edits.push({ pos: first.pos, end: last.end, text: `/** ${body} */` })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  let out = text
  for (const edit of edits.sort((a, b) => b.pos - a.pos)) {
    out = out.slice(0, edit.pos) + edit.text + out.slice(edit.end)
  }
  return out
}

/** Copies the endpoint modules of `sdkRoot` to `target`. Returns the names of the files. */
export function copySdk(sdkRoot: string, target: string): string[] {
  const from = join(sdkRoot, 'api-endpoints')
  const names = readdirSync(from)
    .filter(name => name.endsWith('.ts'))
    .sort()
  mkdirSync(join(target, 'api-endpoints'), { recursive: true })
  for (const name of names) {
    const text = readFileSync(join(from, name), 'utf8')
    writeFileSync(join(target, 'api-endpoints', name), withJsDoc(name, text))
  }
  writeFileSync(
    join(target, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        lib: ['ES2022', 'DOM'],
        types: [],
      },
      include: ['api-endpoints/*.ts'],
    }),
  )
  return names
}
