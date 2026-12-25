// The hand-made GraphQL documents. The reviewed actions and the sync resources share them.
// A test checks each one against the schema file when it is there.

const USER = 'id name displayName email avatarUrl url'

export const ISSUE_FIELDS = `fragment IssueFields on Issue {
  id
  identifier
  number
  title
  description
  url
  branchName
  priority
  priorityLabel
  estimate
  dueDate
  createdAt
  updatedAt
  archivedAt
  startedAt
  completedAt
  canceledAt
  trashed
  previousIdentifiers
  state { id name type color }
  team { id key name }
  assignee { ${USER} }
  creator { ${USER} }
  parent { id identifier title }
  project { id name url }
  cycle { id number name startsAt endsAt }
  labels(first: 25) { nodes { id name color } }
}`

export const COMMENT_FIELDS = `fragment CommentFields on Comment {
  id
  body
  url
  createdAt
  updatedAt
  editedAt
  archivedAt
  resolvedAt
  parentId
  issueId
  projectId
  projectUpdateId
  initiativeUpdateId
  documentContentId
  user { ${USER} }
  issue { id identifier title url team { id key name } }
}`

export const PROJECT_FIELDS = `fragment ProjectFields on Project {
  id
  name
  description
  content
  url
  slugId
  priority
  health
  progress
  startDate
  targetDate
  createdAt
  updatedAt
  archivedAt
  startedAt
  completedAt
  canceledAt
  trashed
  status { id name type color }
  lead { ${USER} }
  teams(first: 25) { nodes { id key name } }
}`

export const TEAM_FIELDS = `fragment TeamFields on Team {
  id
  key
  name
  displayName
  description
  color
  icon
  visibility
  timezone
  cyclesEnabled
  createdAt
  updatedAt
  archivedAt
  parent { id }
}`

export const USER_FIELDS = `fragment UserFields on User {
  id
  name
  displayName
  email
  avatarUrl
  url
  description
  timezone
  active
  admin
  guest
  app
  owner
  createdAt
  updatedAt
  archivedAt
}`

export const CYCLE_FIELDS = `fragment CycleFields on Cycle {
  id
  number
  name
  description
  startsAt
  endsAt
  completedAt
  createdAt
  updatedAt
  archivedAt
  team { id key name }
}`

export const LABEL_FIELDS = `fragment LabelFields on IssueLabel {
  id
  name
  color
  description
  isGroup
  createdAt
  updatedAt
  archivedAt
  parent { id }
  team { id key name }
}`

export const STATE_FIELDS = `fragment StateFields on WorkflowState {
  id
  name
  type
  color
  description
  position
  createdAt
  updatedAt
  archivedAt
  team { id key name }
}`

const PAGE = 'pageInfo { hasNextPage endCursor }'

/** The variables of each Relay list: `first`, `after`, `filter`, `includeArchived`, `orderBy`. */
function listDocument(name: string, field: string, filterType: string, fragment: string): string {
  const fragmentName = /fragment (\w+)/.exec(fragment)?.[1] ?? ''
  return `query ${name}($first: Int, $after: String, $filter: ${filterType}, $includeArchived: Boolean, $orderBy: PaginationOrderBy) {
  ${field}(first: $first, after: $after, filter: $filter, includeArchived: $includeArchived, orderBy: $orderBy) {
    nodes { ...${fragmentName} }
    ${PAGE}
  }
}
${fragment}`
}

function getDocument(name: string, field: string, fragment: string): string {
  const fragmentName = /fragment (\w+)/.exec(fragment)?.[1] ?? ''
  return `query ${name}($id: String!) {
  ${field}(id: $id) { ...${fragmentName} }
}
${fragment}`
}

