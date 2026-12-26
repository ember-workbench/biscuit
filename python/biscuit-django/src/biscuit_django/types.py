"""The shapes of the API, as packages/server/openapi.json has them.

The client gives the parsed JSON of the server. The keys keep the names of the API
(``connectionId``, ``linkedTo``). A ``TypedDict`` names the keys for the type checker only.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal, NotRequired, TypedDict

Risk = Literal["read", "write", "destructive", "public"]
ConnectionKind = Literal["user", "install"]
ApprovalState = Literal["pending", "approved", "rejected", "expired", "failed"]
ConnectionStatus = Literal["connecting", "backfill", "live", "degraded", "needs-reauth", "removed"]
QueryOrder = Literal["updated-desc", "updated-asc", "relevance"]


class RecordRef(TypedDict):
    connector: str
    type: str
    id: str


class RateLimit(TypedDict, total=False):
    limit: float
    remaining: float
    resetAt: str


class Caller(TypedDict):
    tenant: str
    userId: NotRequired[str]
    agent: NotRequired[str]
    claims: NotRequired[dict[str, Any]]


class ActionMeta(TypedDict):
    name: str
    connector: str
    title: str
    description: str
    risk: Risk
    input: dict[str, Any]
    output: NotRequired[dict[str, Any]]
    identities: NotRequired[list[ConnectionKind]]
    scopes: NotRequired[list[str]]
    generated: NotRequired[bool]
    operation: NotRequired[str]
    deprecated: NotRequired[bool]


class ActionsPage(TypedDict):
    actions: list[ActionMeta]
    total: int
    cursor: NotRequired[str]


class Approval(TypedDict):
    id: str
    tenant: str
    action: str
    input: NotRequired[Any]
    connectionId: str
    caller: Caller
    risk: Risk
    reason: NotRequired[str]
    state: ApprovalState
    createdAt: str
    decidedAt: NotRequired[str]
    decidedBy: NotRequired[str]
    result: NotRequired[Any]
    error: NotRequired[str]


class Connection(TypedDict):
    """One grant to one service. It never holds a token."""

    id: str
    tenant: str
    connector: str
    kind: ConnectionKind
    userId: NotRequired[str]
    account: str
    accountLabel: NotRequired[str]
    status: ConnectionStatus
    scopes: list[str]
    meta: dict[str, Any]
    createdAt: str
    updatedAt: str


class SyncState(TypedDict):
    connectionId: str
    resource: str
    phase: Literal["backfill", "poll"]
    lastRunAt: NotRequired[str]
    nextRunAt: NotRequired[str]
    error: NotRequired[str]
    records: int


class ConnectionDetail(TypedDict):
    connection: Connection
    sync: list[SyncState]


class ConnectorAuth(TypedDict):
    index: int
    type: Literal["oauth2", "token", "custom"]
    kind: ConnectionKind
    label: NotRequired[str]
    flow: Literal["redirect", "token", "none"]


SharedType = Literal["person", "message", "thread", "work-item", "repo", "event"]


class NativeType(TypedDict):
    """A native type of a connector. ``shared`` is the shared type that it maps onto."""

    name: str
    title: str
    shared: NotRequired[SharedType]


class ConnectorSummary(TypedDict):
    id: str
    name: str
    description: NotRequired[str]
    auth: list[ConnectorAuth]
    actions: int
    risks: dict[Risk, int]
    types: int
    nativeTypes: list[NativeType]
    connections: int
    webhooks: bool
    webhookUrl: NotRequired[str]
    callbackUrl: NotRequired[str]


# ``from`` is a keyword of Python, so this type has the call form.
Link = TypedDict("Link", {"from": RecordRef, "to": RecordRef, "relation": str, "source": str})


class StoredRecord(TypedDict):
    connector: str
    type: str
    id: str
    data: Any
    url: NotRequired[str]
    text: NotRequired[str]
    title: NotRequired[str]
    updatedAt: NotRequired[str]
    deleted: NotRequired[bool]
    shared: NotRequired[dict[str, Any]]
    scope: NotRequired[str]
    tenant: str
    connectionId: str
    syncedAt: str
    score: NotRequired[float]


class Query(TypedDict, total=False):
    connectors: list[str]
    type: str
    shared: bool
    where: dict[str, Any]
    search: str
    ids: list[str]
    linkedTo: RecordRef
    updatedSince: str
    limit: int
    cursor: str
    order: QueryOrder


class QueryPage(TypedDict):
    records: list[StoredRecord]
    cursor: NotRequired[str]


class StartResult(TypedDict):
    url: str


class InputIssue(TypedDict):
    path: str
    message: str


class Problem(TypedDict):
    """An RFC 9457 problem."""

    type: str
    title: str
    status: int
    code: str
    detail: NotRequired[str]
    errors: NotRequired[list[InputIssue]]
    upstreamStatus: NotRequired[int]
    rateLimit: NotRequired[RateLimit]


@dataclass(frozen=True, slots=True)
class RunDone:
    """The action ran."""

    output: Any
    rate_limit: RateLimit | None = None
    status: Literal["done"] = "done"

    @property
    def done(self) -> bool:
        return True

    @property
    def pending(self) -> bool:
        return False


@dataclass(frozen=True, slots=True)
class RunPending:
    """The action waits for a person."""

    approval: Approval
    status: Literal["pending"] = "pending"

    @property
    def done(self) -> bool:
        return False

    @property
    def pending(self) -> bool:
        return True


RunResult = RunDone | RunPending
