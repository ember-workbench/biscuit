import { pullRef } from '@biscuit-ts/github/base'
import { connectorConformance } from '@biscuit-ts/test-support/conformance'
import { CAPABILITIES, kiln } from '../src/index.js'
import { kilnGithub, mixedNodes, prNode226 } from './helpers.js'
import { PRD } from './kiln-fixtures.js'

connectorConformance(kiln, {
  // With no connection (the auth checks), the suite cannot read the base URL of the connector.
  service: { baseUrl: 'https://api.github.com' },
  routes: service =>
    kilnGithub(service, {
      created: mixedNodes(),
      pulls: { 'ember-workbench/ember-lattice#226': prNode226() },
    }),
  connection: { kind: 'user', account: 'joegaudet' },
  // The parity check. Kiln has no API schema, so there is no operation list to read. The list
  // here is `CAPABILITIES`: each thing that Kiln does or plans (src/capabilities.ts), found in
  // the source and the PRDs of Kiln. The check then proves this: each read of Kiln has an
  // action, and each other capability (each planned write) has a reason in `kiln.skipped`.
  // It does not prove that the list is whole: a person made it.
  schemaOperations: [...CAPABILITIES],
  actionSamples: {
    'kiln.stacks.list': { links: true },
    'kiln.stacks.get': { repo: 'ember-workbench/ember-lattice', number: 226 },
    'kiln.pullRequests.get': { repo: 'ember-workbench/ember-lattice', number: 226 },
    'kiln.links.get': { repo: 'ember-workbench/ember-lattice' },
    'kiln.links.forPullRequest': { repo: 'ember-workbench/ember-lattice', number: 226 },
  },
  sync: {
    // Each pass derives each record again, in one page. So there is no middle cursor.
    stacks: {
      singlePage: true,
      refetch: { connector: 'kiln', type: 'stack', id: 'ember-workbench/ember-lattice#stack-12' },
    },
    links: {
      singlePage: true,
      refetch: { connector: 'kiln', type: 'link', id: `ember-workbench/ember-lattice:${PRD}#WI-8` },
    },
  },
  // Neither type maps onto a shared type. Both have a text for search and for the link pass.
  searchableTypes: ['stack', 'link'],
  referenceSamples: [
    {
      text: 'Review https://ember-workbench.dev/kiln/app/#/pr/ember-workbench/ember-lattice/226/files',
      ref: pullRef('ember-workbench/ember-lattice', 226),
    },
    { text: 'The list is at https://ember-workbench.dev/kiln/app/', ref: null },
    { text: 'kiln://app/#/pr/ember-workbench/ember-lattice/226/files', ref: null },
  ],
})
