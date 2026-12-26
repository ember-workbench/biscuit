"""A problem answer becomes the error of its code."""

from __future__ import annotations

import json
import socket
import threading
from datetime import UTC, datetime

import pytest

from biscuit_django import (
    ApiError,
    BiscuitClient,
    BiscuitConnectionError,
    BiscuitError,
    ForbiddenError,
    InvalidInputError,
    InvalidResponseError,
    NeedsReauthError,
    NoConnectionError,
    NoPolicyError,
    NotFoundError,
    RateLimitedError,
    RefusedError,
    ServerError,
    UnauthenticatedError,
    UpstreamError,
)
from biscuit_django.errors import parse_retry_after

from . import openapi
from .conftest import StubServer

EXPECTED: dict[str, type[ApiError]] = {
    "INVALID_INPUT": InvalidInputError,
    "UNAUTHENTICATED": UnauthenticatedError,
    "WEBHOOK_SIGNATURE": ApiError,
    "REFUSED": RefusedError,
    "NO_POLICY": NoPolicyError,
    "FORBIDDEN": ForbiddenError,
    "CSRF": ForbiddenError,
    "SESSION_MISMATCH": ForbiddenError,
    "NOT_FOUND": NotFoundError,
    "METHOD_NOT_ALLOWED": ApiError,
    "NO_CONNECTION": NoConnectionError,
    "NEEDS_REAUTH": NeedsReauthError,
    "PAYLOAD_TOO_LARGE": ApiError,
    "UNSUPPORTED_MEDIA_TYPE": ApiError,
    "RATE_LIMITED": RateLimitedError,
    "CONFIG": ServerError,
    "INTERNAL": ServerError,
    "UPSTREAM": UpstreamError,
}


def test_each_problem_code_of_the_document_has_a_class() -> None:
    assert sorted(EXPECTED) == sorted(openapi.document()["x-biscuit-problems"])


@pytest.mark.parametrize("code", sorted(EXPECTED))
def test_a_code_maps_to_its_class(client: BiscuitClient, stub: StubServer, code: str) -> None:
    stub.problem("runAction", code)
    problem = openapi.fixtures()["problems"][code]
    with pytest.raises(ApiError) as caught:
        client.actions.run("github.issues.create")
    error = caught.value
    assert type(error) is EXPECTED[code]
    assert (error.code, error.status, error.problem) == (code, problem["status"], problem)
    assert str(error) == (problem.get("detail") or problem["title"])


def test_invalid_input_gives_the_issues(client: BiscuitClient, stub: StubServer) -> None:
    stub.problem("runAction", "INVALID_INPUT")
    with pytest.raises(InvalidInputError) as caught:
        client.actions.run("github.issues.create")
    assert caught.value.errors == [{"path": "/title", "message": "Required."}]
    assert caught.value.detail == "github.issues.create: invalid input at /title."


def test_rate_limited_gives_the_retry_time(client: BiscuitClient, stub: StubServer) -> None:
    stub.problem("runAction", "RATE_LIMITED", {"retry-after": "17"})
    with pytest.raises(RateLimitedError) as caught:
        client.actions.run("github.issues.list")
    assert caught.value.retry_after == 17.0
    assert caught.value.rate_limit is not None and caught.value.rate_limit["remaining"] == 0


def test_retry_after_reads_a_date() -> None:
    now = datetime(2026, 12, 11, 10, 0, 0, tzinfo=UTC)
    assert parse_retry_after("Fri, 11 Dec 2026 10:00:30 GMT", now) == 30.0
    assert parse_retry_after("Fri, 11 Dec 2026 09:00:00 GMT", now) == 0.0
    # `-0000`: a date with no zone is UTC.
    assert parse_retry_after("Fri, 11 Dec 2026 10:00:30 -0000", now) == 30.0
    assert parse_retry_after("Fri, 11 Dec 2026 12:00:30 +0200", now) == 30.0
    assert parse_retry_after("Fri, 11 Dec 2020 10:00:30 GMT") == 0.0
    assert parse_retry_after(None) is None
    assert parse_retry_after("soon") is None


def test_upstream_gives_the_status_of_the_service(client: BiscuitClient, stub: StubServer) -> None:
    stub.problem("runAction", "UPSTREAM")
    with pytest.raises(UpstreamError) as caught:
        client.actions.run("github.issues.list")
    assert caught.value.upstream_status == 503


def test_each_error_has_one_parent() -> None:
    assert all(issubclass(found, ApiError) for found in EXPECTED.values())
    assert issubclass(ApiError, BiscuitError)


def test_an_answer_that_is_no_problem_gives_unknown(
    client: BiscuitClient, stub: StubServer
) -> None:
    stub.answer("health", 418, "<html>teapot</html>", {"content-type": "text/html"})
    with pytest.raises(ApiError) as caught:
        client.health()
    error = caught.value
    assert (type(error), error.code, error.status, error.problem) == (
        ApiError,
        "UNKNOWN",
        418,
        None,
    )
    assert str(error) == "The request failed with status 418."


def test_a_5xx_that_is_no_problem_is_a_server_error(
    client: BiscuitClient, stub: StubServer
) -> None:
    stub.answer("approveApproval", 500, {"message": "boom"})
    with pytest.raises(ServerError) as caught:
        client.approvals.approve("apr_1")
    assert caught.value.code == "UNKNOWN"


def test_a_2xx_that_is_not_json_is_refused(client: BiscuitClient, stub: StubServer) -> None:
    stub.answer("health", 200, "ok")
    with pytest.raises(InvalidResponseError):
        client.health()


def test_a_redirect_is_not_followed(client: BiscuitClient, stub: StubServer) -> None:
    stub.answer("health", 302, None, {"location": f"{stub.base_url}/connectors"})
    with pytest.raises(ApiError) as caught:
        client.health()
    assert caught.value.status == 302
    assert [r.operation for r in stub.requests] == ["health"]


@pytest.mark.parametrize("body", [{}, {"action": []}, [], "text", None])
def test_a_2xx_with_no_value_of_the_route_is_refused(
    client: BiscuitClient, stub: StubServer, body: object
) -> None:
    stub.answer("listConnectors", 200, json.dumps(body))
    with pytest.raises(InvalidResponseError, match="connectors"):
        client.connectors.list()


def cut_answer(status: str) -> tuple[str, threading.Thread]:
    """The URL of a server that sends one answer with less text than it says, then closes."""
    server = socket.create_server(("127.0.0.1", 0))

    def serve() -> None:
        with server, server.accept()[0] as found:
            found.recv(65536)
            found.sendall(f"HTTP/1.1 {status}\r\ncontent-length: 99\r\n\r\n{{".encode())

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    return f"http://127.0.0.1:{server.getsockname()[1]}", thread


def test_an_error_answer_that_is_cut_keeps_its_status() -> None:
    url, thread = cut_answer("503 Busy")
    with pytest.raises(ServerError) as caught:
        BiscuitClient(url, retries=0).health()
    thread.join()
    assert (caught.value.status, caught.value.code) == (503, "UNKNOWN")


def test_a_2xx_answer_that_is_cut_is_a_connection_error() -> None:
    url, thread = cut_answer("200 OK")
    with pytest.raises(BiscuitConnectionError, match="IncompleteRead"):
        BiscuitClient(url, retries=0).health()
    thread.join()
