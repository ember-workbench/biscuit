import { Sample } from 'docs-app/components/example'
import ConnectorFacts from 'docs-app/components/connector-facts'
import source from '../../samples/connectors/slack.ts?raw'

const Intro = <template>
  <h1>Slack</h1>
  <p class="lead">
    <code>@biscuit-ts/slack</code>: one action for each method of the Slack Web API, and a mirror
    of channels, messages, threads and users.
  </p>
  <div class="notice">
    <p>
      <strong>No request went to Slack.</strong>
      The event shapes of the tests are vendor samples. The API answers are hand-made from the
      response types of the SDK.
    </p>
  </div>
</template>

const WhatTheHostAppMustRegister = <template>
  <h2>What the host app must register</h2>
  <p>
    Make a Slack app at
    <code>api.slack.com/apps</code>. Give Biscuit three secrets from Basic Information:
    <code>clientId</code>,
    <code>clientSecret</code>
    and
    <code>signingSecret</code>.
  </p>
  <ul>
    <li><strong>Redirect URL.</strong> The <code>callbackUrl</code> of <code>GET /biscuit/connectors</code>, in OAuth &amp; Permissions.</li>
    <li>
      <strong>Scopes.</strong>
      Add each scope that the connector asks for to the Slack app first. The bot default reads
      channels, history and users, and writes messages, reactions and pins.
    </li>
    <li>
      <strong>Events.</strong>
      Turn on Event Subscriptions. Set the Request URL to the
      <code>webhookUrl</code>. The connector answers the challenge of Slack.
    </li>
    <li>
      <strong>Membership.</strong>
      A bot reads the history of a channel only when it is a member. Invite the bot to each
      channel that the mirror must hold.
    </li>
  </ul>
  <p>Socket Mode is out of scope. The connector takes events over HTTP only.</p>

  <ConnectorFacts @id="slack" @second="slackAdmin" />
  <p>
    The package has two connectors with the id
    <code>slack</code>. Give the runtime one of them.
    <code>slackAdmin</code>
    adds the admin API. Each admin action needs an Enterprise Grid organization and the user token
    of an org admin. So the default leaves them out.
  </p>
  <p>
    The Web API has 324 methods. 11 have no action: 8 exchange a token, 2 open a websocket and 1
    uploads a binary. A person reviewed 39 actions.
  </p>
  <p>
    <strong>A message is <code>public</code>.</strong>
    So is a reaction, a pin and a channel change. An ephemeral message is
    <code>public</code>
    too: the person who sees it is not the caller.
  </p>
  <Sample @file="connectors/slack.ts" @source={{source}} />
</template>

const SyncAndWebhooks = <template>
  <h2>Sync and webhooks</h2>
  <ul>
    <li>The first pass reads the last 90 days of history (<code>backfillDays</code>), and no more.</li>
    <li>One pull makes one Slack call. The cursor holds the channel, the page and the thread.</li>
    <li>On a 429, the client waits for <code>Retry-After</code>. When the limit stays, the cursor does not move.</li>
    <li>
      <strong>What the poll does not see.</strong>
      Slack has no "changed since" filter for history. A poll does not find an edit, a delete, a
      reaction or a new reply on an old message. The Events API gives those. Run the mirror with
      events on.
    </li>
    <li>
      The signature is
      <code>X-Slack-Signature</code>, over the timestamp and the raw body. The timestamp must be
      within five minutes of now.
    </li>
    <li>The delivery id is <code>event_id</code>. A resend of Slack is applied one time.</li>
  </ul>
  <p>
    The scope of a message is its channel id. So your
    <code>filterQuery</code>
    can hide a private channel: return only the channel ids that the caller can see.
  </p>
</template>

const Limits = <template>
  <h2>Limits</h2>
  <ul>
    <li>The package has no smaller entry. It is one module of 2.25 MB, not minified.</li>
    <li>Interactivity payloads and slash commands are not read.</li>
    <li>A record has no URL when the connection has no workspace URL.</li>
    <li>The email of a person is there only with the scope <code>users:read.email</code>.</li>
    <li>An action that needs another scope fails with <code>UPSTREAM</code>. The error names the scope.</li>
    <li><code>users.setPhoto</code> has no action. Three more actions drop a binary key.</li>
  </ul>
</template>

const NotVerifiedAgainstTheLiveService = <template>
  <h2>Not verified against the live service</h2>
  <ul>
    <li>The OAuth v2 URLs, the <code>user_scope</code> parameter and the shape of the token answer for a person.</li>
    <li>That Slack accepts scopes with spaces between them.</li>
    <li>The signature scheme and the five-minute window.</li>
    <li>The list of error codes that mean a lost grant.</li>
    <li>The form encoding of nested values.</li>
    <li>The permalink format, and that <code>auth.test</code> returns the workspace URL.</li>
    <li>The upload flow of <code>slack.files.uploadV2</code>.</li>
    <li>That each method accepts POST with a form body.</li>
    <li>The default scope lists, and which methods need a user token.</li>
    <li>The risk of the methods that are new in the SDK. Their names gave the risk.</li>
  </ul>
  <p class="next">Next: <a href="#/linear">Linear</a>.</p>
</template>

<template>
  <Intro />

  <WhatTheHostAppMustRegister />

  <SyncAndWebhooks />

  <Limits />

  <NotVerifiedAgainstTheLiveService />
</template>
