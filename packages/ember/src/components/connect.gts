// <BiscuitConnect />: the connect flow (FR-6). It lists each connector with its auth kinds,
// starts OAuth, takes a pasted token, and shows each connection with Reconnect and Remove.
import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { tracked } from '@glimmer/tracking'
import { service } from '@ember/service'
import { on } from '@ember/modifier'
import { fn } from '@ember/helper'
import { waitForPromise } from '@ember/test-waiters'
import type { Connection, ConnectionKind } from '@biscuit-ts/core'
import type { ConnectorAuthSummary, ConnectorSummary } from '@biscuit-ts/server/client'
import { lifecycleAt } from '@biscuit-ts/worker/lifecycle'
import type BiscuitService from '../services/biscuit.ts'
import { connectReturn, errorText, kindLabel, safeUrl, statusLabel } from '../format.ts'
import { focusWhen } from './focus.ts'
import { LoadError } from '../load-error.gts'

interface AuthView {
  readonly key: string
  readonly auth: ConnectorAuthSummary
  readonly kindLabel: string
  readonly isRedirect: boolean
  readonly isToken: boolean
  readonly inputId: string
  readonly tokenLabel: string
  readonly tokenSubmitLabel: string
  readonly startLabel: string
  readonly isBusy: boolean
}

interface ConnectionView {
  readonly connection: Connection
  readonly label: string
  readonly kindLabel: string
  readonly statusLabel: string
  readonly canReconnect: boolean
  readonly canRemove: boolean
  readonly isConfirming: boolean
  readonly isBusy: boolean
  readonly focusRemove: boolean
  readonly focusCancel: boolean
}

interface ConnectorView {
  readonly connector: ConnectorSummary
  readonly headingId: string
  readonly connections: readonly ConnectionView[]
  readonly auths: readonly AuthView[]
}

export interface BiscuitConnectSignature {
  Element: HTMLElement
  Args: {
    /**
     * The URL that the OAuth callback sent the browser to (`afterConnect`). It holds
     * `connector` and `connection`, or `connector` and `error`. Default: the URL of the page.
     */
    returnUrl?: string | URL
    /** Sends the browser to the service. Default: `navigate` of the `biscuit` service. */
    navigate?: (url: string) => void
    /** Called after a new connection: an OAuth return, or a pasted token. */
    onConnected?: (connectionId: string, connector: string) => void
    onRemoved?: (connection: Connection) => void
    /** Show only these connectors. */
    connectors?: readonly string[]
  }
  Blocks: {
    /** Replaces the heading text. */
    title: []
    loading: []
    /** Shown when the server has no connector. */
    empty: []
  }
}

// The indentation of the next templates gives the same white space in the page as when they
// were in the template of the component below.

/** The question before a connection goes away. */
const ConfirmRemove: TOC<{ Args: { item: ConnectionView; flow: BiscuitConnect } }> = <template>
    <div
                          class="biscuit-confirm"
                          role="group"
                          aria-label="Confirm: remove {{@item.label}}"
                          data-biscuit-confirm
                        >
                          <p class="biscuit-confirm__text">
                            Remove {{@item.label}}? The sync stops and the stored grant is deleted.
                          </p>
                          <button
                            type="button"
                            class="biscuit-button biscuit-button--danger"
                            disabled={{@item.isBusy}}
                            {{on "click" (fn @flow.confirmRemove @item)}}
                          >Yes, remove</button>
                          <button
                            type="button"
                            class="biscuit-button"
                            disabled={{@item.isBusy}}
                            {{focusWhen @item.focusCancel}}
                            {{on "click" (fn @flow.cancelRemove @item.connection)}}
                          >Cancel</button>
                        </div>
</template>

