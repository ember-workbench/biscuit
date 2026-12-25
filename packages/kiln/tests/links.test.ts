// The test cases of Kiln for links.json and the links of a pull request. Copied from
// https://github.com/joegaudet/kiln (MIT), commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810:
// packages/stacks/tests/links.test.ts. Changes: the enum members are their string values, and
// the cases of `linksMarkdown` are left out (not ported).
import { describe, expect, it } from 'vitest'
import {
  findIssue,
  knownKeys,
  pageUrl,
  parseLinks,
  planLines,
  prLinks,
  repoDocs,
  repoLinksFromFiles,
  treeFolder,
  type RepoLinks,
} from '../src/index.js'
import {
  LATTICE_CONFIG,
  PRD,
  PRD_URL,
  latticeLinks,
  latticeTree,
  pr,
  stack12,
} from './kiln-fixtures.js'

/** The links of joegaudet/ember-lattice: the Lattice plan, published, with LAT as the space. */
function lattice(file: object = latticeLinks()): RepoLinks {
  return {
    state: 'ok',
    docs: repoDocs({
      folder: 'docs',
      links: parseLinks(JSON.stringify(file)),
      tree: JSON.stringify(latticeTree()),
      config: LATTICE_CONFIG,
    }),
  }
}

const NONE: RepoLinks = { state: 'none' }

describe('parseLinks (Kiln: links.test.ts)', () => {
  it('reads links.json of the version 1', () => {
    const links = parseLinks(JSON.stringify(latticeLinks()))

    expect(links.issues['LAT-42']).toEqual([`${PRD}#WI-8`])
    expect(links.items[`${PRD}#WI-8`]!.title).toBe('Port the virtualizer tests')
  })

  it('refuses a links.json of an unknown version', () => {
    expect(() => parseLinks(JSON.stringify({ ...latticeLinks(), version: 2 }))).toThrow(
      'links.json has the version 2. Kiln reads the version 1.',
    )
  })

  it('refuses a file that is not a links file', () => {
    expect(() => parseLinks('{"version":1')).toThrow('links.json is not valid JSON.')
    expect(() => parseLinks('[]')).toThrow(
      'links.json has the version none. Kiln reads the version 1.',
    )
    expect(() => parseLinks('{"version":1,"issues":[]}')).toThrow(
      'Kiln cannot read links.json: issues: not an object.',
    )
  })

  it('leaves out an item whose issue link is not https, and keeps the others', () => {
    const file = latticeLinks()
    file.items[`${PRD}#WI-7`]!.issue = 'javascript:alert(1)'

    const links = parseLinks(JSON.stringify(file))

    expect(links.items[`${PRD}#WI-7`]).toBeUndefined()
    expect(links.items[`${PRD}#WI-8`]!.issue).toBe(
      'https://linear.app/workbench/issue/LAT-42/port-the-tests',
    )
    expect(Object.keys(links.pages)).toHaveLength(3)
  })

  it('leaves out a page whose tracker link is not https', () => {
    const file = latticeLinks()
    const onePager = Object.values(file.pages).find(page => page.kind === 'one-pager')!
    onePager.tracker = { kind: 'project', url: 'javascript:alert(1)' }

    const links = parseLinks(JSON.stringify(file))

    expect(Object.values(links.pages).map(page => page.kind)).toEqual(['prd', 'adr'])
  })

  it('refuses a links file whose issue URL rule is not https', () => {
    const file = latticeLinks()
    file.tracker.issueUrl = 'javascript:alert("{id}")'

    expect(() => parseLinks(JSON.stringify(file))).toThrow(
      'Kiln cannot read links.json: tracker.issueUrl: not an https URL.',
    )
  })
})

describe('treeFolder: the folder of links.json, with the rule of skillsaw (Kiln: links.test.ts)', () => {
  it('is docs with no config, or a config with no docs section', () => {
    expect(treeFolder(null)).toBe('docs')
    expect(treeFolder('{"livery":{"name":"Kiln"}}')).toBe('docs')
    expect(treeFolder('not json')).toBe('docs')
  })

  it('is docs.tree when the config sets it', () => {
    expect(treeFolder('{"docs":{"tree":"kb","adr":"skillsaw/adr"}}')).toBe('kb')
  })

  it('is the common parent of the kind folders, with each other kind next to them', () => {
    expect(treeFolder('{"docs":{"adr":"skillsaw/adr","prd":"skillsaw/prd"}}')).toBe('skillsaw')
    expect(treeFolder('{"docs":{"adr":"skillsaw/adr"}}')).toBe('skillsaw')
    expect(treeFolder('{"docs":{"adr":"docs/decisions"}}')).toBe('docs')
    expect(treeFolder('{"docs":{"adr":"a/adr","prd":"b/prd"}}')).toBe('docs')
  })
})

