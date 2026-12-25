import { Sample } from 'docs-app/components/example'
import policy from '../../samples/concepts/policy.ts?raw'

const Intro = <template>
  <h1>Security</h1>
  <p class="lead">
    What Biscuit protects, what your app must protect, and what stays a risk.
  </p>
  <div class="notice">
    <p>
      Biscuit is a 0.x preview. Nobody outside the project reviewed its security. No connector
      ran against its live service.
    </p>
  </div>
</template>

const Tokens = <template>
  <h2>Tokens</h2>
  <ul>
    <li>The store seals each token with AES-256-GCM. The database holds no plaintext token.</li>
    <li>The key stays in your secret store. A person with the key and the database can read each token.</li>
    <li>Tokens are refreshed in the server only. No token reaches the browser.</li>
    <li>A token goes only to the origin of the base URL of its connector.</li>
    <li>A token is not in a <code>Connection</code>, an error, an approval, a tool result or a log line.</li>
    <li>The conformance suite checks the last two points for each connector, with a fake token.</li>
  </ul>
</template>

const Webhooks = <template>
  <h2>Webhooks</h2>
  <ul>
    <li>Nothing is applied before the connector accepts the signature of the request.</li>
    <li>The signature covers the exact bytes of the body. The handler does not parse the body first.</li>
    <li>Each compare takes constant time.</li>
    <li>The store drops a second delivery with the same delivery id.</li>
    <li>
      Slack and Linear sign a time, so an old request is refused. GitHub, Notion and Benchdog sign
      no time. There, only the delivery id stops a replay.
    </li>
  </ul>
</template>

const FailClosedDefaults = <template>
  <h2>Fail-closed defaults</h2>
  <ul>
    <li>With no <code>approveWrite</code>, each action that is not a read is refused.</li>
    <li>With no <code>filterQuery</code>, each query is refused in production mode.</li>
    <li>With no <code>authenticate</code> answer, the web process gives a 401.</li>
    <li>With no <code>canApprove</code>, approve and reject give a 403.</li>
    <li>With no <code>canManageConnections</code>, nobody can add an install.</li>
    <li>A scope list with no entry for a connector hides that connector.</li>
    <li>A hook that throws, or that gives an answer that is not valid, is a refusal.</li>
  </ul>
</template>

const UntrustedContent = <template>
  <h2>Untrusted content</h2>
  <p>
    An issue body, a Slack message or a Notion page can hold text that reads as an instruction to
    a model. This is prompt injection. Biscuit does three things:
  </p>
  <ul>
    <li>Each tool result marks content of a service as untrusted, with a fixed notice.</li>
    <li>The Ember components show such text as plain text. No template makes markup from it.</li>
    <li>A link opens only an <code>http:</code> or <code>https:</code> address.</li>
  </ul>
  <p>
    The notice does not make a model safe. A model can still follow the text. So the real
    control is the policy: decide which writes an agent can run with no person.
  </p>
</template>

const ApprovalsByAPersonOnly = <template>
  <h2>Approvals: by a person only</h2>
  <ul>
    <li>No tool and no MCP method approves an approval.</li>
    <li>Approve runs the stored action with the stored input. The agent cannot change it later.</li>
    <li>Approve runs the action one time, also with two processes.</li>
    <li>Biscuit does not check who can approve. Your <code>canApprove</code> hook does.</li>
    <li>Never give the approve route, or <code>biscuit.approvals.approve</code>, to an agent.</li>
    <li>
      The approval card shows the full input as plain text. A person approves what they can
      read.
    </li>
  </ul>
</template>

const MirrorPrivacyAndFilterQuery = <template>
  <h2>Mirror privacy and <code>filterQuery</code></h2>
  <p>
    <strong>The mirror holds data of many people.</strong>
    A bot install reads each channel that the bot is in, and each repository of the install. One
    user of your app must not see all of it.
  </p>
  <p>
    <code>filterQuery</code>
    is the control. It runs before each query, each record read and each link read. Write it so
    it follows the permissions of the service:
  </p>
  <Sample @file="concepts/policy.ts" @source={{policy}} />
  <ul>
    <li>The scope of a GitHub record is its repository. The scope of a Slack record is its channel.</li>
    <li>Your app must know which repositories and channels a user can see. Biscuit does not know.</li>
    <li>Biscuit ships no <code>filterQuery</code> that copies the permissions of a service.</li>
    <li>Some records have no scope, for example a GitHub user. A scope list then hides them.</li>
    <li>For Notion and Lumberyard, the scope is a label. The service has no per-person list to copy.</li>
    <li>The live rooms of <code>@biscuit-ts/dovetail</code> ask the same hook before a join.</li>
    <li>With semantic search, the text of each record goes to your embedding function.</li>
  </ul>
</template>

const TenantIsolation = <template>
  <h2>Tenant isolation</h2>
  <ul>
    <li>Each call needs a tenant. The tenant comes from your <code>authenticate</code>, never from a request body.</li>
    <li>Each statement of the store has a tenant condition.</li>
    <li>A record, a connection or an approval of another tenant is a 404.</li>
    <li>The sealed tokens are bound to their tenant and connection.</li>
    <li>The row level security option adds a second barrier in Postgres: see <a href="#/store">The store</a>.</li>
    <li>A webhook names an account, not a tenant. So one event goes to each connection of that account.</li>
  </ul>
</template>

const WhatYourAppMustDo = <template>
  <h2>What your app must do</h2>
  <ol>
    <li>Write <code>approveWrite</code> and <code>filterQuery</code>. Test them.</li>
    <li>Check your session in <code>authenticate</code>. Set the tenant there.</li>
    <li>Decide who can approve, and who can add an install.</li>
    <li>Keep the encryption key, the state secret and the session secret in a secret store.</li>
    <li>Serve the web process over HTTPS.</li>
    <li>Check the <code>Origin</code> header when a browser can reach an MCP endpoint that you mount yourself.</li>
  </ol>
  <p class="next">Next: <a href="#/hosting">Hosting recipes</a>.</p>
</template>

<template>
  <Intro />

  <Tokens />

  <Webhooks />

  <FailClosedDefaults />

  <UntrustedContent />

  <ApprovalsByAPersonOnly />

  <MirrorPrivacyAndFilterQuery />

  <TenantIsolation />

  <WhatYourAppMustDo />
</template>
