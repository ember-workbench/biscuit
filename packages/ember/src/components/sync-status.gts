// <BiscuitSyncStatus @connection={{connection}} />: the sync status panel. It shows the state
// of the lifecycle machine and one row for each sync resource. It reads the API again every
// few seconds, and it stops while the tab is hidden.
import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { tracked } from '@glimmer/tracking'
import { service } from '@ember/service'
import { on } from '@ember/modifier'
import { registerDestructor } from '@ember/destroyable'
import type { Connection, ConnectionStatus } from '@biscuit-ts/core'
import type { ConnectionDetail } from '@biscuit-ts/server/client'
import { lifecycleAt } from '@biscuit-ts/worker/lifecycle'
import type BiscuitService from '../services/biscuit.ts'
import { Remote } from '../remote.ts'
import {
  STATUS_HINTS,
  backfillSummary,
  lifecycleSteps,
  statusLabel,
  syncRow,
  type BackfillSummary,
  type SyncRow,
} from '../format.ts'
import { formatTime } from './focus.ts'
import { LoadError } from '../load-error.gts'

export interface BiscuitSyncStatusSignature {
  Element: HTMLElement
  Args: {
    connection: Connection
    /** Milliseconds between two reads. Default 5000. `0`: no polling. */
    pollMs?: number
    /**
     * The count of records that the host app expects, when it knows one. Only then the panel
     * shows a percent. The API of Biscuit gives no total.
     */
    total?: number
  }
  Blocks: {
    /** Replaces the heading text. */
    title: []
    /** Shown when no sync resource has started. */
    empty: []
  }
}

interface StepView {
  readonly status: ConnectionStatus
  readonly label: string
  readonly isCurrent: boolean
}

// The indentation of the next templates gives the same white space in the page as when they
// were in the template of the component below.

