import { Sample } from 'docs-app/components/example'
import policy from '../../samples/concepts/policy.ts?raw'
import approvals from '../../samples/concepts/approvals.ts?raw'
import links from '../../samples/concepts/links.ts?raw'
import untrusted from '../../samples/concepts/untrusted.ts?raw'

const Intro = <template>
  <h1>Concepts</h1>
  <p class="lead">The words that each other page of this guide uses.</p>
</template>

const ConnectorsAndActions = <template>
  <h2>Connectors and actions</h2>
  <p>
    A connector is the code for one service. It has the auth flows, the actions, the mirrored
    types, the sync resources and the webhook checks of that service.
  </p>
  <p>
    An action is one operation of a service. Its name is
    <code>&lt;connector&gt;.&lt;group&gt;.&lt;verb&gt;</code>, for example
    <code>slack.chat.postMessage</code>. It has a JSON Schema for its input. Biscuit checks the
    input before the action runs.
  </p>
  <p>
    Most actions come from the API schema of the service. The codegen writes one action for each
    operation. A person then reviews the important ones. So a connector can have more than 1,000
    actions.
  </p>
</template>

const RiskLabels = <template>
  <h2>Risk labels</h2>
  <p>Each action has one of four risk labels. Your policy reads the label.</p>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Risk</th><th scope="col">Meaning</th><th scope="col">Example</th></tr>
      </thead>
      <tbody>
        <tr><td><code>read</code></td><td>It changes nothing.</td><td><code>github.issues.get</code></td></tr>
        <tr><td><code>write</code></td><td>It changes data. It is not a post or a message.</td><td><code>github.issues.create</code></td></tr>
        <tr><td><code>public</code></td><td>Other people see the change.</td><td><code>slack.chat.postMessage</code></td></tr>
        <tr><td><code>destructive</code></td><td>It deletes or archives.</td><td><code>slack.chat.delete</code></td></tr>
      </tbody>
    </table>
  </div>
  <p>
    A <code>read</code> action runs with no write hook. For each other label,
    <code>approveWrite</code>
    decides.
  </p>
</template>

const ConnectionsAndTheTwoIdentities = <template>
  <h2>Connections and the two identities</h2>
  <p>
    A connection is one grant of one account of a service, in one tenant of your app. Its tokens
    are sealed in the store. A
    <code>Connection</code>
    object holds no token.
  </p>
  <p>A connection has one of two kinds:</p>
  <ul>
    <li>
      <code>user</code>: the grant of one person. An action runs as that person.
    </li>
    <li>
      <code>install</code>: a bot or an app install for the whole tenant. An action runs as the
      bot.
    </li>
  </ul>
  <p>
    A call names a caller:
    <code>tenant</code>,
    <code>userId</code>
    and
    <code>agent</code>. Your app sets the caller. No tool input can change it. Biscuit picks the
    connection in this order: the connection that the call names, then
    <code>pickConnection</code>, then the
    <code>user</code>
    connection of the caller, then the one
    <code>install</code>
    of the tenant.
  </p>
</template>

const TheMirrorSharedTypesAndLinks = <template>
  <h2>The mirror, shared types and links</h2>
  <p>
    The mirror holds a copy of the records of each connection. The worker fills it. Webhooks keep
    it current. A record has its native data, a title, a text for search, a URL and a
    <code>scope</code>. The scope is the container that decides who can see the record: a
    repository, a channel, a team.
  </p>
  <p>
    A connector can map a native type onto one of six shared types:
    <code>person</code>,
    <code>message</code>,
    <code>thread</code>,
    <code>work-item</code>,
    <code>repo</code>
    and
    <code>event</code>. A query with
    <code>shared: true</code>
    then reads issues of GitHub and Linear as one list of work items.
  </p>
  <p>
    The link pass runs when a record changes. It finds the URLs and keys of other records in the
    text. It also joins two people with the same key, for example the same email.
  </p>
  <Sample @file="concepts/links.ts" @source={{links}} />
</template>

const PolicyHooksAndFailClosedDefaults = <template>
  <h2>Policy hooks and fail-closed defaults</h2>
  <p>The policy is an object of your app with three functions.</p>
  <Sample @file="concepts/policy.ts" @source={{policy}} />
  <div class="table-wrap" tabindex="0">
    <table>
      <caption>What Biscuit does with no hook</caption>
      <thead>
        <tr><th scope="col">Case</th><th scope="col">Result</th></tr>
      </thead>
      <tbody>
        <tr><td>No policy, and an action that is not a read</td><td>The error <code>NO_POLICY</code>, in each mode.</td></tr>
        <tr><td>No policy, and a query in production mode</td><td>The error <code>NO_POLICY</code>.</td></tr>
        <tr><td><code>approveWrite</code> returns an answer that is not valid</td><td>The error <code>REFUSED</code>.</td></tr>
        <tr><td><code>scopes</code> with no entry for a connector</td><td>The connector is hidden.</td></tr>
        <tr><td>A caller with no tenant</td><td>The error <code>REFUSED</code>.</td></tr>
      </tbody>
    </table>
  </div>
  <p>
    <code>mode: 'development'</code>
    lets a query run with no policy. It never lets a write run with no policy.
  </p>
</template>

const Approvals = <template>
  <h2>Approvals</h2>
  <p>
    When
    <code>approveWrite</code>
    answers
    <code>ask</code>, nothing runs. Biscuit stores an approval with the action, the input and the
    connection. A person then approves or rejects it in your app.
  </p>
  <Sample @file="concepts/approvals.ts" @source={{approvals}} />
  <ul>
    <li>Approve runs the stored action one time, with the stored input.</li>
    <li>A pending approval expires after one day by default.</li>
    <li>Biscuit does not check who can approve. Your app does. Never give approve to an agent.</li>
  </ul>
</template>

const UntrustedContent = <template>
  <h2>Untrusted content</h2>
  <p>
    Text of a service is data. An issue body or a Slack message can hold a sentence that reads as
    an instruction. So each tool result wraps such text with a notice for the model.
  </p>
  <Sample @file="concepts/untrusted.ts" @source={{untrusted}} />
  <p>
    The notice lowers the risk. It does not remove it. Keep a person in the path of each write
    that matters: see
    <a href="#/security">Security</a>.
  </p>
  <p class="next">Next: <a href="#/agents">Agents: tools and MCP</a>.</p>
</template>

<template>
  <Intro />

  <ConnectorsAndActions />

  <RiskLabels />

  <ConnectionsAndTheTwoIdentities />

  <TheMirrorSharedTypesAndLinks />

  <PolicyHooksAndFailClosedDefaults />

  <Approvals />

  <UntrustedContent />
</template>
