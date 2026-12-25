import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { json, noContent, problem } from '@harnessed-ts/ember/mock'
import type { Connection } from '@biscuit-ts/core'
import { BiscuitConnect } from '@biscuit-ts/ember'
import { ConnectHarness, focusedName } from 'test-app/tests/harnesses'
import { api, biscuitService, gate, setupApi } from 'test-app/tests/helpers/api'
import { axeViolations } from 'test-app/tests/helpers/axe'
import {
  connection,
  github,
  kiln,
  linear,
  problemOf,
} from 'test-app/tests/helpers/fixtures'

const TOKEN = 'lin_api_SECRETSECRET'

module('<BiscuitConnect>', function (hooks) {
  setupRenderingTest(hooks)
  setupApi(hooks)

  /** The usual server: three connectors and a list of connections that the test can change. */
  async function server(connections: Connection[] = []) {
    const mocked = api()
    await mocked.get('/biscuit/connectors').reply(json({ connectors: [github, linear, kiln] }))
    await mocked.get('/biscuit/connections').reply(() => json({ connections }))
    return mocked
  }

  test('shows a loading state, then each connector with its auth kinds', async function (assert) {
    const hold = gate()
    const mocked = api()
    await mocked.get('/biscuit/connectors').reply(async () => {
      await hold.wait
      return json({ connectors: [github, linear, kiln] })
    })
    await mocked.get('/biscuit/connections').reply(json({ connections: [] }))

    const rendering = render(<template><BiscuitConnect @returnUrl="/settings" /></template>)
    const connect = new ConnectHarness(ember())
    await connect.loadingText.should.equal('Loading connections…')
    hold.open()
    await rendering

    await connect.isLoading.should.be.false()
    await connect.title.should.equal('Connections')
    await connect.connectorNames.should.eql(['GitHub', 'Linear', 'Kiln'])
    await connect.startOptions.should.eql([
      'Connect GitHub as a person',
      'Connect GitHub as a bot or install',
    ])
    await connect.tokenOptions.should.eql(['Connect Linear with a token as a person'])
    await connect.tokenInputType('Linear').should.equal('password')
    await connect.managedNotes.should.eql(['An administrator sets up the bot or install connection.'])
    await connect.notConnectedCount.should.equal(3)
    await connect.notice.should.equal('')
    await connect.failure.should.equal('')
    assert.deepEqual(await axeViolations(), [])
  })

  test('shows an empty state when the server has no connector', async function (assert) {
    const mocked = api()
    await mocked.get('/biscuit/connectors').reply(json({ connectors: [] }))
    await mocked.get('/biscuit/connections').reply(json({ connections: [] }))
    await render(<template><BiscuitConnect @returnUrl="/settings" /></template>)
    const connect = new ConnectHarness(ember())

    await connect.emptyText.should.equal('No connector is set up.')
    await connect.connectorNames.should.eql([])
    assert.deepEqual(await axeViolations(), [])
  })

  test('shows an error state with a retry', async function (assert) {
    let fail = true
    const mocked = api()
    await mocked
      .get('/biscuit/connectors')
      .reply(() =>
        fail
          ? problem(problemOf(401, 'UNAUTHENTICATED', 'Sign in first.') as never)
          : json({ connectors: [github] }),
      )
    await mocked.get('/biscuit/connections').reply(json({ connections: [] }))
    await render(<template><BiscuitConnect @returnUrl="/settings" /></template>)
    const connect = new ConnectHarness(ember())

    await connect.loadError.should.match(/^Could not load the connections\. Sign in first\./)
    assert.deepEqual(await axeViolations(), [])
    fail = false
    await connect.retry()
    await connect.loadError.should.be.null()
    await connect.connectorNames.should.eql(['GitHub'])
  })

  test('shows each connection with its account, kind and status', async function (assert) {
    await server([
      connection(),
      connection({
        id: 'conn-2',
        kind: 'install',
        userId: undefined,
        account: 'acme-org',
        accountLabel: 'Acme (org)',
        status: 'backfill',
      }),
      connection({
        id: 'conn-3',
        connector: 'linear',
        account: 'ana',
        accountLabel: 'Ana Lima',
        status: 'needs-reauth',
      }),
    ])
    await render(<template><BiscuitConnect @returnUrl="/settings" /></template>)
    const connect = new ConnectHarness(ember())

    await connect.accounts.should.eql(['octocat', 'Acme (org)', 'Ana Lima'])
    const person = await connect.connection('octocat')
    await person.kind.should.equal('Person')
    await person.status.should.equal('Live')
    await person.canReconnect.should.be.false()
    await person.canRemove.should.be.true()
    const bot = await connect.connection('Acme (org)')
    await bot.kind.should.equal('Bot or install')
    await bot.status.should.equal('Backfill')
    const expired = await connect.connection('Ana Lima')
    await expired.status.should.equal('Needs reconnect')
    await expired.canReconnect.should.be.true()
    await connect.notConnectedCount.should.equal(1)
    assert.deepEqual(await axeViolations(), [])
  })

  test('Connect starts OAuth and sends the browser to the returned URL', async function (assert) {
    const mocked = await server()
    const start = mocked
      .post('/biscuit/connections/:connector/start')
      .reply(({ params }) => json({ url: `https://${params.connector}.example.test/authorize?state=s1` }))
    await start
    const visited: string[] = []
    const navigate = (url: string) => visited.push(url)
    await render(
      <template><BiscuitConnect @returnUrl="/settings" @navigate={{navigate}} /></template>,
    )
    const connect = new ConnectHarness(ember())

    await connect.connect('GitHub', 'person')
    assert.deepEqual(visited, ['https://github.example.test/authorize?state=s1'])
    assert.deepEqual(mocked.lastCall('POST /biscuit/connections/:connector/start')?.body, {
      kind: 'user',
    })
    await connect.notice.should.equal('Opening GitHub…')

    await connect.connect('GitHub', 'bot or install')
    assert.deepEqual(mocked.lastCall('POST /biscuit/connections/:connector/start')?.body, {
      kind: 'install',
    })
    assert.strictEqual(visited.length, 2)
  })

  test('the navigation of the service is the default, and it is injectable', async function (assert) {
    const mocked = await server()
    await mocked
      .post('/biscuit/connections/github/start')
      .reply(json({ url: 'https://github.example.test/authorize' }))
    const visited: string[] = []
    biscuitService().configure({ baseUrl: '/biscuit', navigate: url => visited.push(url) })
    await render(<template><BiscuitConnect @returnUrl="/settings" /></template>)
    const connect = new ConnectHarness(ember())

    await connect.connect('GitHub')
    assert.deepEqual(visited, ['https://github.example.test/authorize'])
  })

  test('the buttons are disabled while a start is in flight', async function (assert) {
    const hold = gate()
    const mocked = await server()
    await mocked.post('/biscuit/connections/github/start').reply(async () => {
      await hold.wait
      return json({ url: 'https://github.example.test/authorize' })
    })
    const visited: string[] = []
    const navigate = (url: string) => visited.push(url)
    await render(
      <template><BiscuitConnect @returnUrl="/settings" @navigate={{navigate}} /></template>,
    )
    const connect = new ConnectHarness(ember())

    const clicking = connect.connect('GitHub')
    await connect.canConnect('GitHub').should.be.false()
    await connect.canConnect('GitHub', 'bot or install').should.be.false()
    hold.open()
    await clicking
    await connect.canConnect('GitHub').should.be.true()
    assert.strictEqual(visited.length, 1)
  })

  test('a failed start shows the error and sends the browser nowhere', async function (assert) {
    const mocked = await server()
    await mocked
      .post('/biscuit/connections/github/start')
      .reply(problem(problemOf(403, 'FORBIDDEN', 'You cannot manage this connector.') as never))
    const visited: string[] = []
    const navigate = (url: string) => visited.push(url)
    await render(
      <template><BiscuitConnect @returnUrl="/settings" @navigate={{navigate}} /></template>,
    )
    const connect = new ConnectHarness(ember())

    await connect.connect('GitHub')
    await connect.failure.should.equal(
      'Could not start the GitHub connection. You cannot manage this connector.',
    )
    assert.deepEqual(visited, [])
    assert.deepEqual(await axeViolations(), [])
  })

  test('a start URL that is not http or https is refused', async function (assert) {
    const mocked = await server()
    await mocked
      .post('/biscuit/connections/github/start')
      .reply(json({ url: 'javascript:alert(1)' }))
    const visited: string[] = []
    const navigate = (url: string) => visited.push(url)
    await render(
      <template><BiscuitConnect @returnUrl="/settings" @navigate={{navigate}} /></template>,
    )
    const connect = new ConnectHarness(ember())

    await connect.connect('GitHub')
    assert.deepEqual(visited, [])
    await connect.failure.should.match(/The server sent no valid address\.$/)
  })

  test('the return from the OAuth callback with a connection id shows the new connection', async function (assert) {
    await server([connection()])
    const connected: string[] = []
    const onConnected = (id: string, connector: string) => connected.push(`${connector}:${id}`)
    await render(
      <template>
        <BiscuitConnect
          @returnUrl="https://app.example.test/settings?connector=github&connection=conn-1"
          @onConnected={{onConnected}}
        />
      </template>,
    )
    const connect = new ConnectHarness(ember())

    await connect.notice.should.equal('GitHub is connected.')
    await connect.failure.should.equal('')
    await connect.accounts.should.eql(['octocat'])
    assert.deepEqual(connected, ['github:conn-1'])
  })

  test('the return from the OAuth callback with an error code shows a fixed message', async function (assert) {
    await server()
    await render(
      <template>
        <BiscuitConnect @returnUrl="/settings?connector=github&error=session_mismatch" />
      </template>,
    )
    const connect = new ConnectHarness(ember())

    await connect.failure.should.equal(
      'GitHub is not connected. The sign-in came back to a different browser session. Start the connection again.',
    )
    await connect.notice.should.equal('')
    assert.deepEqual(await axeViolations(), [])
  })

  test('text of the return URL is never shown', async function () {
    await server()
    await render(
      <template>
        <BiscuitConnect
          @returnUrl="/settings?connector=%3Cb%3Eevil%3C%2Fb%3E&error=%3Cimg%20src%3Dx%3E"
        />
      </template>,
    )
    const connect = new ConnectHarness(ember())

    await connect.failure.should.equal(
      'The service is not connected. The connection did not complete.',
    )
  })

  test('a pasted token makes a connection, and the token is not kept', async function (assert) {
    const connections: Connection[] = []
    const mocked = await server(connections)
    await mocked.post('/biscuit/connections/linear/token').reply(() => {
      const made = connection({
        id: 'conn-9',
        connector: 'linear',
        account: 'ana',
        accountLabel: 'Ana Lima',
      })
      connections.push(made)
      return json({ connection: made }, { status: 201 })
    })
    const connected: string[] = []
    const onConnected = (id: string, connector: string) => connected.push(`${connector}:${id}`)
    await render(
      <template><BiscuitConnect @returnUrl="/settings" @onConnected={{onConnected}} /></template>,
    )
    const connect = new ConnectHarness(ember())

    await connect.fillToken('Linear', TOKEN)
    await connect.submitToken('Linear')

    assert.deepEqual(mocked.lastCall('POST /biscuit/connections/linear/token')?.body, {
      token: TOKEN,
      kind: 'user',
    })
    await connect.notice.should.equal('Linear is connected as Ana Lima.')
    await connect.accounts.should.eql(['Ana Lima'])
    await connect.tokenValue('Linear').should.equal('')
    assert.deepEqual(connected, ['linear:conn-9'])
    assert.strictEqual(focusedName(), 'Linear is connected as Ana Lima.', 'the focus is on the notice')
    assert.deepEqual(await axeViolations(), [])
  })

  test('an empty token sends no request', async function (assert) {
    const mocked = await server()
    await render(<template><BiscuitConnect @returnUrl="/settings" /></template>)
    const connect = new ConnectHarness(ember())

    await connect.submitToken('Linear')
    await connect.failure.should.equal('Enter a token.')
    assert.strictEqual(mocked.calls('POST /biscuit/connections/linear/token').length, 0)
  })

  test('a refused token shows the error without the token', async function () {
    const mocked = await server()
    await mocked
      .post('/biscuit/connections/linear/token')
      .reply(
        problem(
          problemOf(400, 'INVALID_INPUT', `The service refused the token ${TOKEN}.`) as never,
        ),
      )
    await render(<template><BiscuitConnect @returnUrl="/settings" /></template>)
    const connect = new ConnectHarness(ember())

    await connect.fillToken('Linear', TOKEN)
    await connect.submitToken('Linear')
    await connect.failure.should.equal(
      'Could not connect Linear. The service refused the token [redacted].',
    )
    await connect.connectionCount.should.equal(0)
  })

  test('Remove asks first, and Cancel removes nothing', async function (assert) {
    const mocked = await server([connection()])
    await render(<template><BiscuitConnect @returnUrl="/settings" /></template>)
    const connect = new ConnectHarness(ember())
    const row = await connect.connection('octocat')

    await row.isConfirming.should.be.false()
    await row.remove()
    await row.isConfirming.should.be.true()
    await row.confirmText.should.match(/^Remove octocat\? The sync stops and the stored grant is deleted\./)
    assert.strictEqual(focusedName(), 'Cancel', 'the focus is on the safe choice')
    assert.deepEqual(await axeViolations(), [])

    await row.cancelRemove()
    await row.isConfirming.should.be.false()
    assert.strictEqual(focusedName(), 'Remove octocat', 'the focus is back on Remove')
    assert.strictEqual(mocked.calls('DELETE /biscuit/connections/:id').length, 0)
    await connect.accounts.should.eql(['octocat'])
  })

  test('the confirm step removes the connection', async function (assert) {
    const connections = [connection(), connection({ id: 'conn-2', account: 'hubot', accountLabel: 'hubot' })]
    const mocked = await server(connections)
    await mocked.delete('/biscuit/connections/:id').reply(({ params }) => {
      connections.splice(
        connections.findIndex(item => item.id === params.id),
        1,
      )
      return noContent()
    })
    const removed: string[] = []
    const onRemoved = (item: Connection) => removed.push(item.id)
    await render(
      <template><BiscuitConnect @returnUrl="/settings" @onRemoved={{onRemoved}} /></template>,
    )
    const connect = new ConnectHarness(ember())

    const row = await connect.connection('octocat')
    await row.remove()
    await row.confirmRemove()

    await connect.accounts.should.eql(['hubot'])
    await connect.notice.should.equal('Removed octocat.')
    assert.deepEqual(removed, ['conn-1'])
    assert.strictEqual(mocked.calls('DELETE /biscuit/connections/:id').length, 1)
    assert.strictEqual(focusedName(), 'Removed octocat.', 'the focus is on the notice')
  })

  test('a failed remove keeps the connection and shows the error', async function () {
    const mocked = await server([connection()])
    await mocked
      .delete('/biscuit/connections/:id')
      .reply(problem(problemOf(403, 'FORBIDDEN', 'Only an administrator can remove it.') as never))
    await render(<template><BiscuitConnect @returnUrl="/settings" /></template>)
    const connect = new ConnectHarness(ember())

    const row = await connect.connection('octocat')
    await row.remove()
    await row.confirmRemove()
    await connect.failure.should.equal(
      'Could not remove octocat. Only an administrator can remove it.',
    )
    await connect.accounts.should.eql(['octocat'])
  })

  /**
   * A second person signs in while a request of the first one runs: the second person has only
   * the connection of Bo.
   */
  async function signInAsBo(connect: ConnectHarness, connections: Connection[]) {
    const mine = connection({ id: 'conn-b', account: 'bo', accountLabel: 'Bo' })
    connections.splice(0, connections.length, mine)
    biscuitService().configure({ baseUrl: '/biscuit' })
    await connect.accounts.should.eql(['Bo'])
  }

  async function showsOnlyBo(connect: ConnectHarness) {
    await connect.accounts.should.eql(['Bo'])
    await connect.notice.should.equal('')
    await connect.failure.should.equal('')
    await connect.canConnect('GitHub').should.be.true()
  }

  const late = connection({ id: 'conn-9', connector: 'linear', account: 'ana', accountLabel: 'Ana' })
  const refused = problemOf(400, 'INVALID_INPUT', 'The service refused the token of Ana.')

  for (const [name, answer] of [
    ['an answer', () => json({ connection: late }, { status: 201 })],
    ['an error', () => problem(refused as never)],
  ] as const) {
    test(`a new client shows nothing of a token of the last one: ${name}`, async function (assert) {
      const hold = gate()
      const connections: Connection[] = []
      const mocked = await server(connections)
      await mocked.post('/biscuit/connections/linear/token').reply(async () => {
        await hold.wait
        return answer()
      })
      const connected: string[] = []
      const onConnected = (id: string) => connected.push(id)
      await render(
        <template><BiscuitConnect @returnUrl="/settings" @onConnected={{onConnected}} /></template>,
      )
      const connect = new ConnectHarness(ember())
      await connect.fillToken('Linear', TOKEN)
      const submitting = connect.submitToken('Linear')
      await connect.canConnect('GitHub').should.be.false()

      await signInAsBo(connect, connections)
      hold.open()
      await submitting
      await showsOnlyBo(connect)
      await connect.tokenValue('Linear').should.equal('')
      assert.deepEqual(connected, [])
    })
  }

  for (const [name, answer] of [
    ['an answer', () => noContent()],
    ['an error', () => problem(problemOf(403, 'FORBIDDEN', 'Ana cannot remove it.') as never)],
  ] as const) {
    test(`a new client shows nothing of a remove of the last one: ${name}`, async function (assert) {
      const hold = gate()
      const connections = [connection()]
      const mocked = await server(connections)
      await mocked.delete('/biscuit/connections/:id').reply(async () => {
        await hold.wait
        return answer()
      })
      const removed: string[] = []
      const onRemoved = (item: Connection) => removed.push(item.id)
      await render(
        <template><BiscuitConnect @returnUrl="/settings" @onRemoved={{onRemoved}} /></template>,
      )
      const connect = new ConnectHarness(ember())
      const row = await connect.connection('octocat')
      await row.remove()
      const removing = row.confirmRemove()
      await connect.canConnect('GitHub').should.be.false()

      await signInAsBo(connect, connections)
      hold.open()
      await removing
      await showsOnlyBo(connect)
      assert.deepEqual(removed, [])
    })
  }

  test('Reconnect starts the flow again for a connection that needs it', async function (assert) {
    const mocked = await server([
      connection({ id: 'conn-2', kind: 'install', account: 'acme-org', accountLabel: 'Acme', status: 'needs-reauth' }),
      connection({ id: 'conn-3', connector: 'linear', account: 'ana', accountLabel: 'Ana Lima', status: 'needs-reauth' }),
    ])
    await mocked
      .post('/biscuit/connections/github/start')
      .reply(json({ url: 'https://github.example.test/install' }))
    const visited: string[] = []
    const navigate = (url: string) => visited.push(url)
    await render(
      <template><BiscuitConnect @returnUrl="/settings" @navigate={{navigate}} /></template>,
    )
    const connect = new ConnectHarness(ember())

    await (await connect.connection('Acme')).reconnect()
    assert.deepEqual(visited, ['https://github.example.test/install'])
    assert.deepEqual(mocked.lastCall('POST /biscuit/connections/github/start')?.body, {
      kind: 'install',
    })

    // A token connector has no redirect: the person pastes a new token.
    await (await connect.connection('Ana Lima')).reconnect()
    await settled()
    await connect.notice.should.equal('Paste a new token for Linear.')
    assert.strictEqual(visited.length, 1)
  })

  test('@connectors limits the list, and the blocks replace the texts', async function () {
    await server()
    const only = ['linear']
    await render(
      <template>
        <BiscuitConnect @returnUrl="/settings" @connectors={{only}} class="settings-panel">
          <:title>Team tools</:title>
        </BiscuitConnect>
      </template>,
    )
    const connect = new ConnectHarness(ember())

    await connect.title.should.equal('Team tools')
    await connect.connectorNames.should.eql(['Linear'])
  })
})
