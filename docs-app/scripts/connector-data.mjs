// Computes the facts of each connector from the built package, for the connector pages.
// Output: .generated/connectors.json (not committed; each build, typecheck and test run writes it).
import { mkdir, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const sources = [
  ['github', '@biscuit-ts/github', 'github'],
  ['slack', '@biscuit-ts/slack', 'slack'],
  ['slackAdmin', '@biscuit-ts/slack', 'slackAdmin'],
  ['linear', '@biscuit-ts/linear', 'linear'],
  ['notion', '@biscuit-ts/notion', 'notion'],
  ['benchdog', '@biscuit-ts/benchdog', 'benchdog'],
  ['kiln', '@biscuit-ts/kiln', 'kiln'],
  ['lumberyard', '@biscuit-ts/lumberyard', 'lumberyard'],
]

const RISKS = ['read', 'write', 'public', 'destructive']

function summary(connector) {
  const risks = Object.fromEntries(RISKS.map(risk => [risk, 0]))
  for (const action of connector.actions) risks[action.risk] += 1
  return {
    id: connector.id,
    name: connector.name,
    baseUrl: connector.baseUrl,
    auth: connector.auth.map(spec => ({
      type: spec.type,
      kind: spec.kind,
      label: spec.label ?? null,
      secrets: [...(spec.secrets ?? [])],
      scopes: spec.type === 'oauth2' ? [...(spec.scopes ?? [])] : [],
    })),
    actions: connector.actions.length,
    risks,
    types: connector.types.map(type => ({
      name: type.name,
      title: type.title ?? type.name,
      shared: type.shared ?? null,
    })),
    sync: (connector.sync ?? []).map(resource => ({
      name: resource.name,
      types: [...resource.types],
      pollSeconds: resource.pollSeconds ?? null,
    })),
    webhooks: Boolean(connector.webhooks),
    references: (connector.references ?? []).length,
  }
}

const data = {}
for (const [key, specifier, name] of sources) {
  const module = await import(specifier)
  const connector = module[name]
  if (!connector?.actions) throw new Error(`${specifier} has no connector export "${name}".`)
  data[key] = summary(connector)
}

const out = fileURLToPath(new URL('../.generated/connectors.json', import.meta.url))
await mkdir(fileURLToPath(new URL('../.generated/', import.meta.url)), { recursive: true })
await writeFile(out, `${JSON.stringify(data, null, 2)}\n`)
process.stdout.write(
  `${Object.values(data)
    .map(c => `${c.id}: ${c.actions}`)
    .join(', ')}\n`,
)
