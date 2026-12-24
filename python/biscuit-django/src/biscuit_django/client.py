"""The client of the Biscuit API. Each method is one route of packages/server/openapi.json."""

from __future__ import annotations

import http.client
import json
import random
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from typing import Any, cast
from urllib.parse import quote, urlencode, urlsplit

from .errors import (
    ApiError,
    BiscuitConnectionError,
    BiscuitTimeoutError,
    ConfigurationError,
    InvalidResponseError,
    NotFoundError,
    RateLimitedError,
    error_from_response,
)
from .types import (
    ActionMeta,
    ActionsPage,
    Approval,
    ApprovalState,
    Connection,
    ConnectionDetail,
    ConnectionKind,
    ConnectorSummary,
    Link,
    Query,
    QueryPage,
    RecordRef,
    Risk,
    RunDone,
    RunPending,
    RunResult,
    StartResult,
    StoredRecord,
)


@dataclass(frozen=True, slots=True)
class Operation:
    """One route of the server. ``id`` is the ``operationId`` of the OpenAPI document."""

    id: str
    method: str
    path: str
    # The client can send the request again after a failure.
    retry: bool
    client_method: str

    def expand(self, params: Mapping[str, object]) -> str:
        """The path with each ``{name}`` replaced by the URL-encoded value."""
        path = self.path
        for name, value in params.items():
            path = path.replace("{" + name + "}", segment(value))
        return path


def segment(value: object) -> str:
    """One path part, encoded as ``encodeURIComponent`` does: the id ``a/b`` is ``a%2Fb``."""
    text = str(value)
    if text == "":
        raise ValueError("A path part must not be empty.")
    if text in (".", ".."):
        # `quote` keeps a dot, and a URL parser reads these as a folder: another route.
        raise ValueError(f"A path part must not be {text!r}.")
    return quote(text, safe="-_.!~*'()")


# A read is sent again after a failure. ``POST /query`` is a read. A ``DELETE`` is not sent
# again: after a lost answer, the second try gives a 404. A write is never sent again.
OPERATIONS: dict[str, Operation] = {
    row[0]: Operation(*row)
    for row in (
        ("health", "GET", "/health", True, "health"),
        ("openapi", "GET", "/openapi.json", True, "openapi"),
        ("listConnectors", "GET", "/connectors", True, "connectors.list"),
        ("listActions", "GET", "/actions", True, "actions.list"),
        ("getAction", "GET", "/actions/{name}", True, "actions.get"),
        ("runAction", "POST", "/actions/{name}/run", False, "actions.run"),
        ("query", "POST", "/query", True, "query"),
        ("getRecord", "GET", "/records/{connector}/{type}/{id}", True, "records.get"),
        ("getRecordLinks", "GET", "/records/{connector}/{type}/{id}/links", True, "records.links"),
        ("listApprovals", "GET", "/approvals", True, "approvals.list"),
        ("getApproval", "GET", "/approvals/{id}", True, "approvals.get"),
        ("approveApproval", "POST", "/approvals/{id}/approve", False, "approvals.approve"),
        ("rejectApproval", "POST", "/approvals/{id}/reject", False, "approvals.reject"),
        ("listConnections", "GET", "/connections", True, "connections.list"),
        ("getConnection", "GET", "/connections/{id}", True, "connections.get"),
        ("removeConnection", "DELETE", "/connections/{id}", False, "connections.remove"),
        ("startConnection", "POST", "/connections/{connector}/start", False, "connections.start"),
        (
            "createConnectionWithToken",
            "POST",
            "/connections/{connector}/token",
            False,
            "connections.create_with_token",
        ),
    )
}

# Routes that this client does not call, with the reason.
NOT_CALLED: dict[str, str] = {
    "completeConnection": (
        "The service sends the browser there. `connections.callback_url` gives the URL."
    ),
    "receiveWebhook": "The service calls it. The Node web process receives each webhook.",
}

RETRY_STATUSES = frozenset({502, 503, 504})


@dataclass(frozen=True, slots=True)
class Request:
    """What the ``auth`` callable gets."""

    operation: str
    method: str
    url: str


Auth = Callable[[Request], Mapping[str, str]]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is an error: the caller headers never go to another URL."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


