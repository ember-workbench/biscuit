import { Sample } from 'docs-app/components/example'
import handler from '../../samples/server/handler.ts?raw'
import adapters from '../../samples/server/adapters.ts?raw'
import secrets from '../../samples/server/secrets.ts?raw'
import client from '../../samples/server/client.ts?raw'

const Intro = <template>
  <h1>The web process</h1>
  <p class="lead">
    <code>@biscuit-ts/server</code>
    is one Fetch handler. It serves the action and query API, the OAuth flow and the webhooks.
  </p>
</template>

const CreateHandler = <template>
  <h2><code>createHandler</code></h2>
  <Sample @file="server/handler.ts" @source={{handler}} />
  <p>
    <code>publicUrl</code>
    and
    <code>authenticate</code>
    are required. The handler makes the OAuth and webhook URLs from
    <code>publicUrl</code>. It never reads them from the
    <code>Host</code>
    header. The handler writes no log.
  </p>
</template>

const Routes = <template>
  <h2>Routes</h2>
  <p>Each path is relative to the base path, <code>/biscuit</code> by default.</p>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Method and path</th><th scope="col">Caller</th><th scope="col">Use</th></tr>
      </thead>
      <tbody>
        <tr><td><code>GET /health</code>, <code>GET /openapi.json</code></td><td>none</td><td>The status, and the OpenAPI document.</td></tr>
        <tr><td><code>GET /connectors</code></td><td>yes</td><td>Each connector, with its webhook URL and callback URL.</td></tr>
        <tr><td><code>GET /actions</code>, <code>GET /actions/:name</code></td><td>yes</td><td>The actions: 50 for each page.</td></tr>
        <tr><td><code>POST /actions/:name/run</code></td><td>yes</td><td>200 with the output, or 202 with an approval.</td></tr>
        <tr><td><code>POST /query</code></td><td>yes</td><td>A page of records of the mirror.</td></tr>
        <tr><td><code>GET /records/:connector/:type/:id</code>, <code>…/links</code></td><td>yes</td><td>One record, and its links.</td></tr>
        <tr><td><code>GET /approvals</code>, <code>GET /approvals/:id</code></td><td>yes</td><td>The approvals that the caller can see.</td></tr>
        <tr><td><code>POST /approvals/:id/approve</code>, <code>…/reject</code></td><td>approver</td><td>The decision of a person.</td></tr>
        <tr><td><code>GET /connections</code>, <code>GET /connections/:id</code></td><td>yes</td><td>The connections, and the sync state of one.</td></tr>
        <tr><td><code>POST /connections/:connector/start</code></td><td>manager</td><td>The URL of the service, and the state cookie.</td></tr>
        <tr><td><code>GET /connections/:connector/callback</code></td><td>the state</td><td>The OAuth return.</td></tr>
        <tr><td><code>POST /connections/:connector/token</code></td><td>manager</td><td>A connection from a pasted token.</td></tr>
        <tr><td><code>DELETE /connections/:id</code></td><td>manager</td><td>Removes a connection.</td></tr>
        <tr><td><code>POST /webhooks/:connector</code></td><td>signature</td><td>A webhook of a service.</td></tr>
      </tbody>
    </table>
  </div>
  <p>An answer that is not 2xx is an RFC 9457 problem document with a <code>code</code>.</p>
</template>

const WhoCanDoWhat = <template>
  <h2>Who can do what</h2>
  <p>Your app owns the policy. The handler adds three checks. Each one fails closed.</p>
  <ul>
    <li>
      <strong>Callers.</strong>
      <code>null</code>
      from
      <code>authenticate</code>
      gives a 401. A record of another tenant is a 404.
    </li>
    <li>
      <strong>Approvals.</strong>
      Approve and reject need
      <code>canApprove</code>. With no hook, both answer 403.
    </li>
    <li>
      <strong>Connections.</strong>
      With no
      <code>canManageConnections</code>, a user can start and remove their own
      <code>user</code>
      connection. Nobody can add or remove an
      <code>install</code>.
    </li>
  </ul>
</template>

const Adapters = <template>
  <h2>Adapters</h2>
  <p>
    The handler takes a Fetch
    <code>Request</code>
    and gives a
    <code>Response</code>. Hono and a serverless function need no adapter. Express, Fastify and
    <code>node:http</code>
    have one each.
  </p>
  <Sample @file="server/adapters.ts" @source={{adapters}} />
</template>

const TheOAuthStateCookie = <template>
  <h2>The OAuth state cookie</h2>
  <ol>
    <li>The browser calls <code>POST /connections/github/start</code>. The answer has the URL of the service.</li>
    <li>The answer also sets a cookie that holds the <code>state</code>.</li>
    <li>The service sends the browser back to the callback route.</li>
    <li>The callback compares the <code>state</code> of the query with the cookie. Then it exchanges the code.</li>
  </ol>
  <p>
    The cookie is
    <code>biscuit-oauth-&lt;connector&gt;</code>. It is
    <code>HttpOnly</code>
    and
    <code>SameSite=Lax</code>, and it lasts 10 minutes. On HTTPS it also has
    <code>Secure</code>
    and the
    <code>__Host-</code>
    prefix. Its value has an HMAC-SHA256 signature from
    <code>sessionSecret</code>. A callback with no cookie, or with a changed cookie, is refused.
    No code is exchanged then.
  </p>
  <p>
    To keep the state in your own session, pass the
    <code>session</code>
    hooks (<code>save</code>,
    <code>load</code>,
    <code>clear</code>). With no
    <code>sessionSecret</code>
    and no
    <code>session</code>, the two OAuth routes answer 500.
  </p>
</template>

const CSRFAndCORS = <template>
  <h2>CSRF and CORS</h2>
  <ul>
    <li>
      The handler refuses a
      <code>POST</code>
      or a
      <code>DELETE</code>
      with an
      <code>Origin</code>
      that is not allowed. The answer is a 403 with the code
      <code>CSRF</code>.
    </li>
    <li>The allowed origins are the origin of <code>publicUrl</code> and each entry of <code>cors.origins</code>.</li>
    <li>A request with no <code>Origin</code> is accepted: a backend client sends none.</li>
    <li>The webhook route has no origin check. The signature protects it.</li>
    <li>A listed origin gets its own value in the CORS header, never <code>*</code>.</li>
  </ul>
  <p>Keep your session cookie <code>SameSite=Lax</code> or <code>Strict</code>. The origin check is the second defence.</p>
</template>

const SecretsTheEnvironmentOrTill = <template>
  <h2>Secrets: the environment, or Till</h2>
  <p>
    A connector reads its client id, its client secret and its signing secret from a secret
    source. The package has two.
  </p>
  <Sample @file="server/secrets.ts" @source={{secrets}} />
  <p>
    <a href="https://ember-workbench.dev/till/">Till</a>
    keeps each secret as a reference to your secret store.
    <code>@till-ts/node</code>
    is an optional peer. The server README has a
    <code>till.yml</code>
    for GitHub and Slack.
  </p>
</template>

const TheTypedClient = <template>
  <h2>The typed client</h2>
  <p>
    <code>@biscuit-ts/server/client</code>
    has one method for each route. It runs in a browser and in Node.
  </p>
  <Sample @file="server/client.ts" @source={{client}} />
  <p class="next">Next: <a href="#/worker">The worker</a>.</p>
</template>

<template>
  <Intro />

  <CreateHandler />

  <Routes />

  <WhoCanDoWhat />

  <Adapters />

  <TheOAuthStateCookie />

  <CSRFAndCORS />

  <SecretsTheEnvironmentOrTill />

  <TheTypedClient />
</template>
