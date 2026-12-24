// The checks of the reference patterns: their speed, and the refs of the sample texts.
import { Worker } from 'node:worker_threads'
import { findMentions, type RecordRef } from '@biscuit-ts/core'
import { errorText, refKey, type Add, type Env } from './checks-env.js'

const WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads')
const { source, flags, texts } = workerData
for (const text of texts) {
  const pattern = new RegExp(source, flags)
  let count = 0
  for (let match = pattern.exec(text); match && count < 100000; match = pattern.exec(text)) {
    count += 1
    if (match[0] === '') pattern.lastIndex += 1
  }
}
parentPort.postMessage('done')
`

/** Runs a pattern over long texts in a worker thread. `false`: it did not end in time. */
export function patternEndsInTime(
  pattern: RegExp,
  texts: readonly string[],
  timeoutMs: number,
): Promise<boolean> {
  return new Promise(resolve => {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`
    const worker = new Worker(WORKER_CODE, {
      eval: true,
      workerData: { source: pattern.source, flags, texts },
    })
    let settled = false
    const settle = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      resolve(value)
    }
    const timer = setTimeout(() => settle(false), timeoutMs)
    worker.once('message', () => settle(true))
    worker.once('error', () => settle(true))
  })
}

/** Long texts that make a careless pattern slow. */
export function adversarialTexts(samples: readonly string[] = [], length = 30_000): string[] {
  const seeds = [
    'a',
    '0',
    '/',
    '-',
    '.',
    ' ',
    'a/',
    'a-',
    'a.',
    'aA0_-',
    'https://',
    'https://a.a/',
    '#1',
    'A-1',
    ...samples,
    ...samples.map(sample => sample.slice(0, -1)),
  ].filter(seed => seed !== '')
  const out = new Set<string>()
  for (const seed of seeds) {
    const long = seed.repeat(Math.ceil(length / seed.length)).slice(0, length)
    out.add(`${long}!`)
    out.add(`${seed}${long}\n`)
  }
  return [...out]
}

export async function checkPatterns(env: Env, add: Add): Promise<void> {
  const timeout = env.options.referenceTimeoutMs ?? 2000
  const samples = (env.options.referenceSamples ?? []).map(sample => sample.text)
  const texts = adversarialTexts(samples)
  await Promise.all(
    (env.connector.references ?? []).map(async (reference, index) => {
      const subject = `references[${index}] ${String(reference.pattern)}`
      if (!(reference.pattern instanceof RegExp)) {
        add(subject, '`pattern` must be a RegExp')
        return
      }
      if (!reference.pattern.global) add(subject, 'the pattern needs the `g` flag')
      if (new RegExp(reference.pattern.source, reference.pattern.flags).test('')) {
        add(subject, 'the pattern matches the empty string')
      }
      if (!(await patternEndsInTime(reference.pattern, texts, timeout))) {
        add(
          subject,
          `the pattern did not end in ${timeout} ms on a long text: it can block the server`,
        )
      }
    }),
  )
}

const listOf = (refs: readonly RecordRef[]): string =>
  refs.map(ref => `${ref.type}/${ref.id}`).join(', ')

/** What is wrong with the refs of one sample. `null` means that the text must give none. */
function sampleProblem(want: RecordRef | null, found: readonly RecordRef[]): string | undefined {
  if (want === null) return found.length > 0 ? `expected no ref, got ${listOf(found)}` : undefined
  if (found.some(ref => refKey(ref) === refKey(want))) return undefined
  const got = found.length === 0 ? 'nothing' : listOf(found)
  return `expected ${want.type}/${want.id}, got ${got}`
}

export function checkSamples(env: Env, add: Add): void {
  const { connector } = env
  const from: RecordRef = { connector: 'biscuit-test', type: 'text', id: 'sample' }
  for (const sample of env.options.referenceSamples ?? []) {
    const subject = `reference sample ${JSON.stringify(sample.text)}`
    let found: RecordRef[]
    try {
      found = findMentions(from, sample.text, [connector]).map(link => link.to)
    } catch (error) {
      add(subject, `\`resolve\` threw: ${errorText(error)}`)
      continue
    }
    const problem = sampleProblem(sample.ref, found)
    if (problem) add(subject, problem)
  }
}
