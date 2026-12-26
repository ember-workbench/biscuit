const Intro = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h1>What Biscuit is</h1>
  <p class="lead">
    Biscuit connects the agents of your app to the services your team uses. It is a set of
    TypeScript packages that you run in your own app.
  </p>
  <p>Biscuit gives an agent three things:</p>
  <ul>
    <li>
      <strong>Actions.</strong>
      An action is one operation of a service, for example
      <code>github.issues.create</code>. Each action has a risk label.
    </li>
    <li>
      <strong>A mirror.</strong>
      The mirror is a copy of the records of each service in your Postgres database. An agent can
      query it and search it.
    </li>
    <li>
      <strong>Links.</strong>
      A link joins two records of two services, for example a Slack message and the pull request
      that it names.
    </li>
  </ul>
  <p>
    Your app owns the policy. Your code decides which write runs, which write waits for a person,
    and what each caller can read. With no policy, Biscuit refuses.
  </p>
</template>

const TheTwoProcesses = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>The two processes</h2>
  <p>Biscuit runs as two processes that share one Postgres store. They share nothing else.</p>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Process</th><th scope="col">Package</th><th scope="col">What it does</th></tr>
      </thead>
      <tbody>
        <tr>
          <td>The web process</td>
          <td><code>@biscuit-ts/server</code></td>
          <td>It serves the OAuth flow, the webhooks, the action and query API, and MCP.</td>
        </tr>
        <tr>
          <td>The worker</td>
          <td><code>@biscuit-ts/worker</code></td>
          <td>It fills the mirror, polls each service and keeps the sync status.</td>
        </tr>
      </tbody>
    </table>
  </div>
  <p>
    The web process is one Fetch handler. It runs in a Node server or in a serverless function.
    The worker is a long-lived Node program, or a function that a schedule calls. See
    <a href="#/hosting">Hosting recipes</a>.
  </p>
</template>

const ThePackages = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>The packages</h2>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Package</th><th scope="col">Use</th></tr>
      </thead>
      <tbody>
        <tr><td><code>@biscuit-ts/core</code></td><td>The runtime, the connector SDK, the policy hooks and the link pass.</td></tr>
        <tr><td><code>@biscuit-ts/store</code></td><td>The Postgres store: the mirror, the sealed tokens, search.</td></tr>
        <tr><td><code>@biscuit-ts/server</code></td><td>The web process and the typed client.</td></tr>
        <tr><td><code>@biscuit-ts/worker</code></td><td>The worker process.</td></tr>
        <tr><td><code>@biscuit-ts/tools</code>, <code>@biscuit-ts/mcp</code></td><td>Tools for an agent SDK, and an MCP server.</td></tr>
        <tr><td><code>@biscuit-ts/ember</code></td><td>A service, resources and components for an Ember app.</td></tr>
        <tr><td><code>@biscuit-ts/millwork</code>, <code>@biscuit-ts/dovetail</code></td><td>WarpDrive records and live updates.</td></tr>
        <tr><td><code>@biscuit-ts/codegen</code>, <code>@biscuit-ts/test-support</code></td><td>The tools to write and test a connector.</td></tr>
        <tr><td>Seven connectors</td><td>GitHub, Slack, Linear, Notion, Benchdog, Kiln and Lumberyard.</td></tr>
        <tr><td><code>@biscuit-ts/cli</code></td><td>Copies the source of a connector or a component into your app. See <a href="#/copy">Copy the source</a>.</td></tr>
      </tbody>
    </table>
  </div>
</template>

const TheStatusA0XPreview = <template>
  <h2>The status: a 0.x preview</h2>
  <div class="notice">
    <p>
      <strong>Biscuit 0.1.0 is on npm.</strong>
      The gem
      <code>biscuit-ts-rails</code>
      is on RubyGems. The Python package is not published yet. The API can change before 1.0.
    </p>
    <p>
      <strong>No connector ran against its live service.</strong>
      Each connector passes its tests against a fake service. Each connector page lists what
      nobody verified.
    </p>
  </div>
  <p>Install the packages that you use. You need Node 22.12 or later.</p>
  <pre tabindex="0"><code class="language-bash">pnpm add @biscuit-ts/core @biscuit-ts/store @biscuit-ts/server @biscuit-ts/worker
pnpm add @biscuit-ts/github @biscuit-ts/slack @biscuit-ts/tools</code></pre>
  <p>
    Add one package for each service that you connect, for example
    <code>@biscuit-ts/linear</code>.
  </p>
</template>

const HowToReadThisGuide = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>How to read this guide</h2>
  <ul>
    <li>
      A block with the tag
      <em>typechecked</em>
      is a file of the repository. The guide tests compile it against the built packages.
    </li>
    <li>
      A block with the tag
      <em>live</em>
      runs in this page. Its API is a real Biscuit runtime in the browser, with fake services.
    </li>
    <li>A block with a tag in capitals, such as NOT RUN, says so plainly. Read the tag.</li>
  </ul>
  <p class="next">
    Next:
    <a href="#/quick-start">Quick start</a>, or the
    <a href="#/demo">demo</a>.
  </p>
</template>

<template>
  <Intro />

  <TheTwoProcesses />

  <ThePackages />

  <TheStatusA0XPreview />

  <HowToReadThisGuide />
</template>
