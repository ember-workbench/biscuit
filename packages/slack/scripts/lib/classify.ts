// The read/write split and the risk of each Slack method.
// The rules give a default. `REVIEW` holds each decision that a person made by hand.
// `pnpm --filter @biscuit-ts/slack run extract` writes the result to `data/methods.json`.

export type Risk = 'read' | 'write' | 'destructive' | 'public'

export interface Classified {
  readonly access: 'read' | 'write'
  /** `swagger`: the verb of the 2020 OpenAPI file. `rule`: the name. `review`: a person. */
  readonly accessSource: 'swagger' | 'rule' | 'review'
  readonly risk: Risk
  /** The rule that gave the risk, or `review`. */
  readonly riskSource: string
  readonly note?: string
}

/** A method name whose last part starts with one of these words reads. */
const READ_WORDS =
  /^(get|list|info|history|search|lookup|test|export|validate|replies|members|context|teamInfo|accessLogs|billableInfo|integrationLogs|identity|userInfo|conversations)(?![a-z])/

/** Words that delete, or that a person cannot undo. */
const DESTRUCTIVE_WORDS =
  /^(delete|remove|archive|bulkArchive|bulkDelete|uninstall|revoke|disconnect|disconnectShared|reset|resetBulk|invalidate|wipe|clear|deny|cancel|unlink)(?![a-z])/

/** Families whose writes land where other people see them. */
const PUBLIC_METHODS = new Set([
  // Messages in a conversation.
  'chat.postMessage',
  'chat.update',
  'chat.meMessage',
  'chat.postEphemeral',
  'chat.scheduleMessage',
  'chat.unfurl',
  'chat.startStream',
  'chat.appendStream',
  'chat.stopStream',
  // Reactions and pins on a message.
  'reactions.add',
  'reactions.remove',
  'pins.add',
  'pins.remove',
  // Channels: create, rename, membership, topic.
  'conversations.create',
  'conversations.rename',
  'conversations.unarchive',
  'conversations.invite',
  'conversations.inviteShared',
  'conversations.join',
  'conversations.kick',
  'conversations.leave',
  'conversations.setPurpose',
  'conversations.setTopic',
  'conversations.acceptSharedInvite',
  'conversations.approveSharedInvite',
  'conversations.declineSharedInvite',
  'conversations.requestSharedInvite.approve',
  'conversations.externalInvitePermissions.set',
  'conversations.canvases.create',
  // Files shared in a channel or on the web.
  'files.uploadV2',
  'files.completeUploadExternal',
  'files.sharedPublicURL',
  'files.remote.share',
  // Bookmarks of a channel.
  'bookmarks.add',
  'bookmarks.edit',
  // User groups and profiles: the whole workspace sees them.
  'usergroups.create',
  'usergroups.update',
  'usergroups.enable',
  'usergroups.disable',
  'usergroups.users.update',
  'users.profile.set',
  'users.setPhoto',
  'users.setPresence',
  // Canvases and lists: content and access that other people see.
  'canvases.edit',
  'canvases.access.set',
  'slackLists.access.set',
  // Surfaces that Slack shows to another person: modals, the home tab, assistant threads.
  'views.open',
  'views.push',
  'views.update',
  'views.publish',
  'dialog.open',
  'assistant.threads.setStatus',
  'assistant.threads.setSuggestedPrompts',
  'assistant.threads.setTitle',
  'entity.presentDetails',
  'entity.presentComments',
  'workflows.featured.add',
  'workflows.featured.set',
  // Calls: Slack posts the call in a channel when the app shares it.
  'calls.participants.add',
  'calls.participants.remove',
  // Agent conversations: a shared surface (new in the SDK, behavior unverified).
  'agents.conversations.create',
  'agents.conversations.setCanvasContent',
  'agents.conversations.setCommands',
  'agents.conversations.setProperties',
  'agents.conversations.setView',
  'agents.sessions.rename',
  'agents.sessions.setStatus',
])

interface Review {
  readonly access?: 'read' | 'write'
  readonly risk?: Risk
  readonly note: string
}

