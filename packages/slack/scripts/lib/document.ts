// The three files that the extraction writes, from the methods that it read.
import type { MethodRow, ReadMethod } from './operation.ts'
import type { Schema } from './sdk.ts'

const DESCRIPTION =
  'Written by packages/slack/scripts/extract.ts from the TypeScript types of the official ' +
  'Node SDK (MIT). Slack publishes no current OpenAPI file. Do not edit by hand.'

function securityOf(scopes: readonly string[]): Schema {
  const authorizationCode = {
    authorizationUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    scopes: Object.fromEntries(scopes.map(scope => [scope, scope])),
  }
  return { slackAuth: { type: 'oauth2', flows: { authorizationCode } } }
}

/** The OpenAPI document: one POST operation for each method. */
export function documentOf(
  version: string,
  methods: readonly ReadMethod[],
  schemas: Record<string, Schema>,
): Schema {
  const scopes = [...new Set(methods.flatMap(item => item.row.scopes))].sort()
  return {
    openapi: '3.1.0',
    info: {
      title: 'Slack Web API (extracted from @slack/web-api)',
      version,
      description: DESCRIPTION,
      license: { name: 'MIT' },
    },
    servers: [{ url: 'https://slack.com/api' }],
    paths: Object.fromEntries(
      methods.map(({ row, operation }) => [`/${row.method}`, { post: operation }]),
    ),
    components: { securitySchemes: securityOf(scopes), schemas },
  }
}

export function tableOf(version: string, rows: readonly MethodRow[]): Schema {
  return {
    $comment:
      'Written by scripts/extract.ts. The audit table of each Slack method. To change a row, ' +
      'edit scripts/lib/classify.ts and run the extract script.',
    sdk: `@slack/web-api ${version}`,
    methods: rows,
  }
}

/** The text of `src/.generated/skipped.ts`. */
export function skippedText(rows: readonly MethodRow[]): string {
  const lines = rows
    .filter(row => row.status === 'skipped')
    .map(row => `  ${JSON.stringify(`POST /${row.method}`)}: ${JSON.stringify(row.skipReason)},`)
  return [
    '// Written by scripts/extract.ts of @biscuit-ts/slack. Do not edit.',
    '',
    '/** The Slack methods with no action, by parity id, and the reason. */',
    'export const skippedMethods: Readonly<Record<string, string>> = {',
    ...lines,
    '}',
    '',
  ].join('\n')
}