/** The steps that the status of a connection allows. */
const ConnectionActions: TOC<{ Args: { entry: ConnectorView; item: ConnectionView; flow: BiscuitConnect } }> = <template>
    <span class="biscuit-connect__actions">
                          {{#if @item.canReconnect}}
                            <button
                              type="button"
                              class="biscuit-button biscuit-button--primary"
                              aria-label="Reconnect {{@item.label}}"
                              disabled={{@item.isBusy}}
                              {{on "click" (fn @flow.reconnect @entry.connector @item.connection)}}
                            >Reconnect</button>
                          {{/if}}
                          {{#if @item.canRemove}}
                            <button
                              type="button"
                              class="biscuit-button"
                              aria-label="Remove {{@item.label}}"
                              disabled={{@item.isBusy}}
                              {{focusWhen @item.focusRemove}}
                              {{on "click" (fn @flow.askRemove @item.connection)}}
                            >Remove</button>
                          {{/if}}
                        </span>
</template>

/** One connection of a connector. */
const ConnectionItem: TOC<{ Args: { entry: ConnectorView; item: ConnectionView; flow: BiscuitConnect } }> = <template>
    <li
                      class="biscuit-connect__connection"
                      data-biscuit-connection={{@item.connection.id}}
                    >
                      <span class="biscuit-connect__account" data-biscuit-account>{{@item.label}}</span>
                      <span class="biscuit-kind" data-biscuit-kind={{@item.connection.kind}}>{{@item.kindLabel}}</span>
                      <span class="biscuit-status" data-biscuit-status={{@item.connection.status}}>{{@item.statusLabel}}</span>

                      {{#if @item.isConfirming}}
                        <ConfirmRemove @item={{@item}} @flow={{@flow}} />
                      {{else}}
                        <ConnectionActions @entry={{@entry}} @item={{@item}} @flow={{@flow}} />
                      {{/if}}
                    </li>
</template>

/** The form for a pasted token. */
const TokenForm: TOC<{ Args: { entry: ConnectorView; view: AuthView; flow: BiscuitConnect } }> = <template>
    <form
                      class="biscuit-connect__token"
                      aria-label="Connect {{@entry.connector.name}} with a token as a {{@view.kindLabel}}"
                      data-biscuit-token-form={{@view.auth.kind}}
                      {{on "submit" (fn @flow.submitToken @entry.connector @view)}}
                    >
                      <label class="biscuit-label" for={{@view.inputId}}>{{@view.tokenLabel}}</label>
                      <input
                        class="biscuit-input"
                        id={{@view.inputId}}
                        name="token"
                        type="password"
                        autocomplete="off"
                        spellcheck="false"
                        {{focusWhen (@flow.tokenFocus @view)}}
                      />
                      <button
                        type="submit"
                        class="biscuit-button biscuit-button--primary"
                        disabled={{@view.isBusy}}
                      >{{@view.tokenSubmitLabel}}</button>
                    </form>
</template>

/** The ways to connect one connector. */
const Auths: TOC<{ Args: { entry: ConnectorView; flow: BiscuitConnect } }> = <template>
    <div class="biscuit-connect__auths">
                {{#each @entry.auths key="key" as |view|}}
                  {{#if view.isRedirect}}
                    <button
                      type="button"
                      class="biscuit-button biscuit-button--primary"
                      data-biscuit-start={{view.auth.kind}}
                      disabled={{view.isBusy}}
                      {{on "click" (fn @flow.start @entry.connector view.auth.kind)}}
                    >{{view.startLabel}}</button>
                  {{else if view.isToken}}
                    <TokenForm @entry={{@entry}} @view={{view}} @flow={{@flow}} />
                  {{else}}
                    <p class="biscuit-connect__managed" data-biscuit-managed>
                      An administrator sets up the {{view.kindLabel}} connection.
                    </p>
                  {{/if}}
                {{/each}}
              </div>
</template>

/** One connector, with its connections and the ways to connect. */
const ConnectorItem: TOC<{ Args: { entry: ConnectorView; flow: BiscuitConnect } }> = <template>
    <li
              class="biscuit-connect__connector"
              data-biscuit-connector={{@entry.connector.id}}
              aria-labelledby={{@entry.headingId}}
            >
              <h3 class="biscuit-connect__name" id={{@entry.headingId}}>{{@entry.connector.name}}</h3>
              {{#if @entry.connector.description}}
                <p class="biscuit-connect__description">{{@entry.connector.description}}</p>
              {{/if}}

              {{#if @entry.connections.length}}
                <ul class="biscuit-connect__connections" aria-label="{{@entry.connector.name}} connections">
                  {{#each @entry.connections key="connection.id" as |item|}}
                    <ConnectionItem @entry={{@entry}} @item={{item}} @flow={{@flow}} />
                  {{/each}}
                </ul>
              {{else}}
                <p class="biscuit-connect__none" data-biscuit-none>Not connected.</p>
              {{/if}}

              <Auths @entry={{@entry}} @flow={{@flow}} />
            </li>
</template>

/** Each connector of the server. */
const ConnectorList: TOC<{ Args: { flow: BiscuitConnect } }> = <template>
    <ul class="biscuit-connect__connectors">
          {{#each @flow.connectors key="headingId" as |entry|}}
            <ConnectorItem @entry={{entry}} @flow={{@flow}} />
          {{/each}}
        </ul>
</template>

let uid = 0

export class BiscuitConnect extends Component<BiscuitConnectSignature> {
  @service declare biscuit: BiscuitService

  @tracked busy: string | undefined
  @tracked confirming: string | undefined
  @tracked focus: string | undefined
  @tracked ownNotice = ''
  @tracked ownFailure = ''
  /** `true` after the first action: the message of the OAuth return goes away. */
  @tracked acted = false

  readonly id = `biscuit-connect-${++uid}`
  private inFlight = false

  constructor(owner: unknown, args: BiscuitConnectSignature['Args']) {
    super(owner as never, args)
    const returned = this.returned
    if (returned.kind === 'connected' && args.onConnected) {
      const { onConnected } = args
      // After the render: the callback of the host app can change tracked state.
      void waitForPromise(
        Promise.resolve().then(() => onConnected(returned.connectionId, returned.connector)),
      )
    }
  }

  get returned() {
    return connectReturn(this.args.returnUrl ?? globalThis.location?.href)
  }

  get connectorsLoading(): boolean {
    const list = this.biscuit.connectorList
    return list.isLoading && list.value === undefined
  }

  get loadError(): Error | undefined {
    return this.biscuit.connectorList.error ?? this.biscuit.connectionList.error
  }

  get isEmpty(): boolean {
    return this.biscuit.connectorList.value !== undefined && this.connectors.length === 0
  }

  private nameOf(connectorId: string): string | undefined {
    return this.biscuit.connectorList.value?.find(connector => connector.id === connectorId)?.name
  }

  get notice(): string {
    if (this.acted) return this.ownNotice
    const returned = this.returned
    if (returned.kind !== 'connected') return ''
    // The name comes from the server list. Text of the URL is never shown.
    return `${this.nameOf(returned.connector) ?? 'The service'} is connected.`
  }

  get failure(): string {
    if (this.acted) return this.ownFailure
    const returned = this.returned
    if (returned.kind !== 'error') return ''
    return `${this.nameOf(returned.connector) ?? 'The service'} is not connected. ${returned.message}`
  }

  get focusNotice(): boolean {
    return this.focus === 'notice'
  }

  get connectors(): readonly ConnectorView[] {
    const only = this.args.connectors
    const all = this.biscuit.connectorList.value ?? []
    const connections = this.biscuit.connectionList.value ?? []
    return all
      .filter(connector => !only || only.includes(connector.id))
      .map((connector, index) => ({
        connector,
        headingId: `${this.id}-c${index}`,
        connections: connections
          .filter(connection => connection.connector === connector.id)
          .map(connection => this.connectionView(connection)),
        auths: connector.auth.map(auth => this.authView(connector, auth, index)),
      }))
  }

  private connectionView(connection: Connection): ConnectionView {
    const machine = lifecycleAt(connection.status)
    return {
      connection,
      label: connection.accountLabel ?? connection.account,
      kindLabel: kindLabel(connection.kind),
      statusLabel: statusLabel(connection.status),
      // The shared lifecycle machine says which steps a status allows.
      canReconnect: machine.can.reauthorize === true,
      canRemove: machine.can.remove === true,
      isConfirming: this.confirming === connection.id,
      isBusy: this.busy !== undefined,
      focusRemove: this.focus === `remove:${connection.id}`,
      focusCancel: this.focus === `cancel:${connection.id}`,
    }
  }

  private authView(
    connector: ConnectorSummary,
    auth: ConnectorAuthSummary,
    index: number,
  ): AuthView {
    const kind = kindLabel(auth.kind).toLowerCase()
    return {
      key: `${connector.id}:${auth.index}`,
      auth,
      kindLabel: kind,
      isRedirect: auth.flow === 'redirect',
      isToken: auth.flow === 'token',
      inputId: `${this.id}-c${index}-t${auth.index}`,
      tokenLabel: `${connector.name}: ${auth.label ?? 'token'} (${kind})`,
      tokenSubmitLabel: `Connect ${connector.name} with a token (${kind})`,
      startLabel: `Connect ${connector.name} as a ${kind}`,
      isBusy: this.busy !== undefined,
    }
  }

  private begin(key: string): boolean {
    if (this.inFlight) return false
    this.inFlight = true
    this.busy = key
    this.acted = true
    this.ownNotice = ''
    this.ownFailure = ''
    this.focus = undefined
    return true
  }

  private end(): void {
    this.inFlight = false
    this.busy = undefined
  }

  /**
   * True when a new client came after `epoch`. An answer of the last client can be of another
   * person: no text of it shows. The write can be in the list of the new client too, so it loads.
   */
  private isLate(epoch: number): boolean {
    if (epoch === this.biscuit.epoch) return false
    void this.biscuit.connectionList.reload()
    return true
  }

  start = async (connector: ConnectorSummary, kind: ConnectionKind): Promise<void> => {
    if (!this.begin(`start:${connector.id}:${kind}`)) return
    try {
      const { url } = await waitForPromise(
        this.biscuit.client.connections.start(connector.id, { kind }),
      )
      const target = safeUrl(url)
      if (target === undefined) {
        this.ownFailure = `Could not start the ${connector.name} connection. The server sent no valid address.`
        return
      }
      this.ownNotice = `Opening ${connector.name}…`
      if (this.args.navigate) this.args.navigate(target)
      else this.biscuit.navigate(target)
    } catch (error) {
      this.ownFailure = `Could not start the ${connector.name} connection. ${errorText(error)}`
    } finally {
      this.end()
    }
  }

  reconnect = async (connector: ConnectorSummary, connection: Connection): Promise<void> => {
    const auths = connector.auth.filter(auth => auth.kind === connection.kind)
    const token = auths.find(auth => auth.flow === 'token')
    if (auths.some(auth => auth.flow === 'redirect') || !token) {
      await this.start(connector, connection.kind)
      return
    }
    // A token connector: the person pastes a new token in the form.
    this.acted = true
    this.ownFailure = ''
    this.ownNotice = `Paste a new token for ${connector.name}.`
    this.focus = `token:${connector.id}:${token.index}`
  }

  submitToken = async (
    connector: ConnectorSummary,
    view: AuthView,
    event: SubmitEvent,
  ): Promise<void> => {
    event.preventDefault()
    const form = event.target as HTMLFormElement
    const token = String(new FormData(form).get('token') ?? '').trim()
    if (!this.begin(`token:${view.key}`)) return
    const { epoch } = this.biscuit
    try {
      if (token === '') {
        this.ownFailure = 'Enter a token.'
        this.focus = `token:${view.key}`
        return
      }
      const connection = await waitForPromise(
        this.biscuit.client.connections.createWithToken(connector.id, {
          token,
          kind: view.auth.kind,
        }),
      )
      form.reset()
      if (this.isLate(epoch)) return
      const list = this.biscuit.connectionList
      list.patch(all => [...all.filter(old => old.id !== connection.id), connection])
      this.ownNotice = `${connector.name} is connected as ${connection.accountLabel ?? connection.account}.`
      this.focus = 'notice'
      this.args.onConnected?.(connection.id, connector.id)
      void list.reload()
    } catch (error) {
      if (this.isLate(epoch)) {
        form.reset()
        return
      }
      // The token never goes in a message.
      const text = errorText(error).split(token).join('[redacted]')
      this.ownFailure = `Could not connect ${connector.name}. ${text}`
    } finally {
      this.end()
    }
  }

  askRemove = (connection: Connection): void => {
    if (this.inFlight) return
    this.confirming = connection.id
    this.focus = `cancel:${connection.id}`
  }

  cancelRemove = (connection: Connection): void => {
    this.confirming = undefined
    this.focus = `remove:${connection.id}`
  }

  confirmRemove = async (view: ConnectionView): Promise<void> => {
    const { connection } = view
    if (!this.begin(`remove:${connection.id}`)) return
    const { epoch } = this.biscuit
    try {
      await waitForPromise(this.biscuit.client.connections.remove(connection.id))
      this.confirming = undefined
      if (this.isLate(epoch)) return
      const list = this.biscuit.connectionList
      list.patch(all => all.filter(old => old.id !== connection.id))
      this.ownNotice = `Removed ${view.label}.`
      this.focus = 'notice'
      this.args.onRemoved?.(connection)
      void list.reload()
    } catch (error) {
      if (this.isLate(epoch)) {
        this.confirming = undefined
        return
      }
      this.ownFailure = `Could not remove ${view.label}. ${errorText(error)}`
    } finally {
      this.end()
    }
  }

  retry = (): void => {
    void this.biscuit.connectorList.reload()
    void this.biscuit.connectionList.reload()
  }

  tokenFocus = (view: AuthView): boolean => this.focus === `token:${view.key}`

  <template>
    <section
      class="biscuit biscuit-connect"
      aria-labelledby="{{this.id}}-title"
      aria-busy={{if this.connectorsLoading "true" "false"}}
      data-biscuit-connect
      ...attributes
    >
      <h2 class="biscuit-connect__title" id="{{this.id}}-title">
        {{#if (has-block "title")}}{{yield to="title"}}{{else}}Connections{{/if}}
      </h2>

      <p
        class="biscuit-notice"
        role="status"
        aria-live="polite"
        tabindex="-1"
        data-biscuit-notice
        {{focusWhen this.focusNotice}}
      >{{this.notice}}</p>
      <p class="biscuit-error" role="alert" data-biscuit-failure>{{this.failure}}</p>

      {{#if this.connectorsLoading}}
        <p class="biscuit-state biscuit-state--loading" data-biscuit-loading>
          {{#if (has-block "loading")}}{{yield to="loading"}}{{else}}Loading connections…{{/if}}
        </p>
      {{else if this.loadError}}
        <LoadError @text="Could not load the connections." @error={{this.loadError}} @onRetry={{this.retry}} />
      {{else if this.isEmpty}}
        <p class="biscuit-state biscuit-state--empty" data-biscuit-empty>
          {{#if (has-block "empty")}}{{yield to="empty"}}{{else}}No connector is set up.{{/if}}
        </p>
      {{else}}
        <ConnectorList @flow={{this}} />
      {{/if}}
    </section>
  </template>
}
