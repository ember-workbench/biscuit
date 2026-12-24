"""Each method of the client, against the stub server."""

from __future__ import annotations

from typing import Any

import pytest

from biscuit_django import (
    BiscuitClient,
    ConfigurationError,
    ForbiddenError,
    InvalidResponseError,
)
from biscuit_django.types import RecordRef, RunDone, RunPending

from .conftest import StubServer, fixture

REF: RecordRef = {"connector": "github", "type": "issue", "id": "a/b#12"}


def test_health_and_openapi(client: BiscuitClient, stub: StubServer) -> None:
    assert client.health() == {"status": "ok"}
    assert client.openapi()["openapi"] == "3.1.0"
    assert [(r.method, r.path) for r in stub.requests] == [
        ("GET", "/biscuit/health"),
        ("GET", "/biscuit/openapi.json"),
    ]


def test_connectors_list(client: BiscuitClient) -> None:
    assert client.connectors.list() == fixture("listConnectors", 200)["connectors"]


def test_connectors_list_gives_the_native_types(client: BiscuitClient) -> None:
    types = client.connectors.list()[0]["nativeTypes"]
    assert {"name": "pull_request", "title": "Pull request", "shared": "work-item"} in types
    assert {"name": "label", "title": "Label"} in types


def test_actions_list_sends_the_filters(client: BiscuitClient, stub: StubServer) -> None:
    page = client.actions.list(
        connector="github", risk="write", search="create issue", limit=10, cursor="c 1"
    )
    assert page["total"] == 2
    assert stub.last.query == "connector=github&risk=write&search=create+issue&limit=10&cursor=c+1"


def test_actions_list_with_no_filter_sends_no_query(
    client: BiscuitClient, stub: StubServer
) -> None:
    client.actions.list()
    assert stub.last.query is None


def test_an_empty_filter_is_not_sent(client: BiscuitClient, stub: StubServer) -> None:
    client.actions.list(search="", limit=0)
    assert stub.last.query == "limit=0"


def test_actions_all_walks_each_page(client: BiscuitClient, stub: StubServer) -> None:
    first, second = fixture("listActions", 200)["actions"]
    stub.answer("listActions", 200, {"actions": [first], "total": 2, "cursor": "p2"})
    stub.answer("listActions", 200, {"actions": [second], "total": 2})
    names = [action["name"] for action in client.actions.all(connector="github")]
    assert names == ["github.issues.create", "github.issues.list"]
    assert [r.query for r in stub.requests] == ["connector=github", "connector=github&cursor=p2"]


def test_actions_get(client: BiscuitClient, stub: StubServer) -> None:
    assert client.actions.get("github.issues.create")["risk"] == "write"
    assert stub.last.path == "/biscuit/actions/github.issues.create"


def test_run_gives_a_done_result(client: BiscuitClient, stub: StubServer) -> None:
    result = client.actions.run(
        "github.issues.create", {"repo": "a/b", "title": "Bug"}, connection_id="con_1"
    )
    assert isinstance(result, RunDone)
    assert (result.status, result.done, result.pending) == ("done", True, False)
    assert result.output == {"number": 12}
    assert result.rate_limit is not None and result.rate_limit["remaining"] == 4999
    assert stub.last.json == {"input": {"repo": "a/b", "title": "Bug"}, "connectionId": "con_1"}
    assert stub.last.headers["content-type"] == "application/json"


def test_run_gives_a_pending_result_for_a_202(client: BiscuitClient, stub: StubServer) -> None:
    stub.answer("runAction", 202, fixture("runAction", 202))
    result = client.actions.run("github.issues.create")
    assert isinstance(result, RunPending)
    assert (result.status, result.done, result.pending) == ("pending", False, True)
    assert result.approval["id"] == "apr_1"
    assert stub.last.json == {}


def test_run_result_matches_by_pattern(client: BiscuitClient) -> None:
    match client.actions.run("github.issues.create"):
        case RunDone(output=output):
            text = f"done {output['number']}"
        case RunPending():
            text = "pending"
    assert text == "done 12"


@pytest.mark.parametrize(
    "body", [{"status": "later"}, {"status": "pending"}, {"status": "x", "approval": {}}, [1]]
)
def test_run_refuses_an_answer_with_no_known_status(
    client: BiscuitClient, stub: StubServer, body: object
) -> None:
    stub.answer("runAction", 200, body)
    with pytest.raises(InvalidResponseError):
        client.actions.run("github.issues.create")


def test_query(client: BiscuitClient, stub: StubServer) -> None:
    page = client.query({"type": "issue", "where": {"state": "open"}, "limit": 5})
    assert page.get("cursor") == "next-1"
    assert page["records"][0]["id"] == "a/b#12"
    assert stub.last.json == {"type": "issue", "where": {"state": "open"}, "limit": 5}


def test_records_get_encodes_each_path_part(client: BiscuitClient, stub: StubServer) -> None:
    record = client.records.get(REF)
    assert record is not None and record.get("title") == "Bug"
    assert stub.last.path == "/biscuit/records/github/issue/a%2Fb%2312"


