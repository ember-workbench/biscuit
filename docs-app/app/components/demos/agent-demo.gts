// The in-page demo: a scripted "agent" calls the real tools of a real Biscuit runtime. The
// services are fake. See lib/fake/backend.ts and app/demo/script.ts.
import type { TOC } from '@ember/component/template-only'
import Component from '@glimmer/component'
import { tracked } from '@glimmer/tracking'
import { on } from '@ember/modifier'
import { service } from '@ember/service'
import { waitForPromise } from '@ember/test-waiters'
import type { Approval } from '@biscuit-ts/core'
import { BiscuitRecord, query } from '@biscuit-ts/ember'
import type { BiscuitService } from '@biscuit-ts/ember'
import { biscuitCatalog, biscuitRegistry } from '@biscuit-ts/marquetry'
import type { Spec } from '@ember-marquetry/core'
import { Render } from '@ember-marquetry/ember'
import type { BiscuitTool, ToolResult } from '@biscuit-ts/tools'
import type { Backend } from '../../../lib/fake/backend'
import { SCRIPT } from 'docs-app/demo/script'
import type { ScriptStep, UiElement } from 'docs-app/demo/script'
import { highlight } from 'docs-app/modifiers/highlight'

interface Call {
  readonly step: ScriptStep
  readonly number: number
  readonly input: string
  readonly result: string
  readonly status: ToolResult['status']
  /** The relation of the first link in the result, for the `biscuit_links` call. */
  readonly relation: string
  /** One Marquetry spec for each element that the scripted agent wrote after the call. */
  readonly ui: readonly Spec[]
}

/** A spec with one element: what a model writes for one component. */
const specOf = (element: UiElement): Spec => ({
  root: 'main',
  elements: { main: { type: element.type, props: { ...element.props } } },
  state: {},
})

const relationOf = (structured: Record<string, unknown>): string => {
  const data = structured['data'] as { links?: { relation?: string }[] } | undefined
  const links = data?.links ?? (structured['links'] as { relation?: string }[] | undefined)
  return links?.[0]?.relation ?? ''
}

const pretty = (value: unknown) => JSON.stringify(value, null, 2)

/** What the page shows of one call. */
const callOf = (step: ScriptStep, number: number, result: ToolResult): Call => ({
  step,
  number,
  input: pretty(step.input),
  result: pretty(result.structured),
  status: result.status,
  relation: step.tool === 'biscuit_links' ? relationOf(result.structured) : '',
  ui: (step.ui?.(result) ?? []).map(specOf),
})

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const CallItem: TOC<{ Args: { call: Call } }> = <template><li class="demo-call" data-demo-call={{@call.step.tool}} data-demo-call-status={{@call.status}}>
        <p class="demo-say"><span class="demo-who">Scripted agent</span> {{@call.step.say}}</p>
        <p class="demo-tool">
          <span class="demo-step">Call {{@call.number}}</span>
          <code>{{@call.step.tool}}</code>
          <span class="demo-result-status" data-status={{@call.status}}>{{@call.status}}</span>
        </p>
        <div class="demo-io">
          <div>
            <p class="demo-io-label">Input</p>
            <pre tabindex="0"><code class="language-json" {{highlight}}>{{@call.input}}</code></pre>
          </div>
          <div>
            <p class="demo-io-label">Result</p>
            <pre tabindex="0"><code class="language-json" {{highlight}}>{{@call.result}}</code></pre>
          </div>
        </div>
      </li>
</template>