# No `repr`: the headers can hold a secret.
@dataclass(frozen=True, slots=True, repr=False)
class _Options:
    """The options of ``BiscuitClient``."""

    auth: Auth | None
    headers: Mapping[str, str] | None
    timeout: float
    retries: int
    backoff: float
    max_backoff: float
    sleep: Callable[[float], object]


class _Transport:
    """Sends one operation with urllib. It writes no log, so no token goes in a log."""

    def __init__(self, base_url: str, options: _Options) -> None:
        self.base_url = _base(base_url)
        self._options = options
        # A copy: a later change of the mapping of the caller has no effect.
        self._headers = dict(options.headers or {})
        self._opener = urllib.request.build_opener(_NoRedirect)

    def call(
        self,
        operation_id: str,
        params: Mapping[str, object] | None = None,
        *,
        query: Mapping[str, object] | None = None,
        body: object | None = None,
    ) -> Any:
        """The parsed JSON of the answer, or ``None`` for a 204."""
        operation = OPERATIONS[operation_id]
        url = f"{self.base_url}{operation.expand(params or {})}{_search(query or {})}"
        attempt = 0
        while True:
            try:
                return self._send(operation, url, body)
            except (BiscuitConnectionError, ApiError) as error:
                delay = self._retry_delay(error, attempt)
                if not operation.retry or attempt >= self._options.retries or delay is None:
                    raise
            attempt += 1
            self._options.sleep(delay)

    def _retry_delay(self, error: Exception, attempt: int) -> float | None:
        """The seconds to wait before the next try, or ``None`` when the error is final."""
        longest = self._options.max_backoff
        ceiling = min(longest, self._options.backoff * 2**attempt)
        if isinstance(error, RateLimitedError):
            wait = ceiling if error.retry_after is None else error.retry_after
            return wait if wait <= longest else None
        if isinstance(error, ApiError) and error.status not in RETRY_STATUSES:
            return None
        return float(ceiling * (0.5 + random.random() * 0.5))

    def _send(self, operation: Operation, url: str, body: object | None) -> Any:
        headers = self._request_headers(operation, url)
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["content-type"] = "application/json"
        request = urllib.request.Request(url, data=data, method=operation.method, headers=headers)
        status, text = self._open(operation, request)
        if status == 204:
            return None
        try:
            return json.loads(text)
        except ValueError:
            raise InvalidResponseError(
                f"The Biscuit server gave a {status} answer that is not JSON."
            ) from None

    def _request_headers(self, operation: Operation, url: str) -> dict[str, str]:
        headers = {"accept": "application/json", **self._headers}
        if self._options.auth is not None:
            own = self._options.auth(Request(operation.id, operation.method, url))
            if not isinstance(own, Mapping):
                raise ConfigurationError("The `auth` callable must return a mapping of headers.")
            headers.update(own)
        return headers

    def _open(self, operation: Operation, request: urllib.request.Request) -> tuple[int, bytes]:
        """The status and the text of a 2xx answer. Each other result is an error."""
        try:
            with self._opener.open(request, timeout=self._options.timeout) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            with error:
                raise error_from_response(
                    error.code, _error_body(error), dict(error.headers)
                ) from None
        except TimeoutError:
            raise _timeout(operation) from None
        except urllib.error.URLError as error:
            if isinstance(error.reason, TimeoutError):
                raise _timeout(operation) from None
            raise _failed(operation, error.reason) from None
        except (OSError, http.client.HTTPException) as error:
            raise _failed(operation, error) from None


def _error_body(error: urllib.error.HTTPError) -> bytes:
    """The text of an answer that is not 2xx. A cut answer still has its status."""
    try:
        return error.read()
    except (OSError, http.client.HTTPException):
        return b""


def _timeout(operation: Operation) -> BiscuitTimeoutError:
    return BiscuitTimeoutError(f"The Biscuit server gave no answer in time ({operation.id}).")


def _failed(operation: Operation, cause: object) -> BiscuitConnectionError:
    # The name of the error class only: never a header.
    return BiscuitConnectionError(
        f"The request to the Biscuit server failed ({operation.id}): {type(cause).__name__}."
    )


