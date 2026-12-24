import { Sample } from 'docs-app/components/example'
import acme from '../../samples/connector/acme.ts?raw'
import codegen from '../../samples/connector/biscuit.codegen.ts?raw'
import conformance from '../../samples/tests/acme-conformance.test.ts?raw'

const Intro = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h1>Write a connector</h1>
  <p class="lead">
    A connector is plain data and a few functions. The SDK is
    <code>@biscuit-ts/core</code>. The codegen writes the actions from a schema. The test kit
    proves the result.
  </p>
</template>

const TheSDK = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>The SDK</h2>
  <p>
    The sample below is a whole connector for a made-up service. It has one way to connect, two
    actions, one mirrored type, one sync resource, a webhook and a reference.
  </p>
  <Sample @file="connector/acme.ts" @source={{acme}} />
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Part</th><th scope="col">What you write</th></tr>
      </thead>
      <tbody>
        <tr>
          <td><code>defineConnector</code></td>
          <td>The id, the base URL and each part below. It checks the connector and throws on a fault.</td>
        </tr>
        <tr>
          <td><code>auth</code></td>
          <td>One spec for each way to connect: OAuth 2, a pasted token, or a flow of your own. Each has a kind, and <code>identify</code> names the account.</td>
        </tr>
        <tr>
          <td><code>defineAction</code></td>
          <td>A hand-written action: a name, a risk, a JSON Schema input and <code>run</code>.</td>
        </tr>
        <tr>
          <td><code>restAction</code>, <code>graphqlAction</code></td>
          <td>A data action: the shape that the codegen writes. It has no code of its own.</td>
        </tr>
        <tr>
          <td><code>types</code></td>
          <td>Each mirrored type, and its shared type when it has one.</td>
        </tr>
        <tr>
          <td><code>sync</code></td>
          <td>Each resource has <code>pull(context, cursor)</code>. It returns one page, a cursor and <code>done</code>.</td>
        </tr>
        <tr>
          <td><code>webhooks</code></td>
          <td><code>verify</code>, <code>deliveryId</code>, <code>account</code> and <code>changes</code>.</td>
        </tr>
        <tr>
          <td><code>references</code></td>
          <td>Patterns that find a record of your service in any text. The link pass uses them.</td>
        </tr>
      </tbody>
    </table>
  </div>
  <h3>Rules that the runtime keeps for you</h3>
  <ul>
    <li>The HTTP client sends the credentials only to the origin of <code>baseUrl</code>.</li>
    <li>It refreshes a token one time on a 401. It waits and tries again on a 429.</li>
    <li>It checks the input of each action against its schema.</li>
    <li>It applies no webhook before <code>verify</code> accepts the request.</li>
  </ul>
  <h3>Rules that you keep</h3>
  <ul>
    <li>Set the risk of each action with care. Label a comment, a message or a post as <code>public</code>. Label a new issue as <code>write</code>.</li>
    <li>Make one request in one <code>pull</code>. Put the place in the cursor, so a pass can stop and go on.</li>
    <li>Give each record a <code>scope</code>: the container that decides who can see it.</li>
    <li>Put no token in an output, an error or a log line.</li>
  </ul>
</template>

const Codegen = <template>
  <h2>Codegen</h2>
  <p>
    <code>@biscuit-ts/codegen</code>
    reads OpenAPI 3, Swagger 2 or GraphQL SDL. It writes one data action for each operation. So
    parity with the schema is mechanical.
  </p>
  <Sample @file="connector/biscuit.codegen.ts" @source={{codegen}} />
  <pre tabindex="0"><code class="language-bash">biscuit-codegen            # writes the files
biscuit-codegen --check    # writes nothing, and fails when the files on disk are stale</code></pre>
  <ul>
    <li>Run <code>--check</code> in CI. It fails when someone edits a generated file, or forgets to run the codegen.</li>
    <li>The default risk comes from the method and the name. A GET is <code>read</code>. A DELETE is <code>destructive</code>.</li>
    <li>The default never gives <code>public</code>. Set it with the <code>risk</code> function.</li>
    <li><code>types: true</code> also writes the input and the output type of each action.</li>
    <li>Then review the important actions by hand: the title, the description for a model, the risk.</li>
  </ul>
  <p>
    The config file above compiles in the guide tests. The guide does not run the CLI on it: the
    schema file of the made-up service does not exist.
  </p>
