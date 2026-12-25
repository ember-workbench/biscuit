const Intro = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h1>Copy the source</h1>
  <p class="lead">
    Use the connectors and the components from npm, or copy their source into your app and own
    it. The
    <code>@biscuit-ts/cli</code>
    package copies a part, as the
    <code>add</code>
    command of shadcn/ui does.
  </p>
  <div class="notice">
    <p>
      <strong>The CLI is not on npm yet.</strong>
      It comes with the next release of Biscuit. Until then, build the repository and run the CLI
      from it:
      <code>node packages/cli/bin/biscuit.mjs add notion --cwd ../my-app</code>.
    </p>
  </div>
</template>

const CopyAConnector = <template>
  <h2>Copy a connector</h2>
  <pre tabindex="0"><code class="language-bash">npx @biscuit-ts/cli add github-base</code></pre>
  <pre tabindex="0"><code class="language-text">Created app/biscuit/github/base.ts
Created app/biscuit/github/auth.ts
Created app/biscuit/github/hosts.ts
Created app/biscuit/github/graphql.ts
Created app/biscuit/github/mapping.ts
Created app/biscuit/github/rate-limit.ts
Created app/biscuit/github/references.ts
Created app/biscuit/github/sync.ts
Created app/biscuit/github/webhooks.ts

Installing @biscuit-ts/core@^0.1.0 @sindresorhus/is@^8.1.0 graphql@^16.11.0 with npm…</code></pre>
  <p>
    The command writes the part and each file that it imports into
    <code>app/biscuit/</code>. Each connector gets a folder of its own. The copies keep the folder
    layout of the package, so their relative imports stay correct.
  </p>
  <p>
    Then the command installs the npm packages that the copies import and your app does not have.
    It uses the package manager of your lockfile. Name more than one part, or use
    <code>--all</code>.
    <code>npx @biscuit-ts/cli list</code>
    shows the names.
  </p>
  <p>
    Give your copy to
    <code>createBiscuit</code>
    in place of the npm connector.
    <code>github-base</code>
    has no REST action, so add the groups that your agents use from
    <code>@biscuit-ts/github</code>:
  </p>
  <pre tabindex="0"><code class="language-typescript">import { githubConnector } from './app/biscuit/github/base.ts'
import { actions as issues } from '@biscuit-ts/github/actions/issues'
import { actions as pulls } from '@biscuit-ts/github/actions/pulls'

export const github = githubConnector(&lbrace; actions: [...issues, ...pulls] &rbrace;)</code></pre>
</template>

const TheParts = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>The parts</h2>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Part</th><th scope="col">What <code>add</code> copies</th></tr>
      </thead>
      <tbody>
        <tr>
          <td><code>github</code>, <code>slack</code>, <code>linear</code>, <code>notion</code></td>
          <td>The service connector, with the actions that the codegen wrote from the schema of the service. <code>github</code> also copies <code>github-base</code>.</td>
        </tr>
        <tr>
          <td><code>github-base</code></td>
          <td>The GitHub connector with no REST action: auth, sync, webhooks, references, rate limits and the two GraphQL actions.</td>
        </tr>
        <tr>
          <td><code>benchdog</code>, <code>kiln</code>, <code>lumberyard</code></td>
          <td>The connectors for Workbench apps.</td>
        </tr>
        <tr>
          <td><code>approval-card</code>, <code>approvals</code>, <code>connect</code>, <code>sync-status</code>, <code>records</code>, <code>fields</code></td>
          <td>The components of <code>@biscuit-ts/ember</code>, with the service, the resources and the helpers that they import. They go in <code>app/biscuit/ember/</code>.</td>
        </tr>
        <tr>
          <td><code>marquetry</code></td>
          <td>The catalog entries, the cards, the tool components and the prompt of <code>@biscuit-ts/marquetry</code>.</td>
        </tr>
      </tbody>
    </table>
  </div>
  <p>
    The copies of
    <code>github</code>,
    <code>slack</code>,
    <code>linear</code>
    and
    <code>notion</code>
    are large: 25,000 to 58,000 lines, most of them generated actions. To own only the
    hand-written part of GitHub, copy
    <code>github-base</code>.
  </p>
  <p>
    The CLI does not copy the runtime (<code>core</code>,
    <code>store</code>,
    <code>server</code>,
    <code>worker</code>,
    <code>tools</code>,
    <code>mcp</code>),
    <code>codegen</code>,
    <code>test-support</code>,
    <code>ical</code>,
    <code>dovetail</code>
    or
    <code>millwork</code>. Install them from npm.
  </p>
</template>

const WhereTheCopiesGo = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>Where the copies go</h2>
  <p>
    The default folder is
    <code>app/biscuit</code>. The connectors run in the web process and the worker, and Node
    imports them from any folder. The Ember components must be in
    <code>app/</code>
    for a classic Ember build.
  </p>
  <p>
    For a server that keeps its code in
    <code>src/</code>, give a path to the first
    <code>add</code>:
  </p>
  <pre tabindex="0"><code class="language-bash">npx @biscuit-ts/cli add notion --path src/biscuit</code></pre>
  <p>
    When your server and your Ember app are two packages, run
    <code>add</code>
    in each package, or use
    <code>--cwd</code>. Each package gets its own
    <code>biscuit.json</code>.
  </p>