def _base(url: str) -> str:
    """The base URL with no slash at the end. It must be an http or https URL."""
    try:
        parts = urlsplit(url if isinstance(url, str) else "")
        host = parts.hostname
    except ValueError:
        raise ConfigurationError("The Biscuit base URL is not a URL.") from None
    if parts.scheme not in ("http", "https") or not host:
        raise ConfigurationError("Set the Biscuit base URL, with the base path.")
    if parts.username is not None or parts.password is not None:
        raise ConfigurationError("The Biscuit base URL must not hold a user or a password.")
    return url.rstrip("/")


def _search(query: Mapping[str, object]) -> str:
    pairs = {name: value for name, value in query.items() if value is not None and value != ""}
    return f"?{urlencode(pairs)}" if pairs else ""


def _compact(**values: object) -> dict[str, object]:
    return {name: value for name, value in values.items() if value is not None}


def run_result(body: object) -> RunResult:
    """The value of the JSON answer of ``POST /actions/:name/run``."""
    status = body.get("status") if isinstance(body, dict) else None
    if isinstance(body, dict) and status == "done":
        return RunDone(output=body.get("output"), rate_limit=body.get("rateLimit"))
    if isinstance(body, dict) and status == "pending" and isinstance(body.get("approval"), dict):
        return RunPending(approval=body["approval"])
    raise InvalidResponseError("The run answer has no known status, or no approval.")


def _part(body: object, name: str) -> Any:
    """One value of a JSON answer that the route promises."""
    if not isinstance(body, dict) or name not in body:
        raise InvalidResponseError(f"The answer of the Biscuit server has no `{name}`.")
    return body[name]


class _Resource:
    def __init__(self, transport: _Transport) -> None:
        self._transport = transport
        self._call = transport.call


class Connectors(_Resource):
    """``client.connectors``"""

    def list(self) -> list[ConnectorSummary]:
        """Each connector of the server."""
        return cast("list[ConnectorSummary]", _part(self._call("listConnectors"), "connectors"))


