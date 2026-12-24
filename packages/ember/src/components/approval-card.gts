// <BiscuitApprovalCard @approval={{approval}} />: one write that waits for a person (FR-4).
// It shows what will run, as whom, with which input, and who asked. Approve runs it for real.
import Component from '@glimmer/component'
import { tracked } from '@glimmer/tracking'
import { service } from '@ember/service'
import { on } from '@ember/modifier'
import type { ActionMeta, Approval, Connection } from '@biscuit-ts/core'
import type BiscuitService from '../services/biscuit.ts'
import { errorText, fieldsOf, kindLabel, riskInfo, type Field, type RiskInfo } from '../format.ts'
import { focusWhen, formatTime } from './focus.ts'
import { BiscuitFields } from './fields.gts'

export interface BiscuitApprovalCardSignature {
  Element: HTMLElement
  Args: {
    approval: Approval
    /** The connection of the approval. Default: read from the shared connection list. */
    connection?: Connection
    /** The meta of the action. Default: read from the API by the action name. */
    action?: ActionMeta
    /** Called after an approve or a reject, with the new approval. */
    onDecided?: (approval: Approval) => void
  }
  Blocks: {
    /** Replaces the heading text. */
    title: [approval: Approval]
    /** Replaces the list of the input fields. The fields are plain text. */
    input: [fields: readonly Field[]]
  }
}

const OUTCOMES: Readonly<Record<Approval['state'], string>> = {
  pending: '',
  approved: 'Approved. The action ran.',
  rejected: 'Rejected. The action did not run.',
  expired: 'Expired. The action did not run.',
  failed: 'Approved, but the action failed.',
}

/**
 * What an error of an approve says about the action. Only a 4xx answer proves that the action
 * did not run. `REFUSED` does not: another person can have approved it first. With a 5xx answer
 * or no answer, the server can have run the action.
 */
function runText(error: unknown): string {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown }
  const refused = typeof status === 'number' && status >= 400 && status < 500
  return refused && code !== 'REFUSED'
    ? 'The action did not run.'
    : 'The action can have run: check it before you try again.'
}

let uid = 0

export class BiscuitApprovalCard extends Component<BiscuitApprovalCardSignature> {
  @service declare biscuit: BiscuitService

  @tracked busy: 'approve' | 'reject' | undefined
  @tracked error = ''
  @tracked reason = ''
  @tracked decidedHere = false

  readonly id = `biscuit-approval-${++uid}`
  private inFlight = false

  constructor(owner: unknown, args: BiscuitApprovalCardSignature['Args']) {
    super(owner as never, args)
    if (!args.action && this.biscuit.isConfigured) {
      void this.biscuit.loadActionMeta(args.approval.action)
    }
  }

  /** The newest copy: after a decision in this tab, the card shows the new state. */
  get approval(): Approval {
    return this.biscuit.latestApproval(this.args.approval)
  }

  get meta(): ActionMeta | undefined {
    return this.args.action ?? this.biscuit.actionMeta(this.approval.action)
  }

  get title(): string {
    return this.meta?.title ?? this.approval.action
  }

  get risk(): RiskInfo {
    return riskInfo(this.approval.risk)
  }

  get connection(): Connection | undefined {
    return this.args.connection ?? this.biscuit.connectionById(this.approval.connectionId)
  }

  get runsAs(): string {
    const { connection } = this
    if (!connection) return `Connection ${this.approval.connectionId} (details not loaded)`
    const who = connection.accountLabel ?? connection.account
    return `${who} (${kindLabel(connection.kind)}, ${connection.connector})`
  }

  get identity(): 'user' | 'install' | 'unknown' {
    return this.connection?.kind ?? 'unknown'
  }

  get askedBy(): string {
    const { agent, userId } = this.approval.caller
    if (agent !== undefined && userId !== undefined) return `Agent ${agent}, for user ${userId}`
    if (agent !== undefined) return `Agent ${agent}`
    if (userId !== undefined) return `User ${userId}`
    return 'Not known'
  }

  get fields(): readonly Field[] {
    return fieldsOf(this.approval.input)
  }

  get resultFields(): readonly Field[] {
    return fieldsOf(this.approval.result)
  }

  get isPending(): boolean {
    return this.approval.state === 'pending'
  }

  get isBusy(): boolean {
    return this.busy !== undefined
  }

  get realText(): string {
    const { connection } = this
    const where = connection ? ` in ${connection.connector}` : ''
    const who = connection ? ` as ${connection.accountLabel ?? connection.account}` : ''
    return `Approve runs this action for real${where}${who}. It is not a preview.`
  }

  /** The text of the live region: the progress, then the outcome. */
  get statusText(): string {
    if (this.busy === 'approve') return 'The action runs…'
    if (this.busy === 'reject') return 'Rejecting…'
    return OUTCOMES[this.approval.state] ?? ''
  }

  setReason = (event: Event): void => {
    this.reason = (event.target as HTMLInputElement).value
  }