/** The problem of a sync resource as a sentence. */
const IssueCell: TOC<{ Args: { row: SyncRow } }> = <template>
    <td class="biscuit-sync__issue biscuit-sync__issue--{{@row.issue.kind}}" data-biscuit-issue-text>
                  {{#if @row.issueText}}
                    {{@row.issueText}}
                    {{#if @row.waitUntil}}
                      Until
                      <time datetime={{@row.waitUntil}} data-biscuit-wait-until>{{formatTime @row.waitUntil}}</time>.
                    {{/if}}
                  {{else}}
                    None
                  {{/if}}
                </td>
</template>

/** One sync resource. */
const ResourceRow: TOC<{ Args: { row: SyncRow } }> = <template>
    <tr data-biscuit-resource={{@row.resource}} data-biscuit-issue={{@row.issue.kind}}>
                <th scope="row">{{@row.resource}}</th>
                <td data-biscuit-phase={{@row.phase}}>{{@row.phaseLabel}}</td>
                <td data-biscuit-records>{{@row.records}}</td>
                <td>
                  {{#if @row.lastRunAt}}
                    <time datetime={{@row.lastRunAt}} data-biscuit-last-run>{{formatTime @row.lastRunAt}}</time>
                  {{else}}
                    Not yet
                  {{/if}}
                </td>
                <td>
                  {{#if @row.nextRunAt}}
                    <time datetime={{@row.nextRunAt}} data-biscuit-next-run>{{formatTime @row.nextRunAt}}</time>
                  {{else}}
                    Not planned
                  {{/if}}
                </td>
                <IssueCell @row={{@row}} />
              </tr>
</template>

/** One row for each sync resource. */
const ResourceTable: TOC<{ Args: { rows: readonly SyncRow[] } }> = <template>
    <table class="biscuit-table biscuit-sync__resources">
          <caption>Sync resources</caption>
          <thead>
            <tr>
              <th scope="col">Resource</th>
              <th scope="col">Phase</th>
              <th scope="col">Records</th>
              <th scope="col">Last run</th>
              <th scope="col">Next run</th>
              <th scope="col">Problem</th>
            </tr>
          </thead>
          <tbody>
            {{#each @rows key="resource" as |row|}}
              <ResourceRow @row={{row}} />
            {{/each}}
          </tbody>
        </table>
</template>

/** The progress of the first copy. */
const Backfill: TOC<{ Args: { backfill: BackfillSummary; hasPercent: boolean } }> = <template>
    <div class="biscuit-sync__backfill" data-biscuit-backfill>
            {{#if @hasPercent}}
              <progress
                class="biscuit-sync__progress"
                max="100"
                value={{@backfill.percent}}
                aria-label="Backfill progress"
              >{{@backfill.percent}}%</progress>
            {{/if}}
            <p class="biscuit-sync__backfill-text" data-biscuit-backfill-text>{{@backfill.text}}</p>
          </div>
</template>

/** Each state of the lifecycle, with the current one marked. */
const Lifecycle: TOC<{ Args: { steps: readonly StepView[] } }> = <template>
    <ol class="biscuit-sync__lifecycle" aria-label="Connection lifecycle">
        {{#each @steps key="status" as |step|}}
          <li
            class="biscuit-sync__step {{if step.isCurrent 'biscuit-sync__step--current'}}"
            data-biscuit-step={{step.status}}
            aria-current={{if step.isCurrent "step"}}
          >{{step.label}}</li>
        {{/each}}
      </ol>
</template>

let uid = 0

export class BiscuitSyncStatus extends Component<BiscuitSyncStatusSignature> {
  @service declare biscuit: BiscuitService

  @tracked hidden = globalThis.document?.hidden ?? false
  @tracked now = Date.now()

  readonly id = `biscuit-sync-${++uid}`

  readonly detail: Remote<string, ConnectionDetail>

  constructor(owner: unknown, args: BiscuitSyncStatusSignature['Args']) {
    super(owner as never, args)
    this.detail = new Remote(
      this.biscuit,
      () => this.args.connection.id,
      (client, id) => client.connections.get(id),
    )
    const onVisibility = (): void => {
      const hidden = document.hidden
      const wasHidden = this.hidden
      this.hidden = hidden
      // Back in view: read at once, the data can be old.
      if (wasHidden && !hidden) this.refresh()
    }
    document.addEventListener('visibilitychange', onVisibility)
    const pollMs = this.pollMs
    const timer = pollMs > 0 ? setInterval(() => this.tick(), pollMs) : undefined
    registerDestructor(this, () => {
      document.removeEventListener('visibilitychange', onVisibility)
      if (timer !== undefined) clearInterval(timer)
      this.detail.destroy()
    })
  }

  get pollMs(): number {
    const value = this.args.pollMs ?? 5000
    return Number.isFinite(value) && value > 0 ? value : 0
  }

  get connection(): Connection {
    return this.detail.value?.connection ?? this.args.connection
  }

  get status(): ConnectionStatus {
    return this.connection.status
  }

  get label(): string {
    return statusLabel(this.status)
  }

  get hint(): string {
    return STATUS_HINTS[this.status] ?? ''
  }

  /** Each state of the shared lifecycle machine, with the current one marked. */
  get steps(): readonly StepView[] {
    const current = lifecycleAt(this.status).state.value
    return lifecycleSteps().map(step => ({
      status: step.status,
      label: step.label,
      isCurrent: step.status === current,
    }))
  }

  get isFinal(): boolean {
    return this.status === 'removed'
  }

  get rows(): readonly SyncRow[] {
    return (this.detail.value?.sync ?? []).map(state => syncRow(state, this.now))
  }

  get backfill(): BackfillSummary {
    return backfillSummary(this.rows, this.args.total)
  }

  get hasPercent(): boolean {
    return this.backfill.percent !== undefined
  }

  get isFirstLoad(): boolean {
    return this.detail.isLoading && this.detail.value === undefined
  }

  get polling(): 'off' | 'paused' | 'on' {
    if (this.pollMs === 0 || this.isFinal) return 'off'
    return this.hidden ? 'paused' : 'on'
  }

  get pollingText(): string {
    if (this.polling === 'paused') return 'Updates are paused while the tab is hidden.'
    if (this.polling === 'off') return 'Updates are off.'
    const seconds = Math.max(1, Math.round(this.pollMs / 1000))
    return `Updates every ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`
  }

  private tick(): void {
    if (this.polling !== 'on' || this.detail.isLoading) return
    this.refresh()
  }

  refresh = (): void => {
    this.now = Date.now()
    void this.detail.reload()
  }

  <template>
    <section
      class="biscuit biscuit-sync"
      aria-labelledby="{{this.id}}-title"
      data-biscuit-sync={{this.status}}
      ...attributes
    >
      <h3 class="biscuit-sync__title" id="{{this.id}}-title">
        {{#if (has-block "title")}}{{yield to="title"}}{{else}}Sync status{{/if}}
      </h3>

      <p class="biscuit-sync__state" role="status" aria-live="polite" data-biscuit-state>
        <strong class="biscuit-status" data-biscuit-status={{this.status}}>{{this.label}}</strong>
        <span class="biscuit-sync__hint">{{this.hint}}</span>
      </p>

      <Lifecycle @steps={{this.steps}} />

      {{#if this.detail.error}}
        <LoadError @text="Could not load the sync status." @error={{this.detail.error}} @onRetry={{this.refresh}} />
      {{/if}}

      {{#if this.isFirstLoad}}
        <p class="biscuit-state biscuit-state--loading" data-biscuit-loading>Loading the sync status…</p>
      {{else if this.rows.length}}
        {{#if this.backfill.active}}
          <Backfill @backfill={{this.backfill}} @hasPercent={{this.hasPercent}} />
        {{/if}}

        <ResourceTable @rows={{this.rows}} />
      {{else if this.detail.value}}
        <p class="biscuit-state biscuit-state--empty" data-biscuit-empty>
          {{#if (has-block "empty")}}{{yield to="empty"}}{{else}}No sync has started for this connection.{{/if}}
        </p>
      {{/if}}

      <p class="biscuit-sync__polling">
        <span data-biscuit-polling={{this.polling}}>{{this.pollingText}}</span>
        <button type="button" class="biscuit-button" {{on "click" this.refresh}}>Refresh</button>
      </p>
    </section>
  </template>
}