def test_records_get_gives_none_for_a_404(client: BiscuitClient, stub: StubServer) -> None:
    stub.problem("getRecord", "NOT_FOUND")
    assert client.records.get(REF) is None


def test_records_get_refuses_a_ref_with_a_missing_part(client: BiscuitClient) -> None:
    with pytest.raises(ValueError, match="no id"):
        client.records.get({"connector": "github", "type": "issue"})  # type: ignore[typeddict-item]


def test_records_links(client: BiscuitClient, stub: StubServer) -> None:
    assert client.records.links(REF)[0]["relation"] == "mentions"
    assert stub.last.path == "/biscuit/records/github/issue/a%2Fb%2312/links"


def test_approvals(client: BiscuitClient, stub: StubServer) -> None:
    assert len(client.approvals.list(state="pending")) == 1
    assert stub.last.query == "state=pending"
    assert client.approvals.get("apr_1")["state"] == "pending"
    assert client.approvals.approve("apr_1")["state"] == "approved"
    assert stub.last.body is None
    assert client.approvals.reject("apr_1", "Not now.")["state"] == "rejected"
    assert stub.last.json == {"reason": "Not now."}
    assert [r.path for r in stub.requests[1:]] == [
        "/biscuit/approvals/apr_1",
        "/biscuit/approvals/apr_1/approve",
        "/biscuit/approvals/apr_1/reject",
    ]


def test_reject_with_no_reason(client: BiscuitClient, stub: StubServer) -> None:
    client.approvals.reject("apr_1")
    assert stub.last.json == {}


def test_connections_list_and_get(client: BiscuitClient, stub: StubServer) -> None:
    assert client.connections.list(connector="github")[0]["id"] == "con_1"
    assert stub.last.query == "connector=github"
    assert set(client.connections.get("con_1")) == {"connection", "sync"}


def test_connections_start(client: BiscuitClient, stub: StubServer) -> None:
    assert client.connections.start("github", kind="user") == fixture("startConnection", 200)
    assert stub.last.json == {"kind": "user"}


def test_the_settings_of_a_connection_are_sent(client: BiscuitClient, stub: StubServer) -> None:
    client.connections.start("github", settings={"baseUrl": "https://ghe.example.com"})
    assert stub.last.json == {"settings": {"baseUrl": "https://ghe.example.com"}}
    client.connections.create_with_token(
        "linear", token="lin_api_x", settings={"baseUrl": "https://l.example.com"}
    )
    assert stub.last.json == {
        "token": "lin_api_x",
        "settings": {"baseUrl": "https://l.example.com"},
    }
    client.connections.create_with_token("linear", token="lin_api_x")
    assert stub.last.json == {"token": "lin_api_x"}


def test_refused_settings_raise(client: BiscuitClient, stub: StubServer) -> None:
    stub.problem("startConnection", "FORBIDDEN")
    with pytest.raises(ForbiddenError) as raised:
        client.connections.start("github", settings={"baseUrl": "https://ghe.example.com"})
    assert raised.value.status == 403


def test_callback_url_is_not_fetched(client: BiscuitClient, stub: StubServer) -> None:
    expected = f"{stub.base_url}/connections/github/callback"
    assert client.connections.callback_url("github") == expected
    assert stub.requests == []


def test_create_with_token(client: BiscuitClient, stub: StubServer) -> None:
    made = client.connections.create_with_token(
        "linear", token="lin_api_x", kind="install", extra={"team": "T1"}
    )
    assert made["id"] == "con_2"
    assert stub.last.json == {"token": "lin_api_x", "kind": "install", "extra": {"team": "T1"}}


def test_connections_remove(client: BiscuitClient, stub: StubServer) -> None:
    client.connections.remove("con_1")
    assert (stub.last.method, stub.last.path) == ("DELETE", "/biscuit/connections/con_1")


def test_an_empty_path_part_is_refused(client: BiscuitClient, stub: StubServer) -> None:
    with pytest.raises(ValueError, match="empty"):
        client.actions.get("")
    assert stub.requests == []


@pytest.mark.parametrize("part", [".", ".."])
def test_a_path_part_that_names_a_folder_is_refused(
    client: BiscuitClient, stub: StubServer, part: str
) -> None:
    # The server resolves `/records/a/b/..` to another route.
    with pytest.raises(ValueError, match="path part"):
        client.records.get({"connector": "a", "type": "b", "id": part})
    assert stub.requests == []


def test_a_base_url_with_a_slash_at_the_end(stub: StubServer) -> None:
    BiscuitClient(f"{stub.base_url}/").health()
    assert stub.last.path == "/biscuit/health"


@pytest.mark.parametrize(
    "url",
    [
        "",
        None,
        "app.example.com/biscuit",
        "ftp://app.example.com",
        "https://",
        "https://[",
        "https://user:pw@app.example.com/b",
        "https://user@app.example.com/b",
    ],
)
def test_a_wrong_base_url_is_refused(url: Any) -> None:
    with pytest.raises(ConfigurationError):
        BiscuitClient(url)
