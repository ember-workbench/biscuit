import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { json, problem } from '@harnessed-ts/ember/mock'
import type { Approval } from '@biscuit-ts/core'
import { BiscuitApprovalCard, BiscuitApprovals } from '@biscuit-ts/ember'
import { ApprovalCardHarness, ApprovalsHarness, focusedName } from 'test-app/tests/harnesses'
import { api, biscuitService, gate, setupApi } from 'test-app/tests/helpers/api'
import { axeViolations } from 'test-app/tests/helpers/axe'
import {
  actionMeta,
  approval,
  connection,
  problemOf,
} from 'test-app/tests/helpers/fixtures'

const XSS = '<img src=x onerror="window.__biscuitXss = true"><script>window.__biscuitXss = true</script>'
const flag = () => (window as unknown as { __biscuitXss?: boolean }).__biscuitXss

module('<BiscuitApprovalCard>', function (hooks) {
  setupRenderingTest(hooks)
  setupApi(hooks)
  hooks.beforeEach(() => {
    delete (window as unknown as { __biscuitXss?: boolean }).__biscuitXss
  })

  /** The usual server: the meta of the action and the connections of the tenant. */
  async function server(meta = actionMeta(), connections = [connection()]) {
    const mocked = api()
    await mocked.get('/biscuit/actions/:name').reply(json({ action: meta }))
    await mocked.get('/biscuit/connections').reply(json({ connections }))
    return mocked
  }

  test('shows what will run, as whom, with which input, and who asked', async function (assert) {
    await server()
    const pending = approval()
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.title.should.equal('Comment on an issue')
    await card.action.should.equal('github.issues.comment')
    await card.description.should.equal('Adds a comment to an issue or a pull request.')
    await card.risk.should.equal('public')
    await card.riskLabel.should.equal('◉ Risk: Public')
    await card.warning.should.equal('Warning: Other people will see the result of this action.')
    await card.runsAs.should.equal('octocat (Person, github)')
    await card.runsAsKind.should.equal('user')
    await card.askedBy.should.equal('Agent triage-agent, for user u1')
    await card.note.should.equal('The policy asks a person for each public write.')
    await card.fieldNames.should.eql(['repo', 'issue', 'body'])
    await card.field('repo').should.equal('acme/app')
    await card.field('issue').should.equal('42')
    await card.field('body').should.equal('Thanks. The fix is in the next release.')
    await card.realText.should.equal(
      'Approve runs this action for real in github as octocat. It is not a preview.',
    )
    await card.state.should.equal('pending')
    await card.canApprove.should.be.true()
    await card.canReject.should.be.true()
    await card.statusText.should.equal('')
    await card.statusRole.should.equal('status')
    assert.deepEqual(await axeViolations(), [])
  })

  test('a destructive action has its own label and warning', async function (assert) {
    await server(
      actionMeta({
        name: 'github.repos.delete',
        title: 'Delete a repo',
        description: 'Deletes a repository.',
        risk: 'destructive',
      }),
    )
    const pending = approval({
      action: 'github.repos.delete',
      risk: 'destructive',
      input: { repo: 'acme/app' },
    })
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.risk.should.equal('destructive')
    await card.riskLabel.should.equal('⚠ Risk: Destructive')
    await card.warning.should.equal('Warning: This action deletes data or cannot be undone.')
    assert.deepEqual(await axeViolations(), [])
  })

  test('a plain write has a label and no warning', async function () {
    await server(actionMeta({ risk: 'write' }))
    const pending = approval({ risk: 'write' })
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.riskLabel.should.equal('Risk: Write')
    await card.warning.should.be.null()
  })

  test('it says when the action runs as a bot or an install', async function () {
    await server(actionMeta(), [
      connection({ id: 'conn-bot', kind: 'install', account: 'acme-org', accountLabel: 'Acme bot' }),
    ])
    const pending = approval({ connectionId: 'conn-bot', caller: { tenant: 'acme', agent: 'nightly' } })
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.runsAs.should.equal('Acme bot (Bot or install, github)')
    await card.runsAsKind.should.equal('install')
    await card.askedBy.should.equal('Agent nightly')
    await card.realText.should.equal(
      'Approve runs this action for real in github as Acme bot. It is not a preview.',
    )
  })

  test('it still shows the write when the meta and the connection are not known', async function () {
    const mocked = api()
    await mocked
      .get('/biscuit/actions/:name')
      .reply(problem(problemOf(404, 'NOT_FOUND', 'No such action.') as never))
    await mocked.get('/biscuit/connections').reply(json({ connections: [] }))
    const pending = approval({ input: undefined, caller: { tenant: 'acme' }, reason: undefined })
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.title.should.equal('github.issues.comment')
    await card.description.should.be.null()
    await card.runsAs.should.equal('Connection conn-1 (details not loaded)')
    await card.runsAsKind.should.equal('unknown')
    await card.askedBy.should.equal('Not known')
    await card.note.should.be.null()
    await card.hasNoInput.should.be.true()
    await card.realText.should.equal('Approve runs this action for real. It is not a preview.')
  })

  test('markup in agent or service text is shown as text, never as HTML', async function (assert) {
    await server(actionMeta({ title: `Comment ${XSS}`, description: XSS }))
    const pending = approval({
      input: { body: XSS, nested: { html: XSS } },
      reason: XSS,
      caller: { tenant: 'acme', agent: XSS },
    })
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.field('body').should.equal(XSS)
    await card.field('nested').should.include('<img src=x onerror=')
    await card.title.should.equal(`Comment ${XSS}`)
    await card.description.should.equal(XSS)
    await card.note.should.equal(XSS)
    await card.askedBy.should.equal(`Agent ${XSS}`)
    await card.markupCount.should.equal(0)
    await settled()
    assert.strictEqual(flag(), undefined, 'no handler of the markup ran')
  })

  test('markup in the result and in the error of an action is shown as text', async function (assert) {
    await server()
    const done = approval({ state: 'approved', result: { html: XSS }, decidedBy: XSS })
    const failed = approval({ id: 'apr-2', state: 'failed', error: XSS })
    await render(
      <template>
        <BiscuitApprovalCard @approval={{done}} />
        <BiscuitApprovalCard @approval={{failed}} />
      </template>,
    )
    const cards = new ApprovalCardHarness(ember())

    await cards.nth(0).resultText.should.include(XSS)
    await cards.nth(0).decidedBy.should.equal(`Decided by ${XSS}.`)
    await cards.nth(1).outcomeError.should.equal(`Error: ${XSS}`)
    await cards.nth(0).markupCount.should.equal(0)
    await cards.nth(1).markupCount.should.equal(0)
    assert.strictEqual(flag(), undefined, 'no handler of the markup ran')
  })

  test('a long value is collapsed, and a nested value is readable', async function (assert) {
    await server()
    const long = 'Line of a long comment. '.repeat(40).trim()
    const pending = approval({
      input: { body: long, labels: ['bug', 'p1'], options: { notify: true, count: 2 } },
    })
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.previewOf('body').should.equal(`${long.slice(0, 240)}…`)
    await card.showsFull('body').should.be.false()
    await card.previewOf('labels').should.be.null()
    await card.field('labels').should.equal('[\n  "bug",\n  "p1"\n]')
    await card.field('options').should.equal('{\n  "notify": true,\n  "count": 2\n}')
    assert.deepEqual(await axeViolations(), [])

    await card.expand('body')
    await card.showsFull('body').should.be.true()
    await card.fullText('body').should.equal(long)
  })

  test('Approve runs the write and shows the outcome', async function (assert) {
    const mocked = await server()
    const pending = approval()
    await mocked.post('/biscuit/approvals/:id/approve').reply(() =>
      json({
        approval: {
          ...pending,
          state: 'approved',
          decidedAt: '2026-12-11T10:01:00.000Z',
          decidedBy: 'u9',
          result: { id: 991, url: 'https://github.com/acme/app/issues/42#issuecomment-991' },
        },
      }),
    )
    const decided: Approval[] = []
    const onDecided = (next: Approval) => decided.push(next)
    await render(
      <template><BiscuitApprovalCard @approval={{pending}} @onDecided={{onDecided}} /></template>,
    )
    const card = new ApprovalCardHarness(ember())

    await card.approve()

    assert.strictEqual(mocked.calls('POST /biscuit/approvals/:id/approve').length, 1)
    assert.strictEqual(mocked.lastCall('POST /biscuit/approvals/:id/approve')?.params.id, 'apr-1')
    await card.state.should.equal('approved')
    await card.statusText.should.equal('Approved. The action ran.')
    await card.outcome.should.equal('approved')
    await card.decidedBy.should.equal('Decided by u9.')
    await card.resultText.should.include('991')
    await card.hasButtons.should.be.false()
    await card.realText.should.be.null()
    await card.error.should.equal('')
    assert.deepEqual(decided.map(next => next.state), ['approved'])
    assert.strictEqual(focusedName(), 'approved', 'the focus is on the outcome')
    assert.deepEqual(await axeViolations(), [])
  })

  test('an approved action that fails shows the error of the action', async function (assert) {
    const mocked = await server()
    const pending = approval()
    await mocked.post('/biscuit/approvals/:id/approve').reply(
      json({
        approval: { ...pending, state: 'failed', error: 'The service answered 422: the issue is locked.' },
      }),
    )
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.approve()
    await card.state.should.equal('failed')
    await card.statusText.should.equal('Approved, but the action failed.')
    await card.outcomeError.should.equal('Error: The service answered 422: the issue is locked.')
    await card.hasButtons.should.be.false()
    assert.deepEqual(await axeViolations(), [])
  })

  test('Reject sends the optional reason', async function (assert) {
    const mocked = await server()
    const pending = approval()
    await mocked
      .post('/biscuit/approvals/:id/reject')
      .reply(({ body }) =>
        json({
          approval: {
            ...pending,
            state: 'rejected',
            reason: (body as { reason?: string } | null)?.reason ?? pending.reason,
          },
        }),
      )
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.fillReason('  Wrong issue.  ')
    await card.reject()

    assert.deepEqual(mocked.lastCall('POST /biscuit/approvals/:id/reject')?.body, {
      reason: 'Wrong issue.',
    })
    await card.state.should.equal('rejected')
    await card.statusText.should.equal('Rejected. The action did not run.')
    await card.note.should.equal('Wrong issue.')
    await card.hasButtons.should.be.false()
    assert.strictEqual(mocked.calls('POST /biscuit/approvals/:id/approve').length, 0)
  })

  test('Reject with no reason sends none', async function (assert) {
    const mocked = await server()
    const pending = approval()
    await mocked
      .post('/biscuit/approvals/:id/reject')
      .reply(json({ approval: { ...pending, state: 'rejected' } }))
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.reject()
    assert.deepEqual(mocked.lastCall('POST /biscuit/approvals/:id/reject')?.body, {})
    await card.state.should.equal('rejected')
  })

  test('the buttons are disabled in flight, and a double click sends one request', async function (assert) {
    const hold = gate()
    const mocked = await server()
    const pending = approval()
    await mocked.post('/biscuit/approvals/:id/approve').reply(async () => {
      await hold.wait
      return json({ approval: { ...pending, state: 'approved' } })
    })
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    const clicking = card.approveTwice()
    await card.canApprove.should.be.false()
    await card.canReject.should.be.false()
    await card.statusText.should.equal('The action runs…')
    hold.open()
    await clicking

    await card.state.should.equal('approved')
    assert.strictEqual(
      mocked.calls('POST /biscuit/approvals/:id/approve').length,
      1,
      'the action ran one time',
    )
  })

  test('an approve with no clear answer does not say that the action did not run', async function () {
    const pending = approval()
    const mocked = await server()
    let answer = problemOf(502, 'UPSTREAM', 'The proxy stopped.')
    await mocked.post('/biscuit/approvals/:id/approve').reply(() => problem(answer as never))
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())
    const text = 'Could not approve. The action can have run: check it before you try again.'

    await card.approve()
    await card.error.should.equal(`${text} The proxy stopped.`)
    answer = problemOf(403, 'REFUSED', 'The approval was decided already.')
    await card.approve()
    await card.error.should.equal(`${text} The approval was decided already.`)
  })

  test('an error of the API is shown, and the person can try again', async function (assert) {
    let allowed = false
    const mocked = await server()
    const pending = approval()
    await mocked
      .post('/biscuit/approvals/:id/approve')
      .reply(() =>
        allowed
          ? json({ approval: { ...pending, state: 'approved' } })
          : problem(problemOf(403, 'FORBIDDEN', 'You cannot approve this write.') as never),
      )
    await render(<template><BiscuitApprovalCard @approval={{pending}} /></template>)
    const card = new ApprovalCardHarness(ember())

    await card.approve()
    await card.error.should.equal(
      'Could not approve. The action did not run. You cannot approve this write.',
    )
    await card.state.should.equal('pending')
    await card.canApprove.should.be.true()
    await card.canReject.should.be.true()
    assert.deepEqual(await axeViolations(), [])

    allowed = true
    await card.approve()
    await card.error.should.equal('')
    await card.state.should.equal('approved')
  })

  test('a decided approval shows its outcome and no buttons', async function (assert) {
    await server()
    const approved = approval({ state: 'approved', result: 'ok' })
    const rejected = approval({ id: 'apr-2', state: 'rejected', reason: 'Not now.' })
    const expired = approval({ id: 'apr-3', state: 'expired' })
    await render(
      <template>
        <BiscuitApprovalCard @approval={{approved}} />
        <BiscuitApprovalCard @approval={{rejected}} />
        <BiscuitApprovalCard @approval={{expired}} />
      </template>,
    )
    const cards = new ApprovalCardHarness(ember())

    await cards.count().should.equal(3)
    await cards.nth(0).statusText.should.equal('Approved. The action ran.')
    await cards.nth(0).resultText.should.include('ok')
    await cards.nth(1).statusText.should.equal('Rejected. The action did not run.')
    await cards.nth(1).note.should.equal('Not now.')
    await cards.nth(2).statusText.should.equal('Expired. The action did not run.')
    for (const index of [0, 1, 2]) await cards.nth(index).hasButtons.should.be.false()
    assert.strictEqual(focusedName(), '', 'a card that was decided before takes no focus')
    assert.deepEqual(await axeViolations(), [])
  })

  test('@action and @connection replace the lookups', async function (assert) {
    const mocked = api()
    const pending = approval()
    const meta = actionMeta({ title: 'Post a comment' })
    const bot = connection({ kind: 'install', accountLabel: 'Acme bot' })
    await render(
      <template>
        <BiscuitApprovalCard @approval={{pending}} @action={{meta}} @connection={{bot}} class="mine">
          <:title as |shown|>Write {{shown.id}}</:title>
        </BiscuitApprovalCard>
      </template>,
    )
    const card = new ApprovalCardHarness(ember())

    await card.title.should.equal('Write apr-1')
    await card.runsAs.should.equal('Acme bot (Bot or install, github)')
    assert.strictEqual(mocked.calls().length, 0, 'no request')
  })
})