</template>

const TheTestKit = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>The test kit</h2>
  <p>
    <code>@biscuit-ts/test-support</code>
    has a fake service, fixtures with a label, signature helpers and the conformance suite.
  </p>
  <Sample @file="tests/acme-conformance.test.ts" @source={{conformance}} @note="runs in the guide tests" />
  <p>
    The guide tests run this file. 19 checks pass for the sample connector. One is skipped,
    because the connector has no OAuth spec.
  </p>
  <div class="notice">
    <p>
      <strong>Label each fixture.</strong>
      A fixture is
      <code>recorded</code>,
      <code>vendor-sdk</code>,
      <code>schema-example</code>
      or
      <code>hand-made</code>. A hand-made payload proves nothing about a service. Never call it
      recorded.
    </p>
  </div>
</template>

const The20ConformanceChecks = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>The 20 conformance checks</h2>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Check</th><th scope="col">What it proves</th></tr>
      </thead>
      <tbody>
        <tr><td><code>define</code></td><td><code>defineConnector</code> accepts the connector.</td></tr>
        <tr><td><code>actions.names</code></td><td>Each action name is well-formed, unique and starts with the connector id.</td></tr>
        <tr><td><code>actions.meta</code></td><td>Each action has a title, a useful description and a valid risk.</td></tr>
        <tr><td><code>actions.input</code></td><td>Each input compiles as JSON Schema.</td></tr>
        <tr><td><code>actions.risk</code></td><td>No action that changes or deletes is labelled <code>read</code>.</td></tr>
        <tr><td><code>parity</code></td><td>Each schema operation has an action, or a reason to skip it.</td></tr>
        <tr><td><code>auth.specs</code></td><td>Each auth spec lists its secrets.</td></tr>
        <tr><td><code>auth.oauth</code></td><td>An OAuth round trip works. The connection holds no token.</td></tr>
        <tr><td><code>auth.token</code></td><td>A token connection works, and <code>identify</code> returns an account.</td></tr>
        <tr><td><code>http.origin</code></td><td>Credentials go only to the origin of the connector, and never in a URL.</td></tr>
        <tr><td><code>http.refresh</code></td><td>One 401 leads to one refresh attempt, with no loop.</td></tr>
        <tr><td><code>http.leak</code></td><td>No error and no output holds the fake token.</td></tr>
        <tr><td><code>webhooks.signature</code></td><td>A good signature is accepted. A changed body, a wrong secret, a missing header and a stale time are refused.</td></tr>
        <tr><td><code>webhooks.delivery</code></td><td>The delivery id is stable when the service sends the event again.</td></tr>
        <tr><td><code>webhooks.changes</code></td><td>Each fixture event gives valid changes.</td></tr>
        <tr><td><code>sync.pull</code></td><td>Each resource pulls its pages to the end, and gives valid records.</td></tr>
        <tr><td><code>sync.resume</code></td><td>Each resource can start again from a middle cursor.</td></tr>
        <tr><td><code>sync.fetch</code></td><td><code>fetch</code> reads one record again.</td></tr>
        <tr><td><code>references.pattern</code></td><td>Each pattern has the <code>g</code> flag and is not slow on a long text.</td></tr>
        <tr><td><code>references.samples</code></td><td>The sample texts resolve to the expected records.</td></tr>
      </tbody>
    </table>
  </div>
  <p>
    A check that does not apply shows as skipped, with the reason. The seven connectors of the
    repository pass the same suite.
  </p>
</template>

const WhatTheSuiteDoesNotProve = <template>
{{! The left edge: the code samples of this page start there, so no text loses its indent. }}
  <h2>What the suite does not prove</h2>
  <ul>
    <li>It runs against a fake service. It does not prove that the real service answers the same.</li>
    <li>It proves what your fixtures hold. Record real fixtures when you can.</li>
    <li>State what you did not verify, as the connector pages of this guide do.</li>
  </ul>
  <p class="next">Back to <a href="#/">What Biscuit is</a>.</p>
</template>

<template>
  <Intro />

  <TheSDK />

  <Codegen />

  <TheTestKit />

  <The20ConformanceChecks />

  <WhatTheSuiteDoesNotProve />
</template>
