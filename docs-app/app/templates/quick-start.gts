import { Sample } from 'docs-app/components/example'
import shared from '../../samples/quick-start/shared.ts?raw'
import web from '../../samples/quick-start/web.ts?raw'
import worker from '../../samples/quick-start/worker.ts?raw'
import connect from '../../samples/quick-start/connect.ts?raw'
import agent from '../../samples/quick-start/agent.ts?raw'

<template>
  <h1>Quick start</h1>
  <p class="lead">
    Make the runtime, run the two processes, connect an account and give the tools to an agent.
  </p>
  <div class="notice">
    <p>
      Install the packages first: see
      <a href="#/">What Biscuit is</a>. No part of this page ran against GitHub or Slack.
    </p>
  </div>

  <h2>1. Register an app at each service</h2>
  <p>
    Biscuit has no app of its own at a service. Your app registers one at GitHub and one at Slack.
    Each connector page lists the fields: see
    <a href="#/github">GitHub</a>
    and
    <a href="#/slack">Slack</a>.
  </p>
  <p>Then set these variables. <code>envSecrets()</code> reads them.</p>
  <pre tabindex="0"><code class="language-bash">DATABASE_URL=postgres://…
BISCUIT_ENCRYPTION_KEY=…          # openssl rand -base64 32
BISCUIT_STATE_SECRET=…            # 16 characters or more
BISCUIT_SESSION_SECRET=…          # 16 characters or more
BISCUIT_GITHUB_CLIENT_ID=…
BISCUIT_GITHUB_CLIENT_SECRET=…
BISCUIT_GITHUB_WEBHOOK_SECRET=…
BISCUIT_SLACK_CLIENT_ID=…
BISCUIT_SLACK_CLIENT_SECRET=…
BISCUIT_SLACK_SIGNING_SECRET=…</code></pre>

  <h2>2. Make the runtime</h2>
  <p>
    Both processes import one file. It has the store, the secrets, the policy and the connectors.
  </p>
  <Sample @file="quick-start/shared.ts" @source={{shared}} />
  <p>
    The policy is the important part. With no
    <code>approveWrite</code>, each write is refused. With no
    <code>filterQuery</code>, each query is refused in production mode. See
    <a href="#/concepts">Concepts</a>.
  </p>

  <h2>3. Run the web process</h2>
  <p>
    The web process serves the API, the OAuth flow and the webhooks. Your own session check says
    who the caller is.
  </p>
  <Sample @file="quick-start/web.ts" @source={{web}} />
  <p>
    Give each service the webhook URL and the callback URL. The route
    <code>GET /biscuit/connectors</code>
    lists both for each connector.
  </p>

  <h2>4. Run the worker</h2>
  <p>The worker fills the mirror and keeps it current. Start one, or more than one.</p>
  <Sample @file="quick-start/worker.ts" @source={{worker}} />

  <h2>5. Connect an account</h2>
  <p>
    A person connects an account in the browser. The typed client calls the web process. No token
    reaches the browser.
  </p>
  <Sample @file="quick-start/connect.ts" @source={{connect}} />
  <p>
    An Ember app uses
    <code>&lt;BiscuitConnect&gt;</code>
    for this step: see
    <a href="#/ember">Ember</a>.
  </p>

  <h2>6. Hand the tools to an agent</h2>
  <p>
    <code>createTools</code>
    gives seven tools by default. The agent finds an action, runs it and reads the mirror through
    them. Each call goes through your policy.
  </p>
  <Sample @file="quick-start/agent.ts" @source={{agent}} />
  <p>
    A write that your policy holds gives the agent a
    <code>pending_approval</code>
    result. A person then decides it in your app. See the
    <a href="#/demo">demo</a>
    for the whole path.
  </p>
  <p class="next">Next: <a href="#/concepts">Concepts</a>.</p>
</template>