  private async decide(kind: 'approve' | 'reject'): Promise<void> {
    // A second click while the first request runs does nothing.
    if (this.inFlight || !this.isPending) return
    this.inFlight = true
    this.busy = kind
    this.error = ''
    try {
      const { id } = this.approval
      const reason = this.reason.trim()
      const decided =
        kind === 'approve'
          ? await this.biscuit.approve(id)
          : await this.biscuit.reject(id, reason === '' ? undefined : reason)
      this.decidedHere = true
      this.args.onDecided?.(decided)
    } catch (error) {
      this.error =
        kind === 'approve'
          ? `Could not approve. ${runText(error)} ${errorText(error)}`
          : `Could not reject. ${errorText(error)}`
    } finally {
      this.inFlight = false
      this.busy = undefined
    }
  }

  approve = (): Promise<void> => this.decide('approve')
  reject = (): Promise<void> => this.decide('reject')

  <template>
    <article
      class="biscuit biscuit-approval biscuit-approval--{{this.approval.risk}}"
      aria-labelledby="{{this.id}}-title"
      data-biscuit-approval={{this.approval.id}}
      data-biscuit-state={{this.approval.state}}
      data-biscuit-risk={{this.approval.risk}}
      ...attributes
    >
      <header class="biscuit-approval__header">
        <h3 class="biscuit-approval__title" id="{{this.id}}-title">
          {{#if (has-block "title")}}{{yield this.approval to="title"}}{{else}}{{this.title}}{{/if}}
        </h3>
        <p class="biscuit-risk biscuit-risk--{{this.approval.risk}}" data-biscuit-risk-label>
          {{#if this.risk.mark}}<span class="biscuit-risk__mark" aria-hidden="true">{{this.risk.mark}}</span>{{/if}}
          Risk:
          {{this.risk.label}}
        </p>
      </header>

      <p class="biscuit-approval__action">Action: <code data-biscuit-action>{{this.approval.action}}</code></p>
      {{#if this.meta.description}}
        <p class="biscuit-approval__description" data-biscuit-description>{{this.meta.description}}</p>
      {{/if}}
      {{#if this.risk.warning}}
        <p class="biscuit-approval__warning" data-biscuit-warning>
          <strong>Warning:</strong>
          {{this.risk.warning}}
        </p>
      {{/if}}

      <dl class="biscuit-approval__facts">
        <div class="biscuit-fields__row">
          <dt>Runs as</dt>
          <dd data-biscuit-runs-as={{this.identity}}>{{this.runsAs}}</dd>
        </div>
        <div class="biscuit-fields__row">
          <dt>Asked by</dt>
          <dd data-biscuit-asked-by>{{this.askedBy}}</dd>
        </div>
        <div class="biscuit-fields__row">
          <dt>Asked at</dt>
          <dd><time datetime={{this.approval.createdAt}}>{{formatTime this.approval.createdAt}}</time></dd>
        </div>
        {{#if this.approval.reason}}
          <div class="biscuit-fields__row">
            <dt>Note</dt>
            <dd data-biscuit-reason>{{this.approval.reason}}</dd>
          </div>
        {{/if}}
      </dl>

      <h4 class="biscuit-approval__subtitle">Input</h4>
      {{#if (has-block "input")}}
        {{yield this.fields to="input"}}
      {{else if this.fields.length}}
        <BiscuitFields @fields={{this.fields}} data-biscuit-input />
      {{else}}
        <p class="biscuit-state biscuit-state--empty" data-biscuit-no-input>This action has no input.</p>
      {{/if}}

      <p class="biscuit-notice" role="status" aria-live="polite" data-biscuit-status-text>{{this.statusText}}</p>
      <p class="biscuit-error" role="alert" data-biscuit-error>{{this.error}}</p>

      {{#if this.isPending}}
        <p class="biscuit-approval__real" data-biscuit-real>{{this.realText}}</p>
        <div class="biscuit-approval__decide">
          <label class="biscuit-label" for="{{this.id}}-reason">Reason for a rejection (optional)</label>
          <input
            class="biscuit-input"
            id="{{this.id}}-reason"
            type="text"
            value={{this.reason}}
            disabled={{this.isBusy}}
            {{on "input" this.setReason}}
          />
          <div class="biscuit-approval__buttons">
            <button
              type="button"
              class="biscuit-button biscuit-button--primary"
              disabled={{this.isBusy}}
              data-biscuit-approve
              {{on "click" this.approve}}
            >Approve and run</button>
            <button
              type="button"
              class="biscuit-button"
              disabled={{this.isBusy}}
              data-biscuit-reject
              {{on "click" this.reject}}
            >Reject</button>
          </div>
        </div>
      {{else}}
        <div
          class="biscuit-approval__outcome biscuit-approval__outcome--{{this.approval.state}}"
          tabindex="-1"
          data-biscuit-outcome={{this.approval.state}}
          {{focusWhen this.decidedHere}}
        >
          {{#if this.approval.decidedBy}}
            <p data-biscuit-decided-by>Decided by {{this.approval.decidedBy}}.</p>
          {{/if}}
          {{#if this.approval.error}}
            <p class="biscuit-error" data-biscuit-outcome-error>Error: {{this.approval.error}}</p>
          {{/if}}
          {{#if this.resultFields.length}}
            <h4 class="biscuit-approval__subtitle">Result</h4>
            <BiscuitFields @fields={{this.resultFields}} data-biscuit-result />
          {{/if}}
        </div>
      {{/if}}
    </article>
  </template>
}
