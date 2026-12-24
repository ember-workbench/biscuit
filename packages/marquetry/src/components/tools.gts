// Tool components for `<Chat @toolComponents>` of `@ember-marquetry/chat`: each one shows a
// call of a Biscuit tool (`@biscuit-ts/tools`) in a chat.
//
// The output of a tool is content of a service. It is shown as text and through the views of
// `@biscuit-ts/ember`. A write that waits for a person shows the live approval card, which
// loads the approval from the server by its id.
import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { array } from '@ember/helper'
import { on } from '@ember/modifier'
import type { RecordRef } from '@biscuit-ts/core'
import { BiscuitFields, BiscuitRecord, fieldsOf } from '@biscuit-ts/ember'
import type { MessagePart } from '@ember-marquetry/core'
import { groupLinks, isRef, type LinkGroup } from '../links.ts'
import {
  hasCursor,
  linksOf,
  readToolResult,
  recordsOf,
  type BiscuitToolView,
  type ToolRecord,
} from '../tool-result.ts'
import { ApprovalById } from './by-ref.gts'
import { LinkGroups } from './cards.gts'

/** The tool part of a chat message, as `@ember-marquetry/core` defines it. */
export type BiscuitToolPart = Extract<MessagePart, { type: 'tool' }>

/** What a tool component gets. It is the `ToolComponentSignature` of `@ember-marquetry/chat`. */
export interface BiscuitToolSignature {
  Args: {
    part: BiscuitToolPart
    /** Allows the call that waits in `approval-requested`. It is the gate of the chat. */
    onApprove: (reason?: string) => void
    onDeny: (reason?: string) => void
    onOutput: (output: unknown) => void
  }
}

type Done = Extract<BiscuitToolView, { kind: 'done' }>
type Failure = Extract<BiscuitToolView, { kind: 'error' }>

/** A sentence for a person, for the codes that a person can act on. */
const CODE_TEXT: Readonly<Record<string, string>> = {
  REFUSED: 'The policy of the app refused this call. Nothing ran.',
  NO_POLICY: 'The app has no policy for this call, so it was refused. Nothing ran.',
  NO_CONNECTION: 'No connection can run this action. Connect the service first.',
  NEEDS_REAUTH: 'The connection is not valid now. Connect the service again.',
  RATE_LIMITED: 'The service limits the rate of calls. Try again later.',
  NOT_FOUND: 'Nothing was found with this name or this id.',
  INVALID_INPUT: 'The input of the call was not valid. Nothing ran.',
}

const codeText = (code: string): string =>
  (Object.hasOwn(CODE_TEXT, code) ? CODE_TEXT[code] : undefined) ?? 'The call failed.'

