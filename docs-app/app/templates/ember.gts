import { Example } from 'docs-app/components/example'
import FakeApi from 'docs-app/components/fake-api'
import ResourcesDemo from 'docs-app/components/demos/resources-demo'
import ConnectDemo from 'docs-app/components/demos/connect-demo'
import SyncStatusDemo from 'docs-app/components/demos/sync-status-demo'
import ApprovalsDemo from 'docs-app/components/demos/approvals-demo'
import RecordsDemo from 'docs-app/components/demos/records-demo'
import fakeApiSource from 'docs-app/components/fake-api.gts?raw'
import resourcesSource from 'docs-app/components/demos/resources-demo.gts?raw'
import connectSource from 'docs-app/components/demos/connect-demo.gts?raw'
import syncSource from 'docs-app/components/demos/sync-status-demo.gts?raw'
import approvalsSource from 'docs-app/components/demos/approvals-demo.gts?raw'
import recordsSource from 'docs-app/components/demos/records-demo.gts?raw'

const Intro = <template>
  <h1>Ember</h1>
  <p class="lead">
    <code>@biscuit-ts/ember</code>
    is a v2 addon: a service, resources and components. It talks to the web process through the
    typed client. No token reaches the browser.
  </p>
  <div class="notice" data-ember-notice>
    <p>
      <strong>Each example on this page is live.</strong>
      The components are the real addon. Their API is a real Biscuit runtime that runs in this
      page, with the real web handler. The two services behind it are fake, with hand-made data.
      No request leaves the page.
    </p>
  </div>
</template>

// The examples share one in-page API: `FakeApi` in the page below.
const TheService = <template><h2>The <code>biscuit</code> service</h2>
  <p>
    Configure the service one time, for example in the application route. A real app gives
    only a base URL:
    <code>this.biscuit.configure(&lbrace; baseUrl: '/biscuit', credentials: 'include' &rbrace;)</code>.
  </p>
  <p>
    This page gives the service a
    <code>fetch</code>
    that calls the in-page handler. The component below does that for each example.
  </p>
  <Example @title="configure, with an in-page API" @source={{fakeApiSource}}>
    <p data-service-ready>The service is configured. The examples below use it.</p>
  </Example>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Member</th><th scope="col">Use</th></tr>
      </thead>
      <tbody>
        <tr><td><code>configure(options)</code></td><td>Sets the client. Each resource then loads again.</td></tr>
        <tr><td><code>client</code></td><td>The typed client. It throws before <code>configure</code>.</td></tr>
        <tr><td><code>run(name, input?, options?)</code></td><td>Runs an action. The result is <code>done</code> or <code>pending</code>.</td></tr>
        <tr><td><code>approve(id)</code>, <code>reject(id, reason?)</code></td><td>Decides a pending write.</td></tr>
        <tr><td><code>connectorList</code>, <code>connectionList</code></td><td>The shared, tracked lists.</td></tr>
      </tbody>
    </table>
  </div>
</template>

const Resources = <template><h2>Resources</h2>
  <p>
    A resource is a plain tracked object. It takes an owner and a function. The addon has
    <code>query</code>,
    <code>record</code>,
    <code>links</code>,
    <code>connections</code>,
    <code>connectors</code>,
    <code>approvals</code>
    and
    <code>actions</code>.
  </p>
  <Example @title="query and links" @source={{resourcesSource}} @language="handlebars">
    <ResourcesDemo />
  </Example>
  <ul>
    <li>Nothing loads before the first read.</li>
    <li>A new request aborts the old one. An old answer never replaces a new one.</li>
    <li>The resource stops when its owner is destroyed.</li>
    <li><code>await settled()</code> waits for each request in a test.</li>
  </ul>
</template>

const Connect = <template><h2><code>&lt;BiscuitConnect&gt;</code></h2>
  <p>The connect flow. It lists each connector with its ways to connect and its connections.</p>
  <Example @title="BiscuitConnect" @source={{connectSource}} @language="handlebars">
    <ConnectDemo />
  </Example>
  <ul>
    <li>
      <strong>The token form is real here.</strong>
      Paste any text as a GitHub token. The real token flow runs against the fake GitHub.
    </li>
    <li>
      <strong>The OAuth start is not real here.</strong>
      The real route signs a state with Node
      <code>crypto</code>. So this page answers a fixed address for
      <code>POST /connections/:connector/start</code>, and
      <code>@navigate</code>
      shows it. In your app, the browser goes to the service.
    </li>
    <li>The input of a token has the type <code>password</code>. The token is not kept.</li>
    <li>Remove asks first.</li>
  </ul>
</template>

const SyncStatus = <template><h2><code>&lt;BiscuitSyncStatus&gt;</code></h2>
  <p>The sync status panel of one connection. It reads <code>GET /connections/:id</code>.</p>
  <Example @title="BiscuitSyncStatus" @source={{syncSource}} @language="handlebars">
    <SyncStatusDemo />
  </Example>
  <ul>
    <li>
      No worker runs in this page. The three rows are hand-made sync states, in the shape that
      the worker writes.
    </li>
    <li>The steps come from the lifecycle machine of the worker. So the labels cannot drift.</li>
    <li>The panel shows a percent only with <code>@total</code>. A service gives no total.</li>
    <li>The default reads again each 5 seconds. Polling stops while the tab is hidden.</li>
  </ul>
</template>

const Approvals = <template><h2><code>&lt;BiscuitApprovalCard&gt;</code> and <code>&lt;BiscuitApprovals&gt;</code></h2>
  <p>
    One write that waits for a person. The card shows the action, the risk, the connection, who
    asked, and the full input as plain text.
  </p>
  <Example @title="BiscuitApprovals" @source={{approvalsSource}} @language="handlebars">
    <ApprovalsDemo />
  </Example>
  <ul>
    <li>Press the button. The policy of this page answers "ask" for a public action.</li>
    <li><strong>Approve and run</strong> runs the real action, against the fake Slack.</li>
    <li>The two buttons are disabled while a request is in flight.</li>
    <li>The risk never depends on colour alone.</li>
  </ul>
</template>

const DisplayComponents = <template><h2>The display components</h2>
  <p>
    Plain views of the six shared types.
    <code>&lt;BiscuitRecord @record&gt;</code>
    picks the view from the shared type of a record. The search example above uses it.
  </p>
  <Example @title="The views of the shared types" @source={{recordsSource}} @language="handlebars">
    <RecordsDemo />
  </Example>
</template>

const Styles = <template>
  <h2>Styles</h2>
  <p>
    The stylesheet is optional:
    <code>import '@biscuit-ts/ember/styles/biscuit.css'</code>. Each class name starts with
    <code>biscuit-</code>. Each colour and size is a custom property on
    <code>.biscuit</code>. This guide sets
    <code>--biscuit-accent</code>
    to its purple.
  </p>
</template>

const LimitsOfThisVersion = <template>
  <h2>Limits of this version</h2>
  <ul>
    <li>The addon ships no Dovetail adapter for live updates. It has the interface, with tests against a fake adapter.</li>
    <li>The texts of the components are English. There is no translation hook.</li>
    <li>The connect flow sends no <code>extra</code> values with a pasted token.</li>
    <li>The panel counts only the sync resources that started.</li>
  </ul>
  <p class="next">Next: <a href="#/warp-drive">WarpDrive and live updates</a>.</p>
</template>

<template>
  <Intro />

  <FakeApi>
    <TheService />

    <Resources />

    <Connect />

    <SyncStatus />

    <Approvals />

    <DisplayComponents />
  </FakeApi>

  <Styles />

  <LimitsOfThisVersion />
</template>
