"""The client against packages/server/openapi.json, the source of truth of the API."""

from __future__ import annotations

from collections.abc import Callable
from functools import reduce
from typing import get_args
from urllib.parse import parse_qsl

import pytest

from biscuit_django import NOT_CALLED, OPERATIONS, BiscuitClient, types

from . import openapi
from .conftest import StubServer, fixture

# One call of each client method, with arguments that fill each field of the request.
CALLS: dict[str, Callable[[BiscuitClient], object]] = {
    "health": lambda c: c.health(),
    "openapi": lambda c: c.openapi(),
    "listConnectors": lambda c: c.connectors.list(),
    "listActions": lambda c: c.actions.list(
        connector="github", risk="write", search="issue", limit=10, cursor="c1"
    ),
    "getAction": lambda c: c.actions.get("github.issues.create"),
    "runAction": lambda c: c.actions.run(
        "github.issues.create", {"title": "Bug"}, connection_id="con_1"
    ),
    "query": lambda c: c.query(
        {
            "connectors": ["github"],
            "type": "work-item",
            "shared": True,
            "where": {"state": "open"},
            "search": "bug",
            "ids": ["a/b#12"],
            "linkedTo": {"connector": "linear", "type": "issue", "id": "LIN-7"},
            "updatedSince": "2026-12-01T00:00:00.000Z",
            "limit": 5,
            "cursor": "c1",
            "order": "updated-desc",
        }
    ),
    "getRecord": lambda c: c.records.get({"connector": "github", "type": "issue", "id": "a/b#12"}),
    "getRecordLinks": lambda c: c.records.links(
        {"connector": "github", "type": "issue", "id": "a/b#12"}
    ),
    "listApprovals": lambda c: c.approvals.list(state="pending"),
    "getApproval": lambda c: c.approvals.get("apr_1"),
    "approveApproval": lambda c: c.approvals.approve("apr_1"),
    "rejectApproval": lambda c: c.approvals.reject("apr_1", "Not now."),
    "listConnections": lambda c: c.connections.list(connector="github"),
    "getConnection": lambda c: c.connections.get("con_1"),
    "removeConnection": lambda c: c.connections.remove("con_1"),
    "startConnection": lambda c: c.connections.start(
        "github", kind="user", settings={"baseUrl": "https://ghe.example.com"}
    ),
    "createConnectionWithToken": lambda c: c.connections.create_with_token(
        "linear",
        token="lin_api_x",
        kind="install",
        extra={"team": "T1"},
        settings={"baseUrl": "https://linear.example.com"},
    ),
}


def test_each_operation_of_the_document_is_known() -> None:
    known = [*OPERATIONS, *NOT_CALLED]
    assert sorted(known) == sorted(route.id for route in openapi.routes())
    assert sorted(NOT_CALLED) == ["completeConnection", "receiveWebhook"]


def test_each_operation_has_the_method_and_the_path_of_the_document() -> None:
    for operation in OPERATIONS.values():
        route = openapi.route(operation.id)
        assert (operation.method, operation.path) == (route.method, route.path), operation.id


def test_each_operation_has_a_client_method_and_a_call(client: BiscuitClient) -> None:
    assert sorted(CALLS) == sorted(OPERATIONS)
    for operation in OPERATIONS.values():
        *groups, name = operation.client_method.split(".")
        owner = reduce(getattr, groups, client)
        assert callable(getattr(owner, name)), operation.client_method


def test_the_callback_url_is_the_route_that_the_browser_calls(
    client: BiscuitClient, stub: StubServer
) -> None:
    path = client.connections.callback_url("github").removeprefix(stub.base_url)
    assert openapi.route("completeConnection").pattern.fullmatch(path)


@pytest.mark.parametrize("operation", sorted(CALLS))
def test_the_request_is_the_one_of_the_document(
    client: BiscuitClient, stub: StubServer, operation: str
) -> None:
    route = openapi.route(operation)
    CALLS[operation](client)
    seen = stub.last
    assert seen.operation == operation
    assert seen.method == route.method
    sent = [name for name, _ in parse_qsl(seen.query or "")]
    # The call fills each field, so the client knows each parameter of the document.
    assert sorted(sent) == sorted(route.query_names)
    if route.request_schema is None or seen.body is None:
        assert seen.body is None
        return
    assert seen.headers["content-type"] == "application/json"
    assert openapi.issues(route.request_schema, seen.json) == []
    assert sorted(seen.json) == sorted(route.request_schema["properties"])


@pytest.mark.parametrize("operation", sorted(CALLS))
def test_each_fixture_fits_the_schema_of_the_document(operation: str) -> None:
    route = openapi.route(operation)
    assert sorted(openapi.fixtures()["responses"][operation]) == sorted(route.statuses)
    for status in route.statuses:
        schema = route.response_schema(status)
        body = fixture(operation, status)
        if schema is None:
            assert body is None
        else:
            assert openapi.issues(schema, body) == []


def test_each_problem_fixture_fits_the_schema_and_the_table() -> None:
    table = openapi.document()["x-biscuit-problems"]
    problems = openapi.fixtures()["problems"]
    assert sorted(problems) == sorted(table)
    for code, problem in problems.items():
        assert openapi.issues(openapi.schema("Problem"), problem) == [], code
        assert {key: problem[key] for key in ("status", "title")} == table[code], code
        assert problem["code"] == code


def test_a_fixture_that_does_not_fit_is_found() -> None:
    broken = {"approval": {"id": 7}}
    schema = openapi.route("getApproval").response_schema(200)
    assert schema is not None
    assert openapi.issues(schema, broken) != []


def test_the_ruby_gem_has_the_same_fixtures() -> None:
    if not openapi.RUBY_FIXTURES.exists():
        pytest.skip("The Ruby gem is not in this checkout.")
    assert openapi.RUBY_FIXTURES.read_bytes() == openapi.FIXTURES.read_bytes()


def test_the_shared_types_are_the_ones_of_the_document() -> None:
    record = openapi.document()["components"]["schemas"]["StoredRecord"]
    shared = record["properties"]["shared"]["properties"]["type"]["enum"]
    assert sorted(get_args(types.SharedType)) == sorted(shared)