/** Decisions made by hand. Each one beats the rules. */
export const REVIEW: Readonly<Record<string, Review>> = {
  // ── access: the name rule is wrong, or the 2020 verb misleads ──
  'api.test': { access: 'read', note: 'Echoes its input. Changes nothing.' },
  'auth.test': { access: 'read', note: 'Reads the identity of the token.' },
  'chat.getPermalink': { access: 'read', note: 'Reads a URL.' },
  'apps.connections.open': { access: 'write', note: 'Opens a Socket Mode URL.' },
  'blocks.validate': { access: 'read', note: 'Checks blocks. Changes nothing.' },
  'apps.manifest.validate': { access: 'read', note: 'Checks a manifest. Changes nothing.' },
  'apps.manifest.export': { access: 'read', note: 'Reads the manifest of an app.' },
  'assistant.search.context': { access: 'read', note: 'Searches. Changes nothing.' },
  'assistant.search.info': { access: 'read', note: 'Reads search capabilities.' },
  'canvases.sections.lookup': { access: 'read', note: 'Finds sections. Changes nothing.' },
  'users.conversations': { access: 'read', note: 'Lists the conversations of a user.' },
  'users.lookupByEmail': { access: 'read', note: 'Finds a user.' },
  'users.discoverableContacts.lookup': { access: 'read', note: 'Finds a contact.' },
  'conversations.mark': {
    access: 'write',
    risk: 'write',
    note: 'Moves the read cursor of the caller. Private.',
  },
  'admin.analytics.getFile': { access: 'read', note: 'Downloads analytics data.' },
  'admin.users.session.getSettings': { access: 'read', note: 'Reads session settings.' },
  'admin.conversations.getTeams': { access: 'read', note: 'Reads the workspaces of a channel.' },
  'admin.conversations.getConversationPrefs': { access: 'read', note: 'Reads channel prefs.' },
  'admin.conversations.getCustomRetention': { access: 'read', note: 'Reads a retention rule.' },
  'admin.auth.policy.getEntities': { access: 'read', note: 'Reads the entities of a policy.' },
  'admin.conversations.search': { access: 'read', note: 'Searches channels.' },
  'admin.workflows.search': { access: 'read', note: 'Searches workflows.' },
  'admin.roles.listAssignments': { access: 'read', note: 'Lists role assignments.' },
  'admin.usergroups.listChannels': { access: 'read', note: 'Lists channels of a group.' },
  'admin.conversations.restrictAccess.listGroups': { access: 'read', note: 'Lists groups.' },
  'admin.conversations.ekm.listOriginalConnectedChannelInfo': {
    access: 'read',
    note: 'Lists channel info.',
  },
  'admin.workflows.collaborators.add': {
    access: 'write',
    risk: 'public',
    note: 'An org-wide change.',
  },
  'slackLists.download.start': {
    access: 'write',
    risk: 'write',
    note: 'Starts an export job. It changes no list.',
  },
  'slackLists.download.get': { access: 'read', note: 'Reads the state of an export job.' },
  'migration.exchange': { access: 'read', note: 'Maps user ids. Changes nothing.' },
  'openid.connect.userInfo': { access: 'read', note: 'Reads the identity of the token.' },
  'dnd.teamInfo': { access: 'read', note: 'Reads Do Not Disturb states.' },

  // The 2020 file lists these as GET, but each one changes something.
  'apps.uninstall': {
    access: 'write',
    risk: 'destructive',
    note: 'GET in the 2020 file, but it uninstalls the app from the workspace.',
  },
  'auth.revoke': {
    access: 'write',
    risk: 'destructive',
    note: 'GET in the 2020 file, but the token stops for good.',
  },
  'dialog.open': {
    access: 'write',
    risk: 'public',
    note: 'GET in the 2020 file, but it shows a dialog to a person.',
  },
  'views.open': {
    access: 'write',
    risk: 'public',
    note: 'GET in the 2020 file, but it shows a modal to a person.',
  },
  'views.push': {
    access: 'write',
    risk: 'public',
    note: 'GET in the 2020 file, but it shows a modal to a person.',
  },
  'views.update': {
    access: 'write',
    risk: 'public',
    note: 'GET in the 2020 file, but it changes a view that a person sees.',
  },
  'views.publish': {
    access: 'write',
    risk: 'public',
    note: 'GET in the 2020 file, but it changes the home tab of a person.',
  },
  'files.remote.share': {
    access: 'write',
    risk: 'public',
    note: 'GET in the 2020 file, but it shares a file in a channel.',
  },
  // The name rule is wrong for these.
  'search.all': { access: 'read', note: 'Searches. Changes nothing.' },
  'search.files': { access: 'read', note: 'Searches. Changes nothing.' },
  'files.getUploadURLExternal': {
    access: 'write',
    risk: 'write',
    note: 'The name starts with get, but it makes an upload URL. Nothing is shared yet.',
  },
  'admin.users.unsupportedVersions.export': {
    access: 'write',
    risk: 'write',
    note: 'Starts an export. Slackbot sends the result to the caller.',
  },
  'apps.user.connection.requestAuth': {
    access: 'write',
    risk: 'public',
    note: 'The name says it asks a person to authorize. New method, behavior unverified.',
  },

  // ── risk ──
  'chat.delete': { risk: 'destructive', note: 'Deletes a message for each reader.' },
  'chat.deleteScheduledMessage': { risk: 'destructive', note: 'Deletes a scheduled message.' },
  'chat.postEphemeral': {
    risk: 'public',
    note: 'Only one person sees it, but that person is not the caller. Kept public.',
  },
  'conversations.archive': { risk: 'destructive', note: 'Closes a channel for each member.' },
  'conversations.close': { risk: 'write', note: 'Closes a DM for the caller only.' },
  'conversations.open': {
    risk: 'write',
    note: 'Opens a DM. The other person sees nothing until a message is sent.',
  },
  'conversations.kick': {
    risk: 'public',
    note: 'Removes a member. An invite undoes it, so it is not destructive.',
  },
  'conversations.requestSharedInvite.deny': {
    risk: 'public',
    note: 'The requester sees the answer. A new request undoes it.',
  },
  'files.delete': { risk: 'destructive', note: 'Deletes a file for each reader.' },
  'files.comments.delete': { risk: 'destructive', note: 'Deletes a file comment.' },
  'files.revokePublicURL': {
    risk: 'destructive',
    note: 'The public link stops for each person who has it.',
  },
  'files.remote.remove': { risk: 'destructive', note: 'Removes a remote file from Slack.' },
  'files.remote.add': { risk: 'write', note: 'Nobody sees the file until it is shared.' },
  'files.remote.update': { risk: 'public', note: 'Changes a file that can be shared already.' },
  'bookmarks.remove': { risk: 'destructive', note: 'Deletes a channel bookmark.' },
  'canvases.create': { risk: 'write', note: 'A new canvas is private to its author.' },
  'canvases.delete': { risk: 'destructive', note: 'Deletes a canvas.' },
  'canvases.access.delete': {
    risk: 'destructive',
    note: 'Takes access to a canvas away from people.',
  },
  'slackLists.access.delete': {
    risk: 'destructive',
    note: 'Takes access to a list away from people.',
  },
  'stars.remove': { risk: 'write', note: 'Stars are private. A new star undoes it.' },
  'reactions.remove': {
    risk: 'public',
    note: 'A reaction is on a shared message. Adding it again undoes the removal.',
  },
  'pins.remove': { risk: 'public', note: 'A pin is in a shared channel. Pin again to undo.' },
  'calls.participants.remove': { risk: 'public', note: 'Updates the shared call block.' },
  'calls.end': { risk: 'public', note: 'Ends a call that a channel can show.' },
  'calls.add': { risk: 'write', note: 'Registers a call. Nobody sees it until it is shared.' },
  'calls.update': { risk: 'public', note: 'Changes a call that a channel can show.' },
  'apps.manifest.delete': { risk: 'destructive', note: 'Deletes an app.' },
  'apps.auth.external.delete': { risk: 'destructive', note: 'Deletes stored external tokens.' },
  'users.deletePhoto': { risk: 'destructive', note: 'Deletes the profile photo.' },
  'reminders.delete': { risk: 'destructive', note: 'Deletes a reminder.' },
  'team.externalTeams.disconnect': {
    risk: 'destructive',
    note: 'Ends Slack Connect with another organization.',
  },
  'workflows.featured.remove': { risk: 'public', note: 'Changes a channel list. Add to undo.' },
  'usergroups.disable': { risk: 'public', note: '`usergroups.enable` undoes it.' },
  'functions.completeSuccess': { risk: 'write', note: 'Ends a workflow step of the app.' },
  'functions.completeError': { risk: 'write', note: 'Ends a workflow step of the app.' },
  'agents.conversations.archive': { risk: 'destructive', note: 'Archives a conversation.' },
  'agents.conversations.removeView': { risk: 'destructive', note: 'Removes a shared view.' },
  'slackbot.skillSets.library.remove': {
    risk: 'write',
    note: 'Takes an item out of a library. Add to undo. Not a delete.',
  },
  'slackbot.skills.library.remove': {
    risk: 'write',
    note: 'Takes an item out of a library. Add to undo. Not a delete.',
  },
  'slackbot.skillSets.items.remove': {
    risk: 'write',
    note: 'Takes a skill out of a set. Add to undo. Not a delete.',
  },
}

