// <BiscuitApprovals />: the list of the writes that wait for a person.
import Component from '@glimmer/component'
import type { Approval } from '@biscuit-ts/core'
import { approvals, type ApprovalsResource } from '../resources.ts'
import { BiscuitApprovalCard } from './approval-card.gts'
import { LoadError } from '../load-error.gts'

export interface BiscuitApprovalsSignature {
  Element: HTMLElement
  Args: {
    /** Default `pending`. `all`: each state. */
    state?: Approval['state'] | 'all'
    onDecided?: (approval: Approval) => void
  }
  Blocks: {
    /** Replaces the heading text. */
    title: []
    /** Replaces the card of one approval. */
    card: [approval: Approval]
    empty: []
  }
}

let uid = 0

export class BiscuitApprovals extends Component<BiscuitApprovalsSignature> {
  readonly id = `biscuit-approvals-${++uid}`

  readonly list: ApprovalsResource = approvals(this, () => {
    const state = this.args.state ?? 'pending'
    return state === 'all' ? {} : { state }
  })

  get isFirstLoad(): boolean {
    return this.list.isLoading && this.list.approvals.length === 0
  }

  reload = (): void => {
    void this.list.reload()
  }

  <template>
    <section
      class="biscuit biscuit-approvals"
      aria-labelledby="{{this.id}}-title"
      aria-busy={{if this.list.isLoading "true" "false"}}
      data-biscuit-approvals
      ...attributes
    >
      <h2 class="biscuit-approvals__title" id="{{this.id}}-title">
        {{#if (has-block "title")}}{{yield to="title"}}{{else}}Approvals{{/if}}
      </h2>

      {{#if this.list.error}}
        <LoadError @text="Could not load the approvals." @error={{this.list.error}} @onRetry={{this.reload}} />
      {{else if this.isFirstLoad}}
        <p class="biscuit-state biscuit-state--loading" data-biscuit-loading>Loading approvals…</p>
      {{else if this.list.approvals.length}}
        <ul class="biscuit-approvals__list">
          {{#each this.list.approvals key="id" as |approval|}}
            <li class="biscuit-approvals__item">
              {{#if (has-block "card")}}
                {{yield approval to="card"}}
              {{else}}
                <BiscuitApprovalCard @approval={{approval}} @onDecided={{@onDecided}} />
              {{/if}}
            </li>
          {{/each}}
        </ul>
      {{else}}
        <p class="biscuit-state biscuit-state--empty" data-biscuit-empty>
          {{#if (has-block "empty")}}{{yield to="empty"}}{{else}}No write waits for approval.{{/if}}
        </p>
      {{/if}}
    </section>
  </template>
}