const JoinedPanel: TOC<{ Args: { relation: string; ui: readonly Spec[] } }> = <template><div class="demo-panel" data-demo-joined>
      <h3>What the link pass joined</h3>
      <p>
        The link pass found the URL of the pull request in the text of the Slack message. It
        stored one link:
        <span class="demo-wafer" data-demo-relation>{{@relation}}</span>
      </p>
      <p>
        The scripted agent then writes two elements of generated UI. The real
        <code>&lt;Render&gt;</code>
        of Marquetry shows them, with the catalog of
        <code>@biscuit-ts/marquetry</code>. Each card loads its record through the API.
      </p>
      <div class="demo-join">
        {{#each @ui as |spec|}}
          <Render @spec={{spec}} @catalog={{biscuitCatalog}} @registry={{biscuitRegistry}} />
        {{/each}}
      </div>
    </div>
</template>

const ApprovalPanel: TOC<{ Args: { ui: readonly Spec[] } }> = <template><div class="demo-panel" data-demo-approval>
      <h3>The host policy answered "ask"</h3>
      <p>
        The action has the risk <code>public</code>. The policy of this page asks a person for
        each public write. You are that person. The agent placed the catalog entry
        <code>BiscuitApproval</code>
        with one prop, the id. The card reads the action and the input from the server.
      </p>
      {{#each @ui as |spec|}}
        <Render @spec={{spec}} @catalog={{biscuitCatalog}} @registry={{biscuitRegistry}} />
      {{/each}}
    </div>
</template>

export default class AgentDemo extends Component {
  @service declare biscuit: BiscuitService

  @tracked backend: Backend | undefined
  @tracked tools: readonly BiscuitTool[] = []
  @tracked calls: readonly Call[] = []
  @tracked approval: Approval | undefined
  @tracked busy = false
  @tracked failure = ''
  private run = 0

  constructor(owner: unknown, args: object) {
    super(owner as never, args)
    void this.start()
  }

  get next(): ScriptStep | undefined {
    return SCRIPT[this.calls.length]
  }

  get nextLabel(): string {
    return this.next ? `Run step ${this.calls.length + 1}: ${this.next.tool}` : 'The script is done'
  }

  get cannotStep(): boolean {
    return this.busy || !this.backend || !this.next
  }

  get waitsForVisitor(): boolean {
    return this.approval !== undefined && this.decided === undefined
  }

  get status(): string {
    if (this.failure) return this.failure
    if (!this.backend) return 'Starting the runtime in the page…'
    if (this.waitsForVisitor) return 'The write waits. Approve or reject it in the card below.'
    if (this.decided?.state === 'approved')
      return 'Approved. The action ran against the fake Slack. The script is done.'
    if (this.decided) return `The approval is ${this.decided.state}. The write did not run.`
    if (this.calls.length === 0) return 'Ready. The mirror holds one pull request and one message.'
    return `Step ${this.calls.length} of ${SCRIPT.length} is done.`
  }

  /** Makes a new runtime with a new store. `Reset` calls it again. */
  start = async (): Promise<void> => {
    const run = ++this.run
    this.backend = undefined
    this.tools = []
    this.calls = []
    this.approval = undefined
    this.busy = false
    this.failure = ''
    try {
      // The runtime and the connectors load with this page only, not with the guide.
      const [{ createBackend, API_URL }, { createTools }] = await waitForPromise(
        Promise.all([import('../../../lib/fake/backend'), import('@biscuit-ts/tools')]),
      )
      const backend = await waitForPromise(createBackend())
      if (run !== this.run || this.isDestroying) return
      this.biscuit.configure({ baseUrl: API_URL, fetch: backend.fetch })
      // The seven default tools, and one tool for the one action that the script posts with.
      this.tools = createTools(backend.biscuit, {
        caller: backend.caller,
        actions: ['slack.chat.postMessage'],
      })
      this.backend = backend
    } catch (error) {
      if (run !== this.run || this.isDestroying) return
      this.failure = `The demo did not start: ${errorText(error)}`
    }
  }

  step = async (): Promise<void> => {
    const { backend, next } = this
    if (!backend || !next || this.busy) return
    // A reset starts a new run. An answer for the old run changes nothing.
    const { run } = this
    const isOld = () => run !== this.run
    this.busy = true
    try {
      const tool = this.tools.find(item => item.name === next.tool)
      if (!tool) throw new Error(`No tool ${next.tool}`)
      const result = await waitForPromise(tool.execute(next.input))
      if (isOld()) return
      this.calls = [...this.calls, callOf(next, this.calls.length + 1, result)]
      if (result.status === 'pending' && result.approvalId) {
        const approval = await waitForPromise(backend.client.approvals.get(result.approvalId))
        if (!isOld()) this.approval = approval
      }
    } catch (error) {
      if (!isOld()) this.failure = errorText(error)
    } finally {
      if (!isOld()) this.busy = false
    }
  }

  /** The newest copy of the approval that this tab has: the card writes it to the service. */
  get decided(): Approval | undefined {
    if (!this.approval) return undefined
    const latest = this.biscuit.latestApproval(this.approval)
    return latest.state === 'pending' ? undefined : latest
  }

  get approved(): boolean {
    return this.decided?.state === 'approved'
  }

  private callOf(tool: string): Call | undefined {
    return this.calls.find(call => call.step.tool === tool)
  }

  get linkUi(): readonly Spec[] {
    return this.callOf('biscuit_links')?.ui ?? []
  }

  get relation(): string {
    return this.callOf('biscuit_links')?.relation ?? ''
  }

  get approvalUi(): readonly Spec[] {
    return this.calls.find(call => call.status === 'pending')?.ui ?? []
  }

  // The messages of the channel, read from the mirror through the API after the approve.
  channel = query(this, () =>
    this.approved
      ? { connectors: ['slack'], type: 'message', order: 'updated-asc' as const }
      : undefined,
  )

  <template>
    <section class="demo" aria-labelledby="demo-heading" data-demo>
      <div class="demo-bar">
        <h2 id="demo-heading">The scripted agent</h2>
        <div class="demo-actions">
          <button type="button" disabled={{this.cannotStep}} {{on "click" this.step}} data-demo-step>
            {{this.nextLabel}}
          </button>
          <button type="button" class="secondary" {{on "click" this.start}} data-demo-reset>Reset</button>
        </div>
      </div>
      <p class="demo-status" role="status" aria-live="polite" data-demo-status>{{this.status}}</p>

      <ol class="demo-calls" aria-label="Tool calls">
        {{#each this.calls as |call|}}
          <CallItem @call={{call}} />
        {{/each}}
      </ol>

      {{#if this.linkUi.length}}
        <JoinedPanel @relation={{this.relation}} @ui={{this.linkUi}} />
      {{/if}}

      {{#if this.approval}}
        <ApprovalPanel @ui={{this.approvalUi}} />
      {{/if}}

      {{#if this.approved}}
        <div class="demo-panel" data-demo-messages>
          <h3>The channel in the mirror</h3>
          <p>The fake Slack got the message. The mirror now holds two messages.</p>
          <ul class="demo-messages">
            {{#each this.channel.records as |message|}}
              <li><BiscuitRecord @record={{message}} /></li>
            {{/each}}
          </ul>
        </div>
      {{/if}}
    </section>
  </template>
}
