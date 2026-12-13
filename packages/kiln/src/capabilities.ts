// What Kiln can do, and what this connector does with each part.
//
// Kiln has no API schema. So this list stands in for the operation list of the parity check:
// each capability has an action (`Action.operation`), or an entry in `skipped` with the reason
// and the place in Kiln that shows it. The paths are of https://github.com/ember-workbench/kiln at
// the commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810. "Plan" is
// docs/prd/2026-12-04-kiln-plan/index.html. "Tracker plan" is
// docs/prd/2026-12-06-kiln-tracker/index.html.

/** The reads of Kiln that have an action. The key is `Action.operation`. */
export const IMPLEMENTED: Readonly<Record<string, string>> = {
  'stacks.list': 'kiln.stacks.list',
  'stacks.get': 'kiln.stacks.get',
  'pullRequests.frame': 'kiln.pullRequests.get',
  'links.read': 'kiln.links.get',
  'links.forPullRequest': 'kiln.links.forPullRequest',
}

const NOT_BUILT = 'Kiln does not have it yet'
const WI_6 = `${NOT_BUILT}: it is work item WI-6 of the plan ("The writes: merge, collapse and restack").`
const WI_7 = `${NOT_BUILT}: it is a tool of the MCP endpoint of the desktop app (plan FR-27, work item WI-7). Kiln has no MCP code.`
const TRACKER = `${NOT_BUILT}: the Kiln server is only a plan (tracker plan, API section). README.md of Kiln says "The screens and the server are not built".`
const TRACKER_MCP = `${NOT_BUILT}: it is a tool of POST /mcp of the planned Kiln server (tracker plan, API section).`

/** The capabilities with no action, each with the reason. This is `kiln.skipped`. */
export const skipped: Readonly<Record<string, string>> = {
  // Reads of the app that are plain GitHub REST calls, or parts of the page.
  'pullRequests.files':
    'The patches of a pull request are GET /repos/{owner}/{repo}/pulls/{pull_number}/files ' +
    '(packages/github/src/rest.ts). Use github.pulls.listFiles.',
  'pullRequests.commitFiles':
    'The files of one commit are GET /repos/{owner}/{repo}/commits/{ref} ' +
    '(packages/github/src/rest.ts). Use github.repos.getCommit.',
  'checks.jobLog':
    'The log of a job is GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs ' +
    '(packages/github/src/rest.ts). Use github.actions.downloadJobLogsForWorkflowRun.',
  'pullRequests.timeline':
    'Not ported: the timeline of the page gives HTML of GitHub (packages/pr/src/timeline.ts). ' +
    'The commits, the reviews and the threads are in kiln.pullRequests.get.',
  'pullRequests.sinceReview':
    'Not ported: "since your last review" compares patch IDs in the page ' +
    '(packages/pr/src/since-review.ts). kiln.pullRequests.get gives `reviewedOid`.',

  // The auth worker: the only server of Kiln. It stores nothing (worker/src/routes.ts).
  'worker.auth.token':
    'POST /auth/token of the auth worker exchanges an OAuth code for the Kiln GitHub App. ' +
    'It accepts only the origins of Kiln. The host app registers its own GitHub App, and ' +
    'Biscuit does the exchange.',
  'worker.auth.refresh':
    'POST /auth/refresh of the auth worker refreshes a token of the Kiln GitHub App. Biscuit ' +
    'refreshes the token of its own app.',
  'worker.health':
    'GET /health of the auth worker tells if the worker runs. It has no data of a user.',

  // Writes of the Host interface.
  'operations.restack':
    `${NOT_BUILT}: packages/host/src/desktop-host.ts:100 rejects with "Restack comes with the ` +
    'writes of WI-6", and packages/web/src/web-host.ts:69 rejects in the PWA. The plan runs ' +
    'it in a local checkout with gh stack (plan FR-22), so no API could do it.',
  'operations.merge': `${WI_6} \`Operation.kind\` names it (packages/host/src/host.ts:69), and \`OperationsPort\` has no method for it (plan FR-21).`,
  'operations.collapse': `${WI_6} \`Operation.kind\` names it (packages/host/src/host.ts:69), and \`OperationsPort\` has no method for it (plan FR-23).`,

  // Writes of the page (plan FR-20, FR-21).
  'pullRequests.comment': `${WI_6} Plan FR-20: the comment box. Use github.issues.createComment.`,
  'pullRequests.requestReview': `${WI_6} Plan FR-20: Re-request review. Use github.pulls.requestReviewers.`,
  'checks.rerunFailedJobs': `${WI_6} Plan FR-20: Re-run failed jobs. Use github.actions.reRunWorkflowFailedJobs.`,
  'pullRequests.updateBranch': `${WI_6} Plan FR-21: Update branch. Use github.pulls.updateBranch.`,
  'pullRequests.autoMerge': `${WI_6} Plan FR-21: auto-merge.`,

  // The MCP endpoint of the desktop app (plan FR-27).
  'mcp.kiln_selection': WI_7,
  'mcp.kiln_pull_request': WI_7,
  'mcp.kiln_diff': WI_7,
  'mcp.kiln_pending_review': WI_7,
  'mcp.kiln_add_draft_comment': WI_7,
  'mcp.kiln_draft_reply': WI_7,
  'mcp.kiln_set_summary': WI_7,

  // The planned Kiln server of the tracker.
  'tracker.session': `${TRACKER} POST /session.`,
  'tracker.rooms': `${TRACKER} GET /dovetail/ws.`,
  'tracker.forecast': `${TRACKER} GET /api/forecast.`,
  'tracker.export': `${TRACKER} GET /api/export.`,
  'tracker.keys': `${TRACKER} GET /api/keys/{key}.`,
  'tracker.featurePrediction': `${TRACKER} GET /api/features/{flag}/prediction.`,
  'tracker.benchdogHook': `${TRACKER} POST /hooks/benchdog.`,
  'tracker.mcp.kiln_ready_issues': TRACKER_MCP,
  'tracker.mcp.kiln_issue': TRACKER_MCP,
  'tracker.mcp.kiln_take_issue': TRACKER_MCP,
  'tracker.mcp.kiln_comment_issue': TRACKER_MCP,
}

/** Each capability of Kiln that this connector knows: the ones with an action, then the rest. */
export const CAPABILITIES: readonly string[] = [
  ...Object.keys(IMPLEMENTED),
  ...Object.keys(skipped),
]