</template>

const WhatTheCopiesNeed = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>What the copies need</h2>
  <ul>
    <li>
      <strong>TypeScript.</strong>
      The copies are
      <code>.ts</code>
      and
      <code>.gts</code>
      files. The relative imports of a connector end in
      <code>.js</code>, as TypeScript writes them. Compile the copies with
      <code>tsc</code>, or run them with a tool that maps
      <code>.js</code>
      to
      <code>.ts</code>, for example
      <code>tsx</code>
      or a bundler. Plain
      <code>node</code>
      does not run them.
    </li>
    <li>
      <strong>The runtime from npm.</strong>
      Each connector imports
      <code>@biscuit-ts/core</code>.
      <code>kiln</code>
      imports
      <code>@biscuit-ts/github</code>, and
      <code>marquetry</code>
      imports
      <code>@biscuit-ts/ember</code>. To use your copy in their place, change those imports.
    </li>
    <li>
      <strong>The
        <code>biscuit</code>
        service.</strong>
      A copy of
      <code>approval-card</code>,
      <code>approvals</code>,
      <code>connect</code>
      or
      <code>sync-status</code>
      uses the service. Install
      <code>@biscuit-ts/ember</code>, or make
      <code>app/services/biscuit.ts</code>
      export your copy:
      <code>export &lbrace; default &rbrace; from '../biscuit/ember/services/biscuit.ts'</code>. The CLI
      tells you this.
    </li>
    <li>
      <strong>The styles.</strong>
      The components use the class names of
      <code>@biscuit-ts/ember/styles/biscuit.css</code>. Import it, or style the class names
      yourself. See
      <a href="#/ember">Ember</a>.
    </li>
  </ul>
</template>

const BiscuitJson = <template>
  <h2>biscuit.json</h2>
  <p>
    The first
    <code>add</code>
    writes
    <code>biscuit.json</code>
    at the root of your app. It has the folder of the copies and a hash of each file that the CLI
    wrote. With the hashes, a later
    <code>add</code>
    knows the copies that you changed. Commit it with the copies.
  </p>
  <pre tabindex="0"><code class="language-json">&lbrace;
  "path": "app/biscuit",
  "files": &lbrace;
    "github/auth.ts": "23272033…",
    "github/base.ts": "f1f798df…"
  &rbrace;
&rbrace;</code></pre>
  <p>
    After the first
    <code>add</code>, a
    <code>--path</code>
    must agree with the path in the file. To move the copies, move the files and change
    <code>path</code>.
  </p>
</template>

const UpdateACopy = <template>
  <h2>Update a copy</h2>
  <p>
    Your copies do not change when Biscuit changes. To update them, run
    <code>add</code>
    again with the new version. The CLI updates each file that you did not change. For a
    connector, this includes the generated actions. The CLI does not overwrite a file that you
    changed: it asks, or it keeps your file and tells you.
  </p>
  <pre tabindex="0"><code class="language-bash"># The files that change
npx @biscuit-ts/cli@latest add notion --dry-run
# The change to one file
npx @biscuit-ts/cli@latest add notion --diff connector.ts
# Use the new version
npx @biscuit-ts/cli@latest add notion --overwrite</code></pre>
</template>

const Options = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>Options</h2>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Option</th><th scope="col">What it does</th></tr>
      </thead>
      <tbody>
        <tr><td><code>--path &lt;path&gt;</code>, <code>-p</code></td><td>The folder of the copies. The default is the path in <code>biscuit.json</code>, or <code>app/biscuit</code>.</td></tr>
        <tr><td><code>--cwd &lt;cwd&gt;</code>, <code>-c</code></td><td>The folder of your app. The default is the current folder.</td></tr>
        <tr><td><code>--all</code>, <code>-a</code></td><td>Copy all the parts.</td></tr>
        <tr><td><code>--yes</code>, <code>-y</code></td><td>Do not ask. The files that you changed stay as they are.</td></tr>
        <tr><td><code>--overwrite</code>, <code>-o</code></td><td>Overwrite the files that exist.</td></tr>
        <tr><td><code>--silent</code>, <code>-s</code></td><td>Show no output.</td></tr>
        <tr><td><code>--dry-run</code></td><td>Show the changes, and write nothing.</td></tr>
        <tr><td><code>--diff [file]</code></td><td>Show the diffs: the first five changed files, or the named file.</td></tr>
        <tr><td><code>--view [file]</code></td><td>Show the files of this version: the first five, or the named file.</td></tr>
      </tbody>
    </table>
  </div>
  <p class="next">Next: <a href="#/agents">Agents: tools and MCP</a>.</p>
</template>

<template>
  <Intro />

  <CopyAConnector />

  <TheParts />

  <WhereTheCopiesGo />

  <WhatTheCopiesNeed />

  <BiscuitJson />

  <UpdateACopy />

  <Options />
</template>
