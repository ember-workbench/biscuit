import { Sample } from 'docs-app/components/example'
import worker from '../../samples/worker/worker.ts?raw'
import cron from '../../samples/worker/cron.ts?raw'

const Intro = <template>
  <h1>The worker</h1>
  <p class="lead">
    <code>@biscuit-ts/worker</code>
    fills the mirror and keeps it current. It shares the store with the web process, and nothing
    else.
  </p>
  <Sample @file="worker/worker.ts" @source={{worker}} />
</template>

const Backfill = <template>
  <h2>Backfill</h2>
  <p>
    A connector declares sync resources, for example
    <code>issues</code>
    or
    <code>messages</code>. For a new connection, the worker reads each resource from the start,
    page by page.
  </p>
  <ol>
    <li>The worker calls <code>pull</code> of the resource with the stored cursor.</li>
    <li>It sends the changes of the page through <code>biscuit.apply</code>. The link pass runs there.</li>
    <li>It stores the cursor of the page. It does this after each page.</li>
    <li><code>done: true</code> ends the pass. The phase becomes <code>poll</code>.</li>
  </ol>
  <p>
    A crash loses one page at most, and only its cursor. The next run reads that page again. The
    changes are upserts, so the mirror stays correct.
  </p>
  <p>
    Most connectors bound the first pass: the default reads the last 90 days. See each connector
    page.
  </p>
</template>

const Polling = <template>
  <h2>Polling</h2>
  <p>
    After the backfill, the worker reads each resource again every
    <code>pollSeconds</code>. A resource states its own time. A resource with none gets
    <code>defaultPollSeconds</code>
    (300).
  </p>
  <p>
    One pass gives each due resource one turn. A turn reads 20 pages at most and stops after 10
    seconds. The order takes one turn of each tenant in rotation. So a large backfill does not
    block the polls of other connections.
  </p>
  <p>
    Webhooks are the fast path for most connectors. The web process applies them directly. The
    worker has no webhook queue. The polls find a change when a webhook delivery was lost.
  </p>
</template>

const RateLimitsAndFailures = <template>
  <h2>Rate limits and failures</h2>
  <ul>
    <li>A rate limit is not a failure. The worker waits until the reset time of the service.</li>
    <li>Another error counts as a failure. The wait doubles each time, up to 15 minutes.</li>
    <li>After three failures in a row, the connection becomes <code>degraded</code>. The worker still retries.</li>
    <li><code>NEEDS_REAUTH</code> stops each resource of the connection. A person must connect again.</li>
    <li>The worker cuts each credential value out of an error message.</li>
  </ul>
</template>

const Leases = <template>
  <h2>Leases</h2>
  <p>
    Two worker processes must not run one resource of one connection at one time. The worker
    takes a lease for each turn. It picks the provider by itself.
  </p>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">The store has</th><th scope="col">Provider</th><th scope="col">Who measures the time</th></tr>
      </thead>
      <tbody>
        <tr><td><code>store.lease</code></td><td><code>storeLease</code> (the default)</td><td>The store</td></tr>
        <tr><td>no <code>store.lease</code></td><td><code>deliveryLease</code> (the fallback)</td><td>The clocks of the workers</td></tr>
      </tbody>
    </table>
  </div>
  <p>
    The Postgres store and
    <code>memoryStore</code>
    both have
    <code>store.lease</code>. So
    <code>storeLease</code>
    is the default with both.
  </p>
  <h3>The guarantee of the default lease</h3>
  <ul>
    <li>With one worker process, one pull at most runs for each resource. There is no condition.</li>
    <li>The store never gives one key to two holders at one time, by the clock of the database.</li>
    <li>The clocks of the workers are not compared. A clock difference has no effect.</li>
    <li>A timer renews the lease every 20 seconds. The worker also renews it before it writes each page.</li>
    <li>A renew that fails drops the page. Nothing is stored and the cursor does not move.</li>
  </ul>
  <h3>The limit of the default lease</h3>
  <p>
    A lease cannot stop a write that has started. Two workers can overlap for one page in one
    case: one apply plus one cursor write takes longer than
    <code>leaseMs</code>
    (60 seconds), and the timer could not renew. Then a page is applied two times, or pages are
    read again. The changes are upserts, so no record is lost and none is wrong.
  </p>
  <p>
    When a worker dies with a lease, nothing must clean up. The lease expires in the store after
    <code>leaseMs</code>
    at most.
  </p>
  <h3>The fallback</h3>
  <p>
    <code>deliveryLease</code>
    is for a store with no
    <code>lease</code>
    method. Its guarantee depends on the clocks of the workers: the clock difference plus the
    time of one write must be less than 10 seconds. The worker README has the details, and a
    sketch of a lease on a Postgres advisory lock. No test runs that sketch.
  </p>
</template>

const Status = <template>
  <h2>Status</h2>
  <p>
    <code>worker.status(connectionId)</code>
    gives the data of a sync status panel: the status of the connection, and the phase, the
    activity and the record count of each resource. It reads the store. So the web process can
    call it too.
  </p>
  <p>
    <strong>The percent is usually not known.</strong>
    Most services give no total count. Show the counts of resources and records. Pass
    <code>estimateTotal</code>
    when your app knows a count.
  </p>
  <p>The status of a connection follows one state machine:</p>
  <div class="table-wrap" tabindex="0">
    <table>
      <thead>
        <tr><th scope="col">Status</th><th scope="col">Meaning</th></tr>
      </thead>
      <tbody>
        <tr><td><code>backfill</code></td><td>The first pass runs.</td></tr>
        <tr><td><code>live</code></td><td>The backfill is done. Polls and webhooks keep the mirror current.</td></tr>
        <tr><td><code>degraded</code></td><td>A resource failed three times in a row. The worker retries.</td></tr>
        <tr><td><code>needs-reauth</code></td><td>The grant is gone. A person must connect again.</td></tr>
        <tr><td><code>removed</code></td><td>Final.</td></tr>
      </tbody>
    </table>
  </div>
  <p>
    <code>&lt;BiscuitSyncStatus&gt;</code>
    of the Ember addon uses the same machine: see
    <a href="#/ember">Ember</a>.
  </p>
</template>

const TheCronVariant = <template>
  <h2>The cron variant</h2>
  <p>
    A host with no long-lived process calls
    <code>runOnce</code>
    from a schedule.
  </p>
  <Sample @file="worker/cron.ts" @source={{cron}} />
  <p>
    The worker checks the budget before each page. A page in flight finishes. So a run can pass
    the budget by one page.
  </p>
</template>

const LimitsOfThisVersion = <template>
  <h2>Limits of this version</h2>
  <ul>
    <li>A store with no <code>listSyncableConnections</code> needs the <code>tenants</code> or the <code>connections</code> option.</li>
    <li>With neither option, each pass reads the whole connection list of the store.</li>
    <li>Each pass reads the sync states of each connection: one query for each connection.</li>
    <li>A second worker process learns a rate limit only when it meets it.</li>
  </ul>
  <p class="next">Next: <a href="#/store">The store</a>.</p>
</template>

<template>
  <Intro />

  <Backfill />

  <Polling />

  <RateLimitsAndFailures />

  <Leases />

  <Status />

  <TheCronVariant />

  <LimitsOfThisVersion />
</template>