/** A value as plain text fields, closed until a person opens it. */
const PlainOutput: TOC<{ Args: { value: unknown; label?: string } }> = <template>
  {{#let (fieldsOf @value) as |fields|}}
    {{#if fields.length}}
      <details class="biscuit-tool__output" data-biscuit-tool-output>
        <summary data-biscuit-tool-output-label>{{if @label @label "Show the output"}}</summary>
        <BiscuitFields @fields={{fields}} />
      </details>
    {{/if}}
  {{/let}}
</template>

type ShellState = 'running' | 'asks' | 'allowed' | 'denied' | 'error' | 'pending' | 'done' | 'unknown'

/** The view of an error text. An adapter can send the JSON text of an error result in it. */
function readError(error: string | undefined): BiscuitToolView {
  const read = readToolResult(error)
  if (read.kind === 'error' || read.kind === 'pending') return read
  const message = error === undefined || error === '' ? 'The tool failed.' : error
  return { kind: 'error', code: 'TOOL_ERROR', message: message.slice(0, 500) }
}

// The indentation of the next templates gives the same white space in the page as when they
// were in `ToolShell`.

/** The content of a done call: the block, or the start of an output that was cut as text. */
const DoneOutput: TOC<{ Args: { done: Done }; Blocks: { default: [done: Done] } }> = <template>
  {{#if @done.truncated}}
        <p class="biscuit-notice" data-biscuit-tool-truncated>
          The tool cut this result to fit its size limit. It is not complete.
        </p>
      {{/if}}
      {{#if @done.partial}}
        <PlainOutput @value={{@done.data}} @label="Show the start of the output" />
      {{else}}
        {{~yield @done~}}
      {{/if}}
</template>

/** The code of a failure with a sentence for a person, and the message of the tool. */
const ToolFailure: TOC<{ Args: { failure: Failure } }> = <template>
  <div class="biscuit-state biscuit-state--error" role="alert" data-biscuit-tool-error>
        <p>
          <code data-biscuit-tool-code>{{@failure.code}}</code>
          <span data-biscuit-tool-code-text>{{codeText @failure.code}}</span>
        </p>
        <p class="biscuit-value" data-biscuit-tool-message>{{@failure.message}}</p>
      </div>
</template>

/** The gate of the chat: a person allows the call or refuses it. */
const CallGate: TOC<{
  Args: { part: BiscuitToolPart; onAllow: () => void; onDeny: () => void }
}> = <template>
  <p data-biscuit-tool-asks>
        The agent asks to call
        <code>{{@part.toolName}}</code>. This does not approve a write: the policy of the app
        decides each write.
      </p>
      {{#if @part.reason}}<p class="biscuit-value" data-biscuit-tool-reason>{{@part.reason}}</p>{{/if}}
      <PlainOutput @value={{@part.input}} @label="Show the input" />
      <div class="biscuit-approval__buttons">
        <button type="button" class="biscuit-button" data-biscuit-tool-allow {{on "click" @onAllow}}>Allow
          the call</button>
        <button type="button" class="biscuit-button" data-biscuit-tool-deny {{on "click" @onDeny}}>Do not
          allow</button>
      </div>
</template>

/** The frame of each tool component: every state of a call but the content of a done one. */
class ToolShell extends Component<{
  Args: BiscuitToolSignature['Args'] & { kind: string }
  Blocks: { default: [done: Done] }
}> {
  get view(): BiscuitToolView | undefined {
    const { part } = this.args
    if (part.status === 'output-available') return readToolResult(part.output)
    return part.status === 'output-error' ? readError(part.error) : undefined
  }

  get state(): ShellState {
    const { status } = this.args.part
    if (status === 'approval-requested') return 'asks'
    if (status === 'approval-responded') return 'allowed'
    if (status === 'output-denied') return 'denied'
    return this.view?.kind ?? 'running'
  }

  get done(): Done | undefined {
    return this.view?.kind === 'done' ? this.view : undefined
  }
  get failure(): Failure | undefined {
    return this.view?.kind === 'error' ? this.view : undefined
  }
  get approvalId(): string | undefined {
    return this.view?.kind === 'pending' ? this.view.approvalId : undefined
  }
  get unknown(): unknown {
    return this.view?.kind === 'unknown' ? this.view.value : undefined
  }

  is = (state: ShellState): boolean => this.state === state

  // The gate of the chat: a click of a person, and no reason text from this component.
  allow = (): void => this.args.onApprove()
  deny = (): void => this.args.onDeny()

  <template>
    <div
      class="biscuit biscuit-tool"
      role="group"
      aria-label="Tool call {{@part.toolName}}"
      data-biscuit-tool={{@kind}}
      data-biscuit-tool-name={{@part.toolName}}
      data-biscuit-tool-state={{this.state}}
    >
      {{#if this.done}}
        {{#DoneOutput done=this.done as |done|}}
          {{yield done}}
        {{/DoneOutput}}
      {{else if this.approvalId}}
        <p class="biscuit-notice" data-biscuit-tool-pending>
          This write did not run. It waits for a person to approve it.
        </p>
        {{#each (array this.approvalId) key="@identity" as |approvalId|}}
          <ApprovalById @id={{approvalId}} />
        {{/each}}
      {{else if this.failure}}
        <ToolFailure @failure={{this.failure}} />
      {{else if (this.is "asks")}}
        <CallGate @part={{@part}} @onAllow={{this.allow}} @onDeny={{this.deny}} />
      {{else if (this.is "allowed")}}
        <p class="biscuit-state biscuit-state--loading" data-biscuit-tool-running>
          You allowed the call. It waits for the agent.
        </p>
      {{else if (this.is "denied")}}
        <p class="biscuit-state biscuit-state--empty" data-biscuit-tool-denied>
          You did not allow this call. Nothing ran.
        </p>
      {{else if (this.is "unknown")}}
        <p data-biscuit-tool-summary>The tool <code>{{@part.toolName}}</code> gave a result.</p>
        <PlainOutput @value={{this.unknown}} />
      {{else}}
        <p class="biscuit-state biscuit-state--loading" data-biscuit-tool-running>
          The tool <code>{{@part.toolName}}</code> runs…
        </p>
      {{/if}}
    </div>
  </template>
}

/** `true` for a list, also for an empty one. A template takes an empty list as false. */
const isList = (value: readonly unknown[] | undefined): boolean => value !== undefined

const RecordItem: TOC<{ Args: { item: ToolRecord } }> = <template>
  <BiscuitRecord @record={{@item.record}} />
  {{#if @item.snippet}}
    <p class="biscuit-value biscuit-record__meta" data-biscuit-snippet>{{@item.snippet}}</p>
  {{/if}}
</template>

/** `biscuit_query` and `biscuit_search`: the result as a list of records. */
export const BiscuitRecordsTool: TOC<BiscuitToolSignature> = <template>
  <ToolShell @kind="records" @part={{@part}} @onApprove={{@onApprove}} @onDeny={{@onDeny}} @onOutput={{@onOutput}} as |done|>
    {{#let (recordsOf done.data) as |records|}}
      {{#if records.length}}
        <ul class="biscuit-record-list__items">
          {{#each records key="key" as |item|}}
            <li class="biscuit-record-list__item" data-biscuit-list-item><RecordItem @item={{item}} /></li>
          {{/each}}
        </ul>
        {{#if (hasCursor done.data)}}
          <p class="biscuit-notice" data-biscuit-more>There are more records. The agent can read the next page.</p>
        {{/if}}
      {{else if (isList records)}}
        <p class="biscuit-state biscuit-state--empty" data-biscuit-empty>No records.</p>
      {{else}}
        <PlainOutput @value={{done.data}} />
      {{/if}}
    {{/let}}
  </ToolShell>
</template>

const first = (records: readonly ToolRecord[] | undefined): ToolRecord | undefined => records?.[0]

/** `biscuit_get_record`: the record as a card. */
export const BiscuitRecordTool: TOC<BiscuitToolSignature> = <template>
  <ToolShell @kind="record" @part={{@part}} @onApprove={{@onApprove}} @onDeny={{@onDeny}} @onOutput={{@onOutput}} as |done|>
    {{#let (first (recordsOf done.data)) as |item|}}
      {{#if item}}
        <RecordItem @item={{item}} />
      {{else}}
        <PlainOutput @value={{done.data}} />
      {{/if}}
    {{/let}}
  </ToolShell>
</template>

/** The groups of a `biscuit_links` result. The input of the call names the record. */
function linkGroups(data: unknown, input: unknown): readonly LinkGroup[] | undefined {
  const links = linksOf(data)
  if (!links) return undefined
  const of: RecordRef | undefined = isRef(input) ? input : undefined
  return groupLinks(links, of)
}

/** `biscuit_links`: the linked records, in groups by connector. */
export const BiscuitLinksTool: TOC<BiscuitToolSignature> = <template>
  <ToolShell @kind="links" @part={{@part}} @onApprove={{@onApprove}} @onDeny={{@onDeny}} @onOutput={{@onOutput}} as |done|>
    {{#let (linkGroups done.data @part.input) as |groups|}}
      {{#if groups.length}}
        <LinkGroups @groups={{groups}} />
      {{else if (isList groups)}}
        <p class="biscuit-state biscuit-state--empty" data-biscuit-empty>This record has no links.</p>
      {{else}}
        <PlainOutput @value={{done.data}} />
      {{/if}}
    {{/let}}
  </ToolShell>
</template>

/**
 * `biscuit_run_action` and each tool of one action (`github_issues_create`, …): a short
 * summary and the output as plain text, the live approval card, or the refusal with its code.
 */
export const BiscuitActionTool: TOC<BiscuitToolSignature> = <template>
  <ToolShell @kind="action" @part={{@part}} @onApprove={{@onApprove}} @onDeny={{@onDeny}} @onOutput={{@onOutput}} as |done|>
    <p data-biscuit-tool-summary>
      Done:
      <code data-biscuit-tool-action>{{if done.action done.action @part.toolName}}</code>
    </p>
    <PlainOutput @value={{done.data}} />
  </ToolShell>
</template>
