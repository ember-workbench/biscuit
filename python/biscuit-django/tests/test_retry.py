"""Only a read is sent again."""

from __future__ import annotations

import socket
from collections.abc import Callable

import pytest

from biscuit_django import (
    OPERATIONS,
    BiscuitClient,
    BiscuitConnectionError,
    BiscuitTimeoutError,
    RateLimitedError,
    RefusedError,
    ServerError,
)

from .conftest import StubServer, fixture


def unavailable(stub: StubServer, operation: str, times: int) -> None:
    for _ in range(times):
        stub.answer(operation, 503, "busy", {"content-type": "text/plain"})


def closed_port() -> int:
    """A port with no server."""
    with socket.socket() as found:
        found.bind(("127.0.0.1", 0))
        port: int = found.getsockname()[1]
    return port


def test_a_read_is_sent_again_with_a_longer_wait(
    client: BiscuitClient, stub: StubServer, sleeps: list[float]
) -> None:
    unavailable(stub, "listConnectors", 2)
    assert len(client.connectors.list()) == 1
    assert len(stub.requests) == 3
    assert len(sleeps) == 2
    assert 0.125 <= sleeps[0] <= 0.25
    assert 0.25 <= sleeps[1] <= 0.5


def test_the_retries_stop(client: BiscuitClient, stub: StubServer) -> None:
    unavailable(stub, "listConnectors", 3)
    with pytest.raises(ServerError) as caught:
        client.connectors.list()
    assert caught.value.status == 503
    assert len(stub.requests) == 3


def test_a_query_is_a_read(client: BiscuitClient, stub: StubServer) -> None:
    unavailable(stub, "query", 1)
    assert "records" in client.query({"type": "issue"})
    assert len(stub.requests) == 2


def test_a_read_waits_for_retry_after(
    client: BiscuitClient, stub: StubServer, sleeps: list[float]
) -> None:
    stub.problem("getAction", "RATE_LIMITED", {"retry-after": "2"})
    client.actions.get("github.issues.list")
    assert sleeps == [2.0]


def test_the_longest_wait_is_permitted(
    client: BiscuitClient, stub: StubServer, sleeps: list[float]
) -> None:
    stub.problem("getAction", "RATE_LIMITED", {"retry-after": "5"})
    client.actions.get("github.issues.list")
    assert sleeps == [5.0]


def test_a_long_retry_after_is_not_waited_for(
    client: BiscuitClient, stub: StubServer, sleeps: list[float]
) -> None:
    stub.problem("getAction", "RATE_LIMITED", {"retry-after": "600"})
    with pytest.raises(RateLimitedError):
        client.actions.get("github.issues.list")
    assert sleeps == []


def test_a_final_answer_is_not_sent_again(client: BiscuitClient, stub: StubServer) -> None:
    stub.problem("getAction", "REFUSED")
    with pytest.raises(RefusedError):
        client.actions.get("github.issues.list")
    assert len(stub.requests) == 1


def test_a_run_is_never_sent_again(
    client: BiscuitClient, stub: StubServer, sleeps: list[float]
) -> None:
    unavailable(stub, "runAction", 1)
    with pytest.raises(ServerError):
        client.actions.run("github.issues.create", {"title": "Bug"})
    assert len(stub.requests) == 1
    assert sleeps == []


def test_a_run_is_never_sent_again_after_a_rate_limit_or_a_timeout(
    client: BiscuitClient, stub: StubServer, sleeps: list[float]
) -> None:
    stub.problem("runAction", "RATE_LIMITED", {"retry-after": "1"})
    with pytest.raises(RateLimitedError):
        client.actions.run("github.issues.create")
    stub.answer("runAction", 200, fixture("runAction", 200), delay=0.5)
    slow = BiscuitClient(stub.base_url, timeout=0.1, sleep=sleeps.append)
    with pytest.raises(BiscuitTimeoutError):
        slow.actions.run("github.issues.create")
    assert len(stub.requests) == 2
    assert sleeps == []


WRITES: dict[str, Callable[[BiscuitClient], object]] = {
    "approveApproval": lambda c: c.approvals.approve("apr_1"),
    "rejectApproval": lambda c: c.approvals.reject("apr_1"),
    "startConnection": lambda c: c.connections.start("github"),
    "createConnectionWithToken": lambda c: c.connections.create_with_token("linear", token="x"),
    "removeConnection": lambda c: c.connections.remove("con_1"),
}


@pytest.mark.parametrize("operation", sorted(WRITES))
def test_a_write_is_never_sent_again(
    client: BiscuitClient, stub: StubServer, operation: str
) -> None:
    unavailable(stub, operation, 1)
    with pytest.raises(ServerError):
        WRITES[operation](client)
    assert len(stub.requests) == 1


def test_only_the_reads_are_marked_as_safe_to_send_again() -> None:
    again = [operation for operation in OPERATIONS.values() if operation.retry]
    assert {operation.method for operation in again} == {"GET", "POST"}
    assert [operation.id for operation in again if operation.method == "POST"] == ["query"]
    assert all(o.retry for o in OPERATIONS.values() if o.method == "GET")


def test_a_slow_read_gives_a_timeout_error_after_the_retries(
    stub: StubServer, sleeps: list[float]
) -> None:
    for _ in range(3):
        stub.answer("health", 200, {"status": "ok"}, delay=0.4)
    slow = BiscuitClient(stub.base_url, timeout=0.1, sleep=sleeps.append)
    with pytest.raises(BiscuitTimeoutError, match=r"no answer in time \(health\)"):
        slow.health()
    assert len(sleeps) == 2


def test_no_server_gives_a_connection_error(sleeps: list[float]) -> None:
    down = BiscuitClient(
        f"http://127.0.0.1:{closed_port()}/biscuit", retries=1, sleep=sleeps.append
    )
    with pytest.raises(BiscuitConnectionError) as caught:
        down.health()
    assert not isinstance(caught.value, BiscuitTimeoutError)
    assert len(sleeps) == 1


def test_retries_zero_sends_one_request(stub: StubServer) -> None:
    unavailable(stub, "health", 1)
    with pytest.raises(ServerError):
        BiscuitClient(stub.base_url, retries=0).health()
    assert len(stub.requests) == 1


def test_a_connect_that_is_too_slow_is_a_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    def slow(*_args: object, **_options: object) -> None:
        raise TimeoutError

    monkeypatch.setattr(socket, "create_connection", slow)
    with pytest.raises(BiscuitTimeoutError):
        BiscuitClient("http://127.0.0.1:1", retries=0).health()
