import { Sample } from 'docs-app/components/example'
import ConnectorFacts from 'docs-app/components/connector-facts'
import source from '../../samples/connectors/github.ts?raw'

const Intro = <template>
  <h1>GitHub</h1>
  <p class="lead">
    <code>@biscuit-ts/github</code>: each REST operation of the GitHub OpenAPI description as an
    action, two GraphQL actions, and a mirror of repositories, issues, pull requests, comments,
    reviews and users.
  </p>
  <div class="notice">
    <p>
      <strong>Nothing here ran against GitHub.</strong>
      The test fixtures are examples of the schema, or hand-made.
    </p>
  </div>
</template>

const WhatTheHostAppMustRegister = <template>
  <h2>What the host app must register</h2>
  <p>Register a GitHub App. It gives both identities: a person, and an install.</p>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Field of the GitHub App</th><th scope="col">Value</th></tr>
      </thead>
      <tbody>
        <tr><td>Callback URL</td><td>The <code>callbackUrl</code> of <code>GET /biscuit/connectors</code>.</td></tr>
        <tr><td>Setup URL</td><td>The same callback. GitHub sends the installation id there.</td></tr>
        <tr><td>Request user authorization (OAuth) during installation</td><td>On. The install flow needs the code.</td></tr>
        <tr><td>Expire user authorization tokens</td><td>On. The connector refreshes them.</td></tr>
        <tr><td>Webhook URL</td><td>The <code>webhookUrl</code> of <code>GET /biscuit/connectors</code>.</td></tr>
        <tr><td>Webhook secret</td><td>The secret <code>webhookSecret</code>.</td></tr>
        <tr><td>Webhook content type</td><td><code>application/json</code>. A form body is ignored.</td></tr>
      </tbody>
    </table>
  </div>
  <ul>
    <li>Repository permissions for the mirror: Metadata, Issues, Pull requests and Contents, each read.</li>
    <li>Organization permission: Members, read.</li>
    <li>Give write access for the actions that your agents run.</li>
    <li>
      Events:
      <code>issues</code>,
      <code>issue_comment</code>,
      <code>pull_request</code>,
      <code>pull_request_review</code>,
      <code>pull_request_review_comment</code>,
      <code>repository</code>,
      <code>member</code>.
    </li>
  </ul>
  <p>
    An OAuth app also works for the grant of a person. It has no install, and its tokens do not
    expire.
  </p>

  <ConnectorFacts @id="github" />
  <p>
    The total is 1,281 REST actions and 2 GraphQL actions. A person reviewed 40 of them. 260
    actions run only with the grant of a person. The package README lists 6 operations with no
    action.
  </p>
  <p>
    <strong>A new issue is a write.</strong>
    <code>github.issues.create</code>
    has the risk <code>write</code>, not <code>public</code>.
  </p>
  <p>
    <strong>Seven actions are opt-in.</strong>
    They return a secret: a runner registration token, a runner remove token, the configuration
    of a just-in-time runner, or the secrets of a new GitHub App. The default connector does not
    have them, so no tool and no MCP client finds them. Add one by name with
    <code>createGithub(&lbrace; optIn: [name] &rbrace;)</code>. The export
    <code>optIn</code>
    lists the names.
  </p>
  <p>
    <strong>The install flow checks the person.</strong>
    The installation id in the callback is a plain number. A person can change it. So the
    connector checks that the person can reach that installation. A callback with no code is
    refused.
  </p>
</template>

const UseAPartOfTheConnector = <template>
  <h2>Use a part of the connector</h2>
  <p>
    The full package is 4.09 MB of JavaScript, not minified. Import the base and the groups that
    you need. The base is 50 KB. There are 48 groups.
  </p>
  <Sample @file="connectors/github.ts" @source={{source}} />
</template>

const SyncAndWebhooks = <template>
  <h2>Sync and webhooks</h2>
  <ul>
    <li><strong>Webhooks are the primary path.</strong> They carry each live change at once.</li>
    <li>The polls are the safety net. Each resource of a repository polls one time in an hour.</li>
    <li>The first pass reads changes of the last 90 days (<code>backfillDays</code>).</li>
    <li>The cursor holds the repository, the phase and the page. A pass that stops goes on there.</li>
    <li>
      The signature is
      <code>X-Hub-Signature-256</code>: the HMAC-SHA256 of the raw body. GitHub signs no time, so
      no request is stale.
    </li>
    <li>The delivery id is <code>X-GitHub-Delivery</code>.</li>
  </ul>
  <p>
    The link pass finds issue and pull request URLs, comment URLs and the short form
    <code>owner/repo#123</code>. A bare
    <code>#123</code>
    is not a reference.
  </p>
</template>

const Limits = <template>
  <h2>Limits</h2>
  <ul>
    <li>The default set has no action that returns a runner token or the secrets of a new GitHub App. Those actions are opt-in.</li>
    <li>A secret scanning alert in a result still holds the secret that GitHub found.</li>
    <li>A webhook finds a connection by the installation id. A user connection gets events only for repositories that the user owns.</li>
    <li>An <code>installation</code> <code>deleted</code> or <code>suspend</code> event does not change the status of the connection.</li>
    <li>A repository that leaves the list stays in the mirror until a webhook removes it.</li>
    <li>After a rename, the records of the issues keep the old ids until the next sync.</li>
    <li>A user record has no scope. A policy with a scope list for GitHub hides users.</li>
    <li>An <code>/issues/123</code> URL of a pull request gives a link to an issue that does not exist.</li>
    <li>The <code>reviews</code> resource finds a new review only when the pull request changes its update time.</li>
    <li>For a GitHub Enterprise Server, the OAuth grant and the references need <code>createGithub(&lbrace; baseUrl &rbrace;)</code>.</li>
  </ul>
</template>

const NotVerifiedAgainstTheLiveService = <template>
  <h2>Not verified against the live service</h2>
  <p>The package states one fact: nothing ran against GitHub. That includes:</p>
  <ul>
    <li>Each request and each response. No test of the package calls GitHub.</li>
    <li>The OAuth flow, the install flow and the refresh of a user token.</li>
    <li>The webhook signature and the event shapes, beyond the examples of the schema.</li>
    <li>The rate limit headers.</li>
  </ul>
  <p class="next">Next: <a href="#/slack">Slack</a>.</p>
</template>

<template>
  <Intro />

  <WhatTheHostAppMustRegister />

  <UseAPartOfTheConnector />

  <SyncAndWebhooks />

  <Limits />

  <NotVerifiedAgainstTheLiveService />
</template>