module('<BiscuitApprovals>', function (hooks) {
  setupRenderingTest(hooks)
  setupApi(hooks)

  async function server(list: Approval[] | (() => Approval[])) {
    const mocked = api()
    await mocked
      .get('/biscuit/approvals')
      .reply(() => json({ approvals: list instanceof Function ? list() : list }))
    await mocked.get('/biscuit/actions/:name').reply(json({ action: actionMeta() }))
    await mocked.get('/biscuit/connections').reply(json({ connections: [connection()] }))
    return mocked
  }

  test('shows a loading state, then the pending approvals', async function (assert) {
    const hold = gate()
    const mocked = api()
    await mocked.get('/biscuit/approvals').reply(async () => {
      await hold.wait
      return json({ approvals: [approval(), approval({ id: 'apr-2', risk: 'destructive' })] })
    })
    await mocked.get('/biscuit/actions/:name').reply(json({ action: actionMeta() }))
    await mocked.get('/biscuit/connections').reply(json({ connections: [connection()] }))

    const rendering = render(<template><BiscuitApprovals /></template>)
    const list = new ApprovalsHarness(ember())
    await list.isLoading.should.be.true()
    hold.open()
    await rendering

    await list.isLoading.should.be.false()
    await list.title.should.equal('Approvals')
    await list.ids.should.eql(['apr-1', 'apr-2'])
    assert.strictEqual(mocked.lastCall('GET /biscuit/approvals')?.query.state, 'pending')
    assert.deepEqual(await axeViolations(), [])
  })

  test('shows an empty state', async function (assert) {
    await server([])
    await render(<template><BiscuitApprovals /></template>)
    const list = new ApprovalsHarness(ember())

    await list.emptyText.should.equal('No write waits for approval.')
    await list.count.should.equal(0)
    assert.deepEqual(await axeViolations(), [])
  })

  test('shows an error state with a retry', async function (assert) {
    let fail = true
    const mocked = api()
    await mocked
      .get('/biscuit/approvals')
      .reply(() =>
        fail
          ? problem(problemOf(401, 'UNAUTHENTICATED', 'Sign in first.') as never)
          : json({ approvals: [] }),
      )
    await render(<template><BiscuitApprovals /></template>)
    const list = new ApprovalsHarness(ember())

    await list.loadError.should.match(/^Could not load the approvals\. Sign in first\./)
    assert.deepEqual(await axeViolations(), [])
    fail = false
    await list.retry()
    await list.loadError.should.be.null()
    await list.isEmpty.should.be.true()
  })

  test('@state="all" asks for each state', async function (assert) {
    const mocked = await server([approval({ state: 'rejected' })])
    await render(<template><BiscuitApprovals @state="all" /></template>)
    const list = new ApprovalsHarness(ember())

    await list.count.should.equal(1)
    assert.strictEqual(mocked.lastCall('GET /biscuit/approvals')?.query.state, undefined)
  })

  test('a decided card stays in the list and shows its outcome', async function () {
    const mocked = await server([approval(), approval({ id: 'apr-2' })])
    await mocked
      .post('/biscuit/approvals/:id/approve')
      .reply(({ params }) =>
        json({ approval: approval({ id: params.id as string, state: 'approved', result: { ok: true } }) }),
      )
    await render(<template><BiscuitApprovals /></template>)
    const list = new ApprovalsHarness(ember())

    await list.card(1).approve()
    await list.ids.should.eql(['apr-1', 'apr-2'])
    await list.card(1).state.should.equal('approved')
    await list.card(0).state.should.equal('pending')
    await list.card(0).canApprove.should.be.true()
  })

  test('a write that `run` leaves pending shows as a new card', async function (assert) {
    const mocked = await server([])
    await mocked
      .post('/biscuit/actions/:name/run')
      .reply(json({ status: 'pending', approval: approval({ id: 'apr-7' }) }, { status: 202 }))
    await render(<template><BiscuitApprovals /></template>)
    const list = new ApprovalsHarness(ember())
    await list.isEmpty.should.be.true()

    const result = await biscuitService().run(
      'github.issues.comment',
      { repo: 'acme/app', issue: 42, body: 'Hello' },
      { connectionId: 'conn-1' },
    )
    await settled()

    assert.strictEqual(result.status, 'pending')
    assert.deepEqual(mocked.lastCall('POST /biscuit/actions/:name/run')?.body, {
      input: { repo: 'acme/app', issue: 42, body: 'Hello' },
      connectionId: 'conn-1',
    })
    await list.ids.should.eql(['apr-7'])
  })
})
