// Content lines of RFC 5545 (section 3.1): folds, parameters and text escapes.
import { ICalError } from './zone.js'

export interface Line {
  /** The property name, in upper case. */
  readonly name: string
  /** The parameters. Each name is in upper case. A list of values is joined with a comma. */
  readonly params: Readonly<Record<string, string>>
  readonly value: string
}

export interface Component {
  readonly name: string
  readonly lines: Line[]
  readonly children: Component[]
}

/** Removes each fold: a line end, then one space or one tab. Gives the lines that have text. */
export function unfold(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n')
    .filter(line => line !== '')
}

// RFC 6868: `^n` is a line end, `^'` is a double quote and `^^` is a caret.
const CARET: Readonly<Record<string, string>> = { n: '\n', "'": '"', '^': '^' }

/** One value of a parameter, from `at`, and the position after it. */
function readValue(line: string, at: number): { value: string; end: number } {
  // A value in double quotes can hold `:`, `;` and `,`.
  const quoted = line[at] === '"'
  const end = quoted ? line.indexOf('"', at + 1) : line.slice(at).search(/[;:,]/) + at
  if (end < at) throw new ICalError(`A parameter of the line "${line}" has no end.`)
  return quoted
    ? { value: line.slice(at + 1, end), end: end + 1 }
    : { value: line.slice(at, end), end }
}

/** The values of a parameter, from its `=`. A comma is between two values. */
function readValues(line: string, equals: number): { value: string; end: number } {
  const values: string[] = []
  let at = equals
  do {
    const read = readValue(line, at + 1)
    values.push(read.value)
    at = read.end
  } while (line[at] === ',')
  const value = values.join(',').replace(/\^([n'^])/g, (_all, code: string) => CARET[code]!)
  return { value, end: at }
}

export function parseLine(line: string): Line {
  const nameEnd = line.search(/[;:]/)
  if (nameEnd < 1) throw new ICalError(`The line "${line}" has no name or no value.`)
  const params: Record<string, string> = {}
  let at = nameEnd
  while (line[at] === ';') {
    const equals = line.indexOf('=', at)
    if (equals < 0) throw new ICalError(`A parameter of the line "${line}" has no value.`)
    const { value, end } = readValues(line, equals)
    params[line.slice(at + 1, equals).toUpperCase()] = value
    at = end
  }
  if (line[at] !== ':') throw new ICalError(`The line "${line}" has no value.`)
  return { name: line.slice(0, nameEnd).toUpperCase(), params, value: line.slice(at + 1) }
}

/** The components of a text, as a tree. A property outside each component is dropped. */
export function parseComponents(text: string): Component[] {
  const root: Component = { name: '', lines: [], children: [] }
  const stack = [root]
  for (const line of unfold(text).map(parseLine)) {
    const top = stack.at(-1)!
    if (line.name === 'BEGIN') {
      const child: Component = { name: line.value.toUpperCase(), lines: [], children: [] }
      top.children.push(child)
      stack.push(child)
    } else if (line.name === 'END') {
      if (stack.length === 1 || top.name !== line.value.toUpperCase())
        throw new ICalError(`END:${line.value} does not close ${top.name || 'a component'}.`)
      stack.pop()
    } else top.lines.push(line)
  }
  if (stack.length > 1) throw new ICalError(`${stack.at(-1)!.name} has no END.`)
  return root.children
}

const BACKSLASH = '\\'

/** Reads a TEXT value: a backslash and `n` is a line end. A backslash keeps `,`, `;` and itself. */
export const unescapeText = (value: string): string =>
  value.replace(/\\(.)/g, (all, code: string) =>
    code === 'n' || code === 'N'
      ? '\n'
      : code === BACKSLASH || code === ';' || code === ','
        ? code
        : all,
  )

export const escapeText = (value: string): string =>
  value.replace(/[;,]|\\/g, '\\$&').replace(/\r\n?|\n/g, '\\n')

/** A parameter value. It gets quotes when it holds `:`, `;` or `,`. */
export function escapeParam(value: string): string {
  const safe = value
    .replace(/\^/g, '^^')
    .replace(/"/g, "^'")
    .replace(/\r\n?|\n/g, '^n')
  return /[:;,]/.test(safe) ? `"${safe}"` : safe
}

const encoder = new TextEncoder()

/** Folds a line at 75 bytes of UTF-8 (section 3.1). A fold is never inside a character. */
export function fold(line: string): string {
  const out: string[] = []
  let part = ''
  let size = 0
  // `for … of` gives whole characters: the two halves of a pair stay together.
  for (const char of line) {
    const bytes = encoder.encode(char).length
    if (size + bytes > 75) {
      out.push(part)
      // The space of a continued line is one of its 75 bytes.
      part = ' '
      size = 1
    }
    part += char
    size += bytes
  }
  return [...out, part].join('\r\n')
}
