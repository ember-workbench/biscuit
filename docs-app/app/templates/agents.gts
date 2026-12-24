import { Sample } from 'docs-app/components/example'
import tools from '../../samples/agents/tools.ts?raw'
import anthropic from '../../samples/quick-start/agent.ts?raw'
import openai from '../../samples/agents/openai.ts?raw'
import aiSdk from '../../samples/agents/ai-sdk.ts?raw'
import typed from '../../samples/agents/typed.ts?raw'
import mcpHttp from '../../samples/agents/mcp-http.ts?raw'
import mcpStdio from '../../samples/agents/mcp-stdio.ts?raw'

const Intro = <template>
  <h1>Agents: tools and MCP</h1>
  <p class="lead">
    <code>@biscuit-ts/tools</code>
    turns the actions and the mirror into tools for an agent SDK.
    <code>@biscuit-ts/mcp</code>
    serves the same tools as an MCP server.
  </p>
</template>

const CreateTools = <template>
  <h2><code>createTools</code></h2>
  <p>
    One connector can have 1,300 actions. A model cannot hold 1,300 tools. So the agent gets
    seven tools by default.
  </p>
  <Sample @file="agents/tools.ts" @source={{tools}} />
  <p>
    <code>caller</code>
    is required. It says who the agent acts for. A function is called for each tool call.
  </p>

  <h3>The seven default tools</h3>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Tool</th><th scope="col">Use</th></tr>
      </thead>
      <tbody>
        <tr><td><code>biscuit_find_actions</code></td><td>Finds actions by words, connector and risk.</td></tr>
        <tr><td><code>biscuit_run_action</code></td><td>Runs one action by its name.</td></tr>
        <tr><td><code>biscuit_query</code></td><td>Reads records of the mirror with a filter.</td></tr>
        <tr><td><code>biscuit_search</code></td><td>Searches the text of the mirror.</td></tr>
        <tr><td><code>biscuit_get_record</code></td><td>Reads one record.</td></tr>
        <tr><td><code>biscuit_links</code></td><td>Reads the links of one record.</td></tr>
        <tr><td><code>biscuit_list_connections</code></td><td>Lists the connections that the caller can use.</td></tr>
      </tbody>
    </table>
  </div>
  <p>
    <code>discovery: false</code>
    removes the first two.
    <code>mirror: false</code>
    removes the other five.
  </p>

  <h3>Direct action tools</h3>
  <p>
    <code>actions</code>
    names the actions that become one tool each. Use exact names, globs or a function. The tool
    name comes from the action name:
    <code>github.issues.create</code>
    becomes
    <code>github_issues_create</code>. A pattern that matches no action is an error.
  </p>

  <h3>What a result holds</h3>
  <ul>
    <li><code>execute</code> never throws. An error is a result with a code and a hint.</li>
    <li>Content of a service has the untrusted notice.</li>
    <li>
      A held write gives
      <code>pending_approval</code>. The text tells the model that the write did not run.
    </li>
    <li>A result over 100,000 bytes is cut, and it says so.</li>
    <li>A string under a key such as <code>token</code> or <code>password</code> is redacted.</li>
  </ul>
  <p>
    No tool approves an approval. No tool returns credentials. No tool takes a tenant or a user
    as input.
  </p>
</template>

const Adapters = <template>
  <h2>Adapters</h2>
  <p>
    Each adapter maps the tools to the shape of one SDK, and gives a function that runs a call.
    The SDKs are not dependencies of the package.
  </p>
  <h3>Anthropic Messages API</h3>
  <Sample @file="quick-start/agent.ts" @source={{anthropic}} />
  <h3>OpenAI</h3>
  <Sample @file="agents/openai.ts" @source={{openai}} />
  <p>
    The OpenAI tools have
    <code>strict: false</code>: the schema of an action is not in the strict subset.
  </p>
  <h3>Vercel AI SDK</h3>
  <Sample @file="agents/ai-sdk.ts" @source={{aiSdk}} />
  <p>
    These samples compile against the typings of the three SDKs. No sample called a model.
  </p>
</template>

const TypedCallsFromYourOwnCode = <template>
  <h2>Typed calls from your own code</h2>
  <p>The codegen writes the input and the output type of each action.</p>
  <Sample @file="agents/typed.ts" @source={{typed}} />
</template>

const MCP = <template>
  <h2>MCP</h2>
  <p>
    An MCP client lists the same tools, with the same names and schemas. Each tool has the MCP
    annotations of its risk label.
  </p>
  <h3>Streamable HTTP</h3>
  <Sample @file="agents/mcp-http.ts" @source={{mcpHttp}} />
  <ul>
    <li>The handler has no session. Each POST gets a new server and one caller.</li>
    <li><code>authenticate</code> runs for each request. Biscuit does not check a token itself.</li>
    <li>GET and DELETE give 405. The server sends no stream of its own.</li>
  </ul>
  <h3>stdio</h3>
  <Sample @file="agents/mcp-stdio.ts" @source={{mcpStdio}} />
  <p>The stdio server is for a local client. The process serves one caller.</p>
  <p class="next">Next: <a href="#/server">The web process</a>.</p>
</template>

<template>
  <Intro />

  <CreateTools />

  <Adapters />

  <TypedCallsFromYourOwnCode />

  <MCP />
</template>