describe('knownKeys (Kiln: links.test.ts)', () => {
  it('has the space of each tracker and the key of each issue of each links file', () => {
    const other: RepoLinks = {
      state: 'ok',
      docs: repoDocs({
        folder: 'docs',
        links: parseLinks(
          JSON.stringify({
            ...latticeLinks(),
            tracker: { kind: 'jira', space: 'SHOP' },
            issues: { 'MER-3': [], 'joegaudet/kiln#4': [], 'https://x.example/7': [] },
          }),
        ),
        tree: null,
        config: null,
      }),
    }

    expect(
      [...knownKeys([lattice(), other, NONE, { state: 'error', message: 'x' }])].sort(),
    ).toEqual(['LAT', 'MER', 'SHOP'])
  })
})

describe('findIssue: the issue ID by the rules of Linear (Kiln: links.test.ts)', () => {
  const keys = new Set(['LAT', 'MER'])
  const find = (fields: { head?: string; title?: string; body?: string }) =>
    findIssue(
      { repo: 'joegaudet/ember-lattice', head: 'x', title: 'Change', body: '', ...fields },
      keys,
    )

  it('finds the ID after a magic word in the description', () => {
    expect(find({ body: 'Port the tests.\n\nFixes LAT-42' })).toEqual({
      id: 'LAT-42',
      source: 'description',
      quote: 'Fixes LAT-42',
    })
    expect(find({ body: 'part of mer-22, and more' })).toEqual({
      id: 'MER-22',
      source: 'description',
      quote: 'part of mer-22',
    })
    expect(find({ body: 'Closes: [LAT-7](https://linear.app/w/issue/LAT-7)' })!.id).toBe('LAT-7')
  })

  it('does not take an ID in the description with no magic word', () => {
    expect(find({ body: 'See LAT-42 for the reason.' })).toBeNull()
  })

  it('finds the ID in the branch name, then in the title, before the description', () => {
    expect(find({ head: 'joe/lat-42-port-tests', title: 'MER-1 x', body: 'Fixes MER-2' })).toEqual({
      id: 'LAT-42',
      source: 'branch',
      quote: 'joe/lat-42-port-tests',
    })
    expect(find({ title: '[MER-1] Cache the rows', body: 'Fixes MER-2' })).toEqual({
      id: 'MER-1',
      source: 'title',
      quote: '[MER-1] Cache the rows',
    })
    expect(find({ head: 'feature_lat-9' })!.id).toBe('LAT-9')
  })

  it('takes only the keys of a links file: feat/ABC-12-cache has no issue', () => {
    expect(find({ head: 'feat/ABC-12-cache' })).toBeNull()
    expect(find({ head: 'flat-42' })).toBeNull()
    expect(find({ head: 'lat-42x' })!.id).toBe('LAT-42')
  })

  it('reads a GitHub issue after a magic word, in the repo or in another repo', () => {
    expect(find({ body: 'Closes #12' })).toEqual({
      id: 'joegaudet/ember-lattice#12',
      source: 'description',
      quote: 'Closes #12',
    })
    expect(find({ body: 'Resolves joegaudet/kiln#3' })!.id).toBe('joegaudet/kiln#3')
    expect(find({ body: 'Step #12 of the guide' })).toBeNull()
  })

  // Not from Kiln. With no known key, the pattern of Kiln has two groups, and Kiln reads them
  // as four: "Closes #12" gives the id "joegaudet/ember-lattice#undefined". This port reads
  // the two groups.
  it('reads a GitHub issue with no known key (a fix of this port)', () => {
    const pull = { repo: 'joegaudet/ember-lattice', head: 'x', title: 'Change', body: '' }
    expect(findIssue({ ...pull, body: 'Closes #12' }, new Set())!.id).toBe(
      'joegaudet/ember-lattice#12',
    )
    expect(findIssue({ ...pull, body: 'Resolves joegaudet/kiln#3' }, new Set())!.id).toBe(
      'joegaudet/kiln#3',
    )
  })
})

