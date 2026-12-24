import { Example } from 'docs-app/components/example'
import FakeApi from 'docs-app/components/fake-api'
import MarquetryDemo from 'docs-app/components/demos/marquetry-demo'
import source from 'docs-app/components/demos/marquetry-demo.gts?raw'

const Intro = <template>
  <h1>Marquetry</h1>
  <p class="lead">
    <code>@biscuit-ts/marquetry</code>
    puts Biscuit in
    <a href="https://ember-workbench.dev/marquetry/">Marquetry</a>: generated UI for agents. A
    model picks a component from a catalog and writes its props. Your app renders it.
  </p>
  <p>The package has three parts:</p>
  <ul>
    <li><strong>A catalog and a registry.</strong> Ten entries that a model can put in generated UI.</li>
    <li><strong>Tool components.</strong> They show the result of a Biscuit tool call in a chat.</li>
    <li><strong>A prompt fragment.</strong> It tells a model when to use each entry. It is made from the catalog.</li>
  </ul>
  <p>
    The components reuse
    <code>@biscuit-ts/ember</code>. Configure the
    <code>biscuit</code>
    service first: see
    <a href="#/ember">Ember</a>.
  </p>
</template>

const TheCatalogEntries = <template>
  <h2>The catalog entries</h2>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Entry</th><th scope="col">Props</th><th scope="col">Data comes from</th></tr>
      </thead>
      <tbody>
        <tr><td><code>BiscuitRecordCard</code></td><td><code>connector</code>, <code>type</code>, <code>id</code></td><td>The mirror</td></tr>
        <tr><td><code>BiscuitPersonCard</code></td><td>The fields of a person</td><td>The props</td></tr>
        <tr><td><code>BiscuitMessageCard</code></td><td>The fields of a message</td><td>The props</td></tr>
        <tr><td><code>BiscuitThreadCard</code></td><td>The fields of a thread</td><td>The props</td></tr>
        <tr><td><code>BiscuitWorkItemCard</code></td><td>The fields of a work item</td><td>The props</td></tr>
        <tr><td><code>BiscuitRepoCard</code></td><td>The fields of a repo</td><td>The props</td></tr>
        <tr><td><code>BiscuitRecordList</code></td><td><code>title</code>, <code>records</code> (50 at most)</td><td>Both</td></tr>
        <tr><td><code>BiscuitLinkedRecords</code></td><td><code>connector</code>, <code>type</code>, <code>id</code>, <code>title</code></td><td>The mirror</td></tr>
        <tr><td><code>BiscuitConnectionStatus</code></td><td><code>connectionId</code></td><td>The API</td></tr>
        <tr><td><code>BiscuitApproval</code></td><td><code>approvalId</code></td><td>The API</td></tr>
      </tbody>
    </table>
  </div>
  <p>
    <strong><code>BiscuitRecordCard</code> is the safer choice.</strong>
    The model passes only a reference. The app loads the record, so the policy of the host app
    applies and the content is the real record.
  </p>
</template>

const ALiveExample = <template>
  <h2>A live example</h2>
  <div class="notice">
    <p>
      The real
      <code>&lt;Render&gt;</code>
      of Marquetry shows four fixed specs, with the real catalog and registry. No model wrote
      them. The API is the in-page runtime of this guide, with fake services.
    </p>
  </div>
  <FakeApi>
    <Example @title="Render, with the Biscuit catalog" @source={{source}} @language="handlebars">
      <MarquetryDemo />
    </Example>
  </FakeApi>
  <p>
    The last spec has two props that the schema does not list. Marquetry refuses it and shows its
    fallback. The
    <a href="#/demo">demo</a>
    shows the approval entry with a real pending write.
  </p>
</template>

const TheApprovalEntry = <template>
  <h2>The approval entry</h2>
  <ul>
    <li><strong>Only a person approves.</strong> A click calls the <code>biscuit</code> service, with the session of your app.</li>
    <li><strong>The model can only place the card.</strong> The one prop is the id. The entry has no event.</li>
    <li>
      <strong>The model cannot change what the card says.</strong>
      The card reads the action, the input, the risk and the connection from the server.
    </li>
    <li>An id that the server does not know shows "No such approval" and no button.</li>
  </ul>
  <p>
    Do not add a catalog action that approves. Do not give the approve route to an agent.
  </p>
</template>

const TextAndAddresses = <template>
  <h2>Text and addresses</h2>
  <ul>
    <li>Each text of a record, of a tool result or of a prop is shown as text. It is never markup.</li>
    <li>Only an <code>http:</code> or <code>https:</code> address opens.</li>
    <li>A card of inline props loads no image. An image address of a model could carry data to another host.</li>
  </ul>
</template>

const ToolComponents = <template>
  <h2>Tool components</h2>
  <p>
    The chat of Marquetry takes a map from a tool name to a component.
    <code>biscuitToolComponents</code>
    is that map for the tools with a fixed name.
    <code>biscuitToolComponentsFor(tools)</code>
    builds it for your own tool list.
  </p>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Tool</th><th scope="col">Shows</th></tr>
      </thead>
      <tbody>
        <tr><td><code>biscuit_query</code>, <code>biscuit_search</code></td><td>A list of records or of hits.</td></tr>
        <tr><td><code>biscuit_get_record</code></td><td>One record.</td></tr>
        <tr><td><code>biscuit_links</code></td><td>Linked records, by connector.</td></tr>
        <tr><td><code>biscuit_run_action</code>, a tool of one action</td><td>Done, pending approval, or refused.</td></tr>
      </tbody>
    </table>
  </div>
  <p>
    A pending result shows the live approval card, loaded from the server by its id. The chat
    also has its own gate for a tool call. That gate is not a Biscuit approval: the policy of
    your app still decides each write.
  </p>
</template>

const ThePromptFragment = <template>
  <h2>The prompt fragment</h2>
  <p>
    <code>biscuitPromptFor(catalog)</code>
    gives text for the system prompt. It lists each Biscuit entry of the catalog, the entry for
    each tool, and the rules. It copies no description, so it cannot drift from the catalog.
  </p>
</template>

const LimitsOfThisVersion = <template>
  <h2>Limits of this version</h2>
  <ul>
    <li>No test of the package renders the real chat of Marquetry. A type check proves that the map fits.</li>
    <li><code>biscuit_find_actions</code> and <code>biscuit_list_connections</code> have no tool component.</li>
    <li>A decision in the approval card does not write to the thread of the chat.</li>
    <li>A list shows 50 records at most. Each reference is one request.</li>
    <li>The texts are English. There is no translation hook.</li>
    <li>This guide shows no tool component live. It has no chat.</li>
  </ul>
  <p class="next">Next: <a href="#/rails-django">Rails and Django</a>.</p>
</template>

<template>
  <Intro />

  <TheCatalogEntries />

  <ALiveExample />

  <TheApprovalEntry />

  <TextAndAddresses />

  <ToolComponents />

  <ThePromptFragment />

  <LimitsOfThisVersion />
</template>