/** The tail of a method name: `admin.users.session.reset` gives `reset`. */
function tail(method: string): string {
  return method.split('.').at(-1) ?? method
}

type Access = Pick<Classified, 'access' | 'accessSource'>
type Rated = Pick<Classified, 'risk' | 'riskSource'>

function accessOf(
  method: string,
  review: Review | undefined,
  swaggerVerb: 'GET' | 'POST' | undefined,
): Access {
  if (review?.access) return { access: review.access, accessSource: 'review' }
  if (swaggerVerb) {
    return { access: swaggerVerb === 'GET' ? 'read' : 'write', accessSource: 'swagger' }
  }
  return { access: READ_WORDS.test(tail(method)) ? 'read' : 'write', accessSource: 'rule' }
}

function riskOfWrite(method: string, review: Review | undefined): Rated {
  if (review?.risk) return { risk: review.risk, riskSource: 'review' }
  if (DESTRUCTIVE_WORDS.test(tail(method))) {
    return { risk: 'destructive', riskSource: 'rule:destructive-word' }
  }
  // An admin write changes a workspace or an organization for each member.
  if (method.startsWith('admin.')) return { risk: 'public', riskSource: 'rule:admin-write' }
  if (PUBLIC_METHODS.has(method)) return { risk: 'public', riskSource: 'rule:public-list' }
  return { risk: 'write', riskSource: 'rule:default-write' }
}

