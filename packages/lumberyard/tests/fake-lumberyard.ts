// A fake Lumberyard server for the tests. No test calls a real Lumberyard.
//
// Sources (rule 6):
// - The users (ANA, BO, CY) and the page ids (PRD, ADR) are the ones of `server/test/world.ts`
//   of Lumberyard.
// - The resources have the shape that `server/src/jsonapi.ts` writes (`threadResource`,
//   `commentResource`, `documentResource`, `userResource`), and the documents the shape of
//   `server/src/documents.ts` (`threadsDocument`, `notesDocument`). The values are hand-made.
// - The index is the example of CONTRACT.md, "The index" (schema-example), with one more page.
// - The conformance suite checks each answer of `/api/threads` and `/api/documents` against
//   `contract/openapi.json`.
// - The errors have the shape of `fail()` in `server/src/app.ts`.
import { reply, type FakeRequest, type FakeService } from '@biscuit-ts/test-support'

export const BASE_URL = 'https://lumberyard.biscuit-test.invalid'
export const ACCOUNT = 'lumberyard.biscuit-test.invalid'
export const ORG = 'ember-workbench'
/** A fake token in the format of `makeApiToken`: `kb_` and 43 base64url characters. */
export const FAKE_KB_TOKEN = 'kb_ZmFrZS1sdW1iZXJ5YXJkLXRva2VuLWZvci10ZXN0cy0wMDAwMA'

export const PRD = 'millwork/prd/2026-11-20-codegen'
export const ADR = 'millwork/adr/0001-one-contract'
const PRD_HASH = '80faf6e8745179dc21ed02afc2bd6a374909dbef5a228d5fc7078a6754cc62d0'

export const JSON_API = 'application/vnd.api+json'

type Res = {
  type: string
  id: string
  attributes: Record<string, unknown>
  relationships?: Record<string, { data: { type: string; id: string } | null }>
}

const user = (id: string, login: string, name: string, avatarUrl = ''): Res => ({
  type: 'user',
  id,
  attributes: { login, name, avatarUrl },
})
export const ANA = user('gh:101', 'ana', 'Ana Lima', 'https://avatars.biscuit-test.invalid/u/101')
export const BO = user('gh:102', 'bo', 'Bo Lund')
export const CY = user('gh:103', 'cy', 'Cy Diaz')

const link = (type: string, id: string | null) => ({ data: id === null ? null : { type, id } })

export const T_OPEN = '0b0e6a52-1f1d-4c8e-9a51-0d6f6f1b2c01'
export const T_RESOLVED = '0b0e6a52-1f1d-4c8e-9a51-0d6f6f1b2c02'
export const T_OUTDATED = '0b0e6a52-1f1d-4c8e-9a51-0d6f6f1b2c03'
export const C1 = '1c0e6a52-1f1d-4c8e-9a51-0d6f6f1b2c01'
export const C2 = '1c0e6a52-1f1d-4c8e-9a51-0d6f6f1b2c02'
export const C3 = '1c0e6a52-1f1d-4c8e-9a51-0d6f6f1b2c03'
export const C4 = '1c0e6a52-1f1d-4c8e-9a51-0d6f6f1b2c04'
export const NOTE_DRAFT = '2d0e6a52-1f1d-4c8e-9a51-0d6f6f1b2c01'
export const NOTE_CURRENT = '2d0e6a52-1f1d-4c8e-9a51-0d6f6f1b2c02'

export function thread(
  id: string,
  page: string,
  state: string,
  author: string,
  over: Record<string, unknown> = {},
  resolvedBy: string | null = null,
): Res {
  return {
    type: 'comment-thread',
    id,
    attributes: {
      page,
      anchor: {
        section: 'summary',
        exact: 'one contract for the server and the app',
        prefix: 'Millwork reads ',
        suffix: ', and writes the models.',
        pageHash: PRD_HASH,
      },
      state,
      anchorLost: state === 'outdated',
      createdAt: '2026-12-01T09:00:00.000Z',
      resolvedAt: null,
      ...over,
    },
    relationships: { author: link('user', author), resolvedBy: link('user', resolvedBy) },
  }
}

export function comment(
  id: string,
  threadId: string,
  author: string,
  body: string,
  over: Record<string, unknown> = {},
): Res {
  return {
    type: 'comment',
    id,
    attributes: {
      body,
      createdAt: '2026-12-01T09:00:01.000Z',
      editedAt: null,
      deleted: false,
      ...over,
    },
    relationships: { thread: link('comment-thread', threadId), author: link('user', author) },
  }
}

export function note(
  id: string,
  title: string,
  status: string,
  over: Record<string, unknown> = {},
): Res {
  return {
    type: 'document',
    id,
    attributes: {
      title,
      kind: 'note',
      project: 'millwork',
      group: 'Codegen',
      parent: PRD,
      status,
      createdAt: '2026-12-02T10:00:00.000Z',
      updatedAt: '2026-12-03T11:30:00.000Z',
      publish: { state: 'none', prUrl: null, key: null, hash: null, error: null },
      ...over,
    },
    relationships: { owner: link('user', ANA.id) },
  }
}

export interface World {
  users: Res[]
  threads: Res[]
  comments: Res[]
  notes: Res[]
  /** The tokens that the server knows (`KB_API_TOKENS`). */
  tokens: Set<string>
}