describe('prLinks: the chips and the gap mark of a pull request (Kiln: links.test.ts)', () => {
  const p226 = (fields = {}) =>
    pr({ number: 226, title: 'Port the virtualizer test file', body: 'Fixes LAT-42', ...fields })

  it('gives #226 with "Fixes LAT-42" the chips LAT-42, WI-8 and ADR-0003', () => {
    const repo = lattice()

    const links = prLinks(p226(), repo, knownKeys([repo]))!

    expect(links.gap).toBeNull()
    expect(links.issue).toEqual({
      id: 'LAT-42',
      source: 'description',
      quote: 'Fixes LAT-42',
      url: 'https://linear.app/workbench/issue/LAT-42',
    })
    expect(links.items).toEqual([
      {
        key: `${PRD}#WI-8`,
        id: 'WI-8',
        title: 'Port the virtualizer tests',
        reqs: ['FR-3', 'NFR-1'],
        decisions: ['DEC-2'],
        url: `${PRD_URL}#WI-8`,
        prd: { key: PRD, title: 'Lattice plan', url: PRD_URL },
      },
    ])
    expect(links.adrs).toEqual([
      {
        key: 'adr/0003-port-tests-first',
        label: 'ADR-0003',
        title: 'Port the tests first',
        url: 'https://ember-workbench.dev/ember-lattice/docs/adr/0003-port-tests-first/index.html',
      },
    ])
    expect(links.project).toEqual({
      kind: 'project',
      url: 'https://linear.app/workbench/project/lattice',
    })
  })

  it('marks No issue, Not in a plan and No knowledge base', () => {
    const repo = lattice()
    const keys = knownKeys([repo])

    expect(prLinks(p226({ body: '' }), repo, keys)!.gap).toBe('no-issue')
    expect(prLinks(p226({ body: 'Fixes LAT-99' }), repo, keys)).toMatchObject({
      gap: 'not-in-plan',
      issue: { id: 'LAT-99', url: 'https://linear.app/workbench/issue/LAT-99' },
      items: [],
    })
    expect(prLinks(p226(), NONE, keys)).toMatchObject({
      gap: 'no-knowledge-base',
      issue: { id: 'LAT-42' },
      items: [],
    })
  })

  it('gives nothing while the links of the repo are not read, or when the read failed', () => {
    expect(prLinks(p226(), undefined, new Set())).toBeNull()
    expect(prLinks(p226(), { state: 'error', message: 'x' }, new Set())).toBeNull()
  })

  it('opens a GitHub issue on GitHub, and an issue with no URL rule from its work item', () => {
    const plain = lattice({ ...latticeLinks(), tracker: null })
    const keys = new Set(['LAT'])

    expect(prLinks(p226(), plain, keys)!.issue!.url).toBe(
      'https://linear.app/workbench/issue/LAT-42/port-the-tests',
    )
    expect(prLinks(p226({ body: 'Fixes #12' }), plain, keys)!.issue!.url).toBe(
      'https://github.com/joegaudet/ember-lattice/issues/12',
    )
    expect(prLinks(p226({ body: 'Fixes LAT-99' }), plain, keys)!.issue!.url).toBeNull()
  })
})

describe('pageUrl (Kiln: links.test.ts)', () => {
  it('opens the published page, else the page under pagesUrl, else nothing', () => {
    const docs = repoDocs({
      folder: 'docs',
      links: parseLinks(JSON.stringify(latticeLinks())),
      tree: JSON.stringify(latticeTree()),
      config: LATTICE_CONFIG,
    })

    expect(pageUrl(docs, PRD, 'WI-8')).toBe(`${PRD_URL}#WI-8`)
    expect(pageUrl(docs, 'adr/0003-port-tests-first')).toBe(
      'https://ember-workbench.dev/ember-lattice/docs/adr/0003-port-tests-first/index.html',
    )
    expect(pageUrl({ ...docs, pagesUrl: null }, 'adr/0003-port-tests-first')).toBeNull()
    expect(pageUrl(docs, 'prd/unknown')).toBeNull()
  })
})