export const DOCUMENTS = {
  issues: listDocument('Issues', 'issues', 'IssueFilter', ISSUE_FIELDS),
  issue: getDocument('Issue', 'issue', ISSUE_FIELDS),
  comments: listDocument('Comments', 'comments', 'CommentFilter', COMMENT_FIELDS),
  comment: `query Comment($id: String, $hash: String) {
  comment(id: $id, hash: $hash) { ...CommentFields }
}
${COMMENT_FIELDS}`,
  projects: listDocument('Projects', 'projects', 'ProjectFilter', PROJECT_FIELDS),
  project: getDocument('Project', 'project', PROJECT_FIELDS),
  teams: listDocument('Teams', 'teams', 'TeamFilter', TEAM_FIELDS),
  team: getDocument('Team', 'team', TEAM_FIELDS),
  users: `query Users($first: Int, $after: String, $filter: UserFilter, $includeArchived: Boolean, $includeDisabled: Boolean, $orderBy: PaginationOrderBy) {
  users(first: $first, after: $after, filter: $filter, includeArchived: $includeArchived, includeDisabled: $includeDisabled, orderBy: $orderBy) {
    nodes { ...UserFields }
    ${PAGE}
  }
}
${USER_FIELDS}`,
  user: getDocument('User', 'user', USER_FIELDS),
  viewer: `query Viewer {
  viewer { ...UserFields organization { id name urlKey } }
}
${USER_FIELDS}`,
  organization: `query Organization {
  organization { id name urlKey logoUrl userCount createdAt updatedAt }
}`,
  cycles: listDocument('Cycles', 'cycles', 'CycleFilter', CYCLE_FIELDS),
  cycle: getDocument('Cycle', 'cycle', CYCLE_FIELDS),
  issueLabels: listDocument('IssueLabels', 'issueLabels', 'IssueLabelFilter', LABEL_FIELDS),
  issueLabel: getDocument('IssueLabel', 'issueLabel', LABEL_FIELDS),
  workflowStates: listDocument(
    'WorkflowStates',
    'workflowStates',
    'WorkflowStateFilter',
    STATE_FIELDS,
  ),
  workflowState: getDocument('WorkflowState', 'workflowState', STATE_FIELDS),
  searchIssues: `query SearchIssues($term: String!, $first: Int, $after: String, $filter: IssueFilter, $teamId: String, $includeComments: Boolean, $includeArchived: Boolean, $orderBy: PaginationOrderBy) {
  searchIssues(term: $term, first: $first, after: $after, filter: $filter, teamId: $teamId, includeComments: $includeComments, includeArchived: $includeArchived, orderBy: $orderBy) {
    nodes {
      id
      identifier
      title
      description
      url
      priority
      priorityLabel
      createdAt
      updatedAt
      archivedAt
      completedAt
      canceledAt
      state { id name type color }
      team { id key name }
      assignee { ${USER} }
      project { id name url }
    }
    totalCount
    ${PAGE}
  }
}`,
  issueCreate: `mutation IssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { ...IssueFields } }
}
${ISSUE_FIELDS}`,
  issueUpdate: `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { ...IssueFields } }
}
${ISSUE_FIELDS}`,
  commentCreate: `mutation CommentCreate($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { ...CommentFields } }
}
${COMMENT_FIELDS}`,
  commentUpdate: `mutation CommentUpdate($id: String!, $input: CommentUpdateInput!) {
  commentUpdate(id: $id, input: $input) { success comment { ...CommentFields } }
}
${COMMENT_FIELDS}`,
  projectCreate: `mutation ProjectCreate($input: ProjectCreateInput!) {
  projectCreate(input: $input) { success project { ...ProjectFields } }
}
${PROJECT_FIELDS}`,
  projectUpdate: `mutation ProjectUpdate($id: String!, $input: ProjectUpdateInput!) {
  projectUpdate(id: $id, input: $input) { success project { ...ProjectFields } }
}
${PROJECT_FIELDS}`,
  projectUpdateCreate: `mutation ProjectUpdateCreate($input: ProjectUpdateCreateInput!) {
  projectUpdateCreate(input: $input) {
    success
    projectUpdate { id body health url createdAt updatedAt user { ${USER} } project { id name url } }
  }
}`,
} as const