class Actions(_Resource):
    """``client.actions``"""

    def list(
        self,
        *,
        connector: str | None = None,
        risk: Risk | None = None,
        search: str | None = None,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> ActionsPage:
        """One page: ``{"actions": [...], "total": 12, "cursor": "…"}``."""
        query = {
            "connector": connector,
            "risk": risk,
            "search": search,
            "limit": limit,
            "cursor": cursor,
        }
        return cast(ActionsPage, self._call("listActions", query=query))

    def all(
        self,
        *,
        connector: str | None = None,
        risk: Risk | None = None,
        search: str | None = None,
        limit: int | None = None,
    ) -> Iterator[ActionMeta]:
        """Each action of each page."""
        cursor: str | None = None
        while True:
            page = self.list(
                connector=connector, risk=risk, search=search, limit=limit, cursor=cursor
            )
            yield from _part(page, "actions")
            cursor = page.get("cursor")
            if cursor is None:
                return

    def get(self, name: str) -> ActionMeta:
        return cast(ActionMeta, _part(self._call("getAction", {"name": name}), "action"))

    def run(
        self, name: str, input: object | None = None, *, connection_id: str | None = None
    ) -> RunResult:
        """Runs an action. The result is ``RunDone`` or ``RunPending``.

        The client never sends a run again by itself: the action can be a write.
        """
        body = _compact(input=input, connectionId=connection_id)
        return run_result(self._call("runAction", {"name": name}, body=body))


class Records(_Resource):
    """``client.records``. A ref is ``{"connector": …, "type": …, "id": …}``."""

    def get(self, ref: RecordRef) -> StoredRecord | None:
        """The record, or ``None`` when it is not there or the caller cannot see it."""
        try:
            return cast(StoredRecord, _part(self._call("getRecord", _ref(ref)), "record"))
        except NotFoundError:
            return None

    def links(self, ref: RecordRef) -> list[Link]:
        return cast("list[Link]", _part(self._call("getRecordLinks", _ref(ref)), "links"))


def _ref(ref: Mapping[str, object]) -> dict[str, object]:
    try:
        return {key: ref[key] for key in ("connector", "type", "id")}
    except KeyError as error:
        raise ValueError(f"The record ref has no {error.args[0]}.") from None


class Approvals(_Resource):
    """``client.approvals``"""

    def list(self, *, state: ApprovalState | None = None) -> list[Approval]:
        found = self._call("listApprovals", query={"state": state})
        return cast("list[Approval]", _part(found, "approvals"))

    def get(self, id: str) -> Approval:
        return cast(Approval, _part(self._call("getApproval", {"id": id}), "approval"))

    def approve(self, id: str) -> Approval:
        """The server needs ``canApprove`` to be true for the caller."""
        return cast(Approval, _part(self._call("approveApproval", {"id": id}), "approval"))

    def reject(self, id: str, reason: str | None = None) -> Approval:
        found = self._call("rejectApproval", {"id": id}, body=_compact(reason=reason))
        return cast(Approval, _part(found, "approval"))


class Connections(_Resource):
    """``client.connections``. A connection never holds a token."""

    def list(self, *, connector: str | None = None) -> list[Connection]:
        found = self._call("listConnections", query={"connector": connector})
        return cast("list[Connection]", _part(found, "connections"))

    def get(self, id: str) -> ConnectionDetail:
        """``{"connection": {...}, "sync": [...]}``."""
        return cast(ConnectionDetail, self._call("getConnection", {"id": id}))

    def start(
        self,
        connector: str,
        *,
        kind: ConnectionKind | None = None,
        settings: Mapping[str, Any] | None = None,
    ) -> StartResult:
        """``{"url": "…"}``: send the browser there.

        The answer also sets the state cookie of the OAuth flow. This client does not keep
        it: see the README.

        ``settings`` holds non-secret settings of this one connection, for example a base
        URL. The server answers 403 unless its ``canSetConnectionSettings`` hook allows them.
        """
        body = _compact(kind=kind, settings=settings)
        return cast(StartResult, self._call("startConnection", {"connector": connector}, body=body))

    def callback_url(self, connector: str) -> str:
        """The OAuth redirect URL. The service sends the browser there: do not fetch it."""
        return f"{self._transport.base_url}/connections/{segment(connector)}/callback"

    def create_with_token(
        self,
        connector: str,
        *,
        token: str,
        kind: ConnectionKind | None = None,
        extra: Mapping[str, str] | None = None,
        settings: Mapping[str, Any] | None = None,
    ) -> Connection:
        """Makes a connection from a pasted token or API key. No answer repeats the token.

        ``settings`` is as for ``start``. Put a secret in ``extra``, never in ``settings``.
        """
        body = _compact(token=token, kind=kind, extra=extra, settings=settings)
        found = self._call("createConnectionWithToken", {"connector": connector}, body=body)
        return cast(Connection, _part(found, "connection"))

    def remove(self, id: str) -> None:
        self._call("removeConnection", {"id": id})


class BiscuitClient:
    """The client of the Biscuit API.

    >>> client = BiscuitClient("https://app.example.com/biscuit", auth=auth)
    >>> client.actions.run("github.issues.create", {"repo": "a/b", "title": "Bug"})

    ``auth`` is a callable: a ``Request`` in, a mapping of headers out. ``timeout`` is in
    seconds. ``retries`` counts the extra tries of a read.
    """

    # skillsaw-exempt CQ-PARAM: the keyword options are the public API of the client
    def __init__(
        self,
        base_url: str,
        *,
        auth: Auth | None = None,
        headers: Mapping[str, str] | None = None,
        timeout: float = 30.0,
        retries: int = 2,
        backoff: float = 0.25,
        max_backoff: float = 5.0,
        sleep: Callable[[float], object] = time.sleep,
    ) -> None:
        options = _Options(auth, headers, timeout, retries, backoff, max_backoff, sleep)
        self._transport = _Transport(base_url, options)
        self.connectors = Connectors(self._transport)
        self.actions = Actions(self._transport)
        self.records = Records(self._transport)
        self.approvals = Approvals(self._transport)
        self.connections = Connections(self._transport)

    @property
    def base_url(self) -> str:
        return self._transport.base_url

    def health(self) -> dict[str, str]:
        """``{"status": "ok"}``. It needs no caller."""
        return cast("dict[str, str]", self._transport.call("health"))

    def openapi(self) -> dict[str, Any]:
        """The OpenAPI document of the server."""
        return cast("dict[str, Any]", self._transport.call("openapi"))

    def query(self, query: Query) -> QueryPage:
        """One page of the mirror: ``{"records": [...], "cursor": "…"}``."""
        return cast(QueryPage, self._transport.call("query", body=query))

    def __repr__(self) -> str:
        # No header and no callable shows in a log or a console.
        return f"<BiscuitClient base_url={self.base_url!r}>"