export function classify(method: string, swaggerVerb: 'GET' | 'POST' | undefined): Classified {
  const review = REVIEW[method]
  const { access, accessSource } = accessOf(method, review, swaggerVerb)
  const readSource = accessSource === 'review' ? 'review' : `access:${accessSource}`
  const { risk, riskSource }: Rated =
    access === 'read' ? { risk: 'read', riskSource: readSource } : riskOfWrite(method, review)
  return { access, accessSource, risk, riskSource, ...(review ? { note: review.note } : {}) }
}

/** Methods with no action, and why. */
export const SKIPPED: Readonly<Record<string, string>> = {
  'oauth.access': 'Legacy OAuth v1 code exchange. It takes the client secret, not a token.',
  'oauth.v2.access':
    'The OAuth v2 code exchange. The auth flow of the connector calls it. It takes the client secret.',
  'oauth.v2.exchange': 'Exchanges a legacy token. It takes the client secret.',
  'oauth.v2.user.access': 'An OAuth code exchange. It takes the client secret.',
  'oauth.v2.beginShortTokenRotation':
    'Token rotation. It takes the client secret. The auth flow owns the tokens.',
  'oauth.v2.completeShortTokenRotation':
    'Token rotation. It takes the client secret. The auth flow owns the tokens.',
  'openid.connect.token': 'Sign in with Slack code exchange. It takes the client secret.',
  'tooling.tokens.rotate': 'Rotates an app configuration token. It takes a refresh token.',
  'rtm.connect': 'Opens a legacy RTM websocket. Biscuit uses the Events API over HTTP.',
  'apps.connections.open': 'Opens a Socket Mode websocket with an app-level token. Out of scope.',
}

/** The scope that the naming pattern of the admin API suggests. Unverified. */
export function adminScopeByRule(method: string, access: 'read' | 'write'): string | undefined {
  const family = /^admin\.([A-Za-z]+)\./.exec(method)?.[1]
  return family ? `admin.${family}:${access}` : undefined
}