describe('planLines: the plan line of a stack (Kiln: links.test.ts)', () => {
  it('names each PRD of the stack, its work items in order, and its project', () => {
    const repo = lattice()
    const keys = knownKeys([repo])
    const bodies: Record<number, string> = {
      224: 'Fixes LAT-41',
      226: 'Fixes LAT-42',
      229: 'Part of LAT-42',
      231: '',
    }
    const all = stack12().map(p => prLinks({ ...p, body: bodies[p.number]! }, repo, keys))

    expect(planLines(all)).toEqual([
      {
        prd: { key: PRD, title: 'Lattice plan', url: PRD_URL },
        items: [
          { id: 'WI-7', url: `${PRD_URL}#WI-7` },
          { id: 'WI-8', url: `${PRD_URL}#WI-8` },
        ],
        project: { kind: 'project', url: 'https://linear.app/workbench/project/lattice' },
      },
    ])
  })

  it('has no line when no pull request of the stack is in a plan', () => {
    expect(planLines([null, prLinks(pr({ number: 1 }), NONE, new Set())])).toEqual([])
  })
})

// The cases of `fromFiles` in packages/stacks/tests/load-links.test.ts of Kiln.
describe('repoLinksFromFiles (Kiln: load-links.test.ts)', () => {
  const file = (text: string, truncated = false) => ({ text, truncated })

  it('reports a links.json of another version, a file too large and a repo with no file', () => {
    expect(
      repoLinksFromFiles('docs', {
        config: null,
        links: file(JSON.stringify({ ...latticeLinks(), version: 2 })),
        tree: null,
      }),
    ).toEqual({
      state: 'error',
      message: 'links.json has the version 2. Kiln reads the version 1.',
    })
    expect(
      repoLinksFromFiles('docs', { config: null, links: file('{', true), tree: null }),
    ).toEqual({ state: 'error', message: 'links.json is too large to read.' })
    expect(repoLinksFromFiles('docs', { config: null, links: null, tree: null })).toEqual(NONE)
    expect(repoLinksFromFiles('docs', null)).toEqual({
      state: 'error',
      message: 'GitHub did not give the repo.',
    })
  })
})

describe('text that a repo or a contributor writes', () => {
  it('reads a long run of spaces after a magic word in linear time', () => {
    const body = `Fixes${' '.repeat(60_000)}x`
    const start = performance.now()

    expect(findIssue(pr({ number: 1, body }), new Set(['LAT']))).toBeNull()

    expect(performance.now() - start).toBeLessThan(500)
  })

  it.each([
    ['many magic words with no space', 'fix.'.repeat(16_000)],
    ['many magic words before a slash', `${'fix.'.repeat(8_000)}/${'a'.repeat(30_000)}`],
  ])('reads a long description with %s in a short time', (_name, body) => {
    const start = performance.now()

    expect(findIssue(pr({ number: 1, body }), new Set(['LAT']))).toBeNull()

    expect(performance.now() - start).toBeLessThan(500)
  })

  it('keeps the longest name of a GitHub repo', () => {
    const name = `${'o'.repeat(39)}/${'r'.repeat(100)}`

    expect(findIssue(pr({ number: 1, body: `Fixes ${name}#7` }), new Set())?.id).toBe(`${name}#7`)
  })

  it('keeps the forms with a colon, spaces and a bracket', () => {
    for (const text of ['Fixes LAT-1', 'fixes:LAT-1', 'Fixes  :  [LAT-1]', 'part  of\nLAT-1']) {
      expect(findIssue(pr({ number: 1, body: text }), new Set(['LAT']))?.id, text).toBe('LAT-1')
    }
  })

  it('finds no item, no page and no link with the name of an Object.prototype member', () => {
    const file = latticeLinks()
    file.issues['LAT-41'] = ['constructor', 'toString#WI-1']
    const repo = lattice(file)

    const links = prLinks(pr({ number: 1, title: 'LAT-41' }), repo, new Set(['LAT']))

    expect(links?.gap).toBe('not-in-plan')
    expect(repo.state === 'ok' && pageUrl(repo.docs, 'constructor')).toBeNull()
  })
})