export function world(): World {
  return {
    users: [ANA, BO, CY],
    threads: [
      thread(T_OPEN, PRD, 'open', ANA.id),
      thread(
        T_RESOLVED,
        PRD,
        'resolved',
        BO.id,
        { createdAt: '2026-12-02T08:00:00.000Z', resolvedAt: '2026-12-04T16:20:00.000Z' },
        ANA.id,
      ),
      thread(T_OUTDATED, ADR, 'outdated', CY.id, { createdAt: '2026-12-03T08:00:00.000Z' }),
    ],
    comments: [
      comment(C1, T_OPEN, ANA.id, 'Does the app read the same file?'),
      comment(C2, T_OPEN, BO.id, 'Yes. See the codegen step.', {
        createdAt: '2026-12-01T10:15:00.000Z',
        editedAt: '2026-12-01T10:20:00.000Z',
      }),
      comment(C3, T_RESOLVED, BO.id, '', { createdAt: '2026-12-02T08:00:01.000Z', deleted: true }),
      comment(C4, T_OUTDATED, CY.id, 'This decision needs a date.', {
        createdAt: '2026-12-03T08:00:01.000Z',
      }),
    ],
    notes: [
      note(NOTE_CURRENT, 'How the codegen handles enums', 'current', {
        updatedAt: '2026-12-05T09:00:00.000Z',
        publish: {
          state: 'merged',
          prUrl: 'https://github.com/ember-workbench/millwork/pull/31',
          key: 'note/2026-12-02-enums',
          hash: 'abc123',
          error: null,
        },
      }),
      note(NOTE_DRAFT, 'Open questions for the next review', 'draft', { group: '', parent: null }),
    ],
    tokens: new Set([FAKE_KB_TOKEN]),
  }
}

/** From CONTRACT.md, "The index: `index.json` (version 1)". */
export const INDEX = {
  version: 1,
  name: 'Ember Workbench',
  url: 'https://ember-workbench.dev/knowledge-base/',
  changed: '2026-12-05',
  projects: [
    {
      slug: 'millwork',
      repo: 'ember-workbench/millwork',
      name: 'Millwork',
      docs: 'https://joegaudet.com/millwork/',
      pagesUrl: 'https://joegaudet.com/millwork/docs/',
      kb: '',
      problem: '',
      groups: [{ id: 'codegen', title: 'Codegen', summary: '', pages: [PRD] }],
    },
  ],
  pages: [
    {
      id: PRD,
      project: 'millwork',
      key: 'prd/2026-11-20-codegen',
      kind: 'prd',
      title: 'Codegen from one contract',
      status: 'Draft',
      state: 'draft',
      owner: 'Bo',
      summary: '…',
      date: '2026-11-20',
      url: 'https://joegaudet.com/millwork/docs/prd/2026-11-20-codegen/index.html',
      parent: null,
      group: 'Codegen',
      sections: [{ id: 'summary', title: 'Summary' }],
      sha256: PRD_HASH,
      changes: [{ date: '2026-11-20', author: 'Bo', change: 'First version' }],
    },
  ],
}

const fail = (status: number, title: string, detail?: string) =>
  reply(
    { errors: [{ status: String(status), title, ...(detail ? { detail } : {}) }] },
    { status, headers: { 'content-type': JSON_API } },
  )
const jsonApi = (body: unknown) => reply(body, { headers: { 'content-type': JSON_API } })

/** Adds the routes of the fake server. Each token of `accept` also reads, for the suite. */
export function lumberyardRoutes(
  service: FakeService,
  state: World = world(),
  accept: readonly string[] = [],
): World {
  // `reader()` of server/src/app.ts: an agent token reads, anything else gets 401.
  const refused = (request: FakeRequest) => {
    const header = request.headers.get('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7) : ''
    return state.tokens.has(token) || accept.includes(token)
      ? undefined
      : fail(401, 'Sign in first')
  }
  const usersOf = (ids: (string | undefined)[]) => state.users.filter(u => ids.includes(u.id))
  const id = (res: Res, name: string) => res.relationships?.[name]?.data?.id

  service
    .on('GET', '/api/index', () => reply(INDEX, { headers: { 'cache-control': 'no-cache' } }))
    .on('GET', '/api/threads', request => {
      const no = refused(request)
      if (no) return no
      const page = request.query.get('page') || undefined
      const wanted = request.query.get('state') || undefined
      if (wanted !== undefined && !['open', 'resolved', 'outdated'].includes(wanted)) {
        return fail(400, 'Bad request', 'state must be one of open, resolved, outdated.')
      }
      const threads = state.threads.filter(
        t => (!page || t.attributes.page === page) && (!wanted || t.attributes.state === wanted),
      )
      const comments = state.comments.filter(c => threads.some(t => t.id === id(c, 'thread')))
      const shown = threads.filter(t => comments.some(c => id(c, 'thread') === t.id))
      return jsonApi({
        data: shown,
        included: [
          ...comments,
          ...usersOf([
            ...shown.flatMap(t => [id(t, 'author'), id(t, 'resolvedBy')]),
            ...comments.map(c => id(c, 'author')),
          ]),
        ],
      })
    })
    .on('GET', '/api/documents', request => {
      const no = refused(request)
      if (no) return no
      const notes = [...state.notes].sort((a, b) =>
        String(b.attributes.updatedAt).localeCompare(String(a.attributes.updatedAt)),
      )
      return jsonApi({ data: notes, included: usersOf(notes.map(n => id(n, 'owner'))) })
    })
    .on('GET', '/api/documents/{id}', request => {
      const no = refused(request)
      if (no) return no
      const found = state.notes.find(n => n.id === request.params.id)
      if (!found) return fail(404, 'Not found')
      return jsonApi({ data: found, included: usersOf([id(found, 'owner')]) })
    })
  return state
}
