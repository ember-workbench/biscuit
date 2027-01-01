"""The Django parts: the ``BISCUIT`` setting, ``get_client`` and ``client_for``."""

from __future__ import annotations

from typing import Any

import pytest
from django.contrib.auth.models import AnonymousUser, User
from django.core import checks
from django.http import HttpRequest
from django.test import RequestFactory

from biscuit_django import (
    BiscuitClient,
    ConfigurationError,
    Request,
    RunPending,
    ServerError,
    Token,
    client_for,
    get_client,
)
from biscuit_django.apps import check_settings

from . import settings as test_settings
from .conftest import StubServer, fixture


@pytest.fixture
def biscuit(settings: Any, stub: StubServer) -> dict[str, Any]:
    """The ``BISCUIT`` setting of one test, with the URL of the stub."""
    settings.BISCUIT = {**test_settings.BISCUIT, "base_url": stub.base_url}
    found: dict[str, Any] = settings.BISCUIT
    return found


def request_of(user: object | None = None, **headers: str) -> HttpRequest:
    request = RequestFactory().get("/", headers=headers)
    if user is not None:
        request.user = user  # type: ignore[assignment]
    return request


def caller_of(stub: StubServer, token: Token) -> dict[str, Any]:
    return token.verify(stub.last.headers["authorization"].split()[1])


@pytest.mark.usefixtures("biscuit")
def test_get_client_signs_for_the_tenant_and_the_user(stub: StubServer, token: Token) -> None:
    client = get_client(request_of(User(pk=42), **{"x-org": "acme"}))
    result = client.actions.run("github.issues.create", {"title": "Bug"})
    assert result.done
    payload = caller_of(stub, token)
    assert (payload["tenant"], payload["sub"]) == ("acme", "42")
    assert stub.last.json == {"input": {"title": "Bug"}}


@pytest.mark.usefixtures("biscuit")
def test_get_client_gives_the_pending_approval_of_a_run(stub: StubServer) -> None:
    stub.answer("runAction", 202, fixture("runAction", 202))
    result = get_client(request_of(User(pk=42), **{"x-org": "acme"})).actions.run("github.x.y")
    assert isinstance(result, RunPending) and result.approval["id"] == "apr_1"


@pytest.mark.usefixtures("biscuit")
@pytest.mark.parametrize("user", [None, AnonymousUser()])
def test_get_client_with_no_user_signs_for_the_tenant(
    stub: StubServer, token: Token, user: object | None
) -> None:
    get_client(request_of(user, **{"x-org": "acme"})).health()
    payload = caller_of(stub, token)
    assert payload["tenant"] == "acme"
    assert "sub" not in payload


@pytest.mark.usefixtures("biscuit")
def test_get_client_gives_one_client_for_each_request() -> None:
    request = request_of(User(pk=1), **{"x-org": "acme"})
    assert get_client(request) is get_client(request)
    assert get_client(request_of(User(pk=1), **{"x-org": "acme"})) is not get_client(request)


@pytest.mark.usefixtures("biscuit")
def test_get_client_raises_with_no_tenant_and_sends_nothing(stub: StubServer) -> None:
    with pytest.raises(ConfigurationError, match="tenant"):
        get_client(request_of(User(pk=42)))
    assert stub.requests == []


def test_get_client_raises_with_no_tenant_of(biscuit: dict[str, Any]) -> None:
    del biscuit["tenant_of"]
    with pytest.raises(ConfigurationError, match="tenant_of"):
        get_client(request_of(User(pk=42), **{"x-org": "acme"}))


def test_user_id_of_and_tenant_of_can_be_callables(
    biscuit: dict[str, Any], stub: StubServer, token: Token
) -> None:
    biscuit["tenant_of"] = lambda request: "org-7"
    biscuit["user_id_of"] = lambda request: "service"
    get_client(request_of()).health()
    payload = caller_of(stub, token)
    assert (payload["tenant"], payload["sub"]) == ("org-7", "service")


def test_user_id_of_gets_the_request(
    biscuit: dict[str, Any], stub: StubServer, token: Token
) -> None:
    biscuit["user_id_of"] = lambda request: request.headers["x-user"]
    get_client(request_of(**{"x-org": "acme", "x-user": "u-9"})).health()
    assert caller_of(stub, token)["sub"] == "u-9"


def test_auth_for_replaces_the_token(biscuit: dict[str, Any], stub: StubServer) -> None:
    def auth_for(request: HttpRequest) -> Any:
        key = request.headers["x-key"]
        return lambda _: {"x-api-key": key}

    biscuit["auth_for"] = auth_for
    del biscuit["secret"]
    get_client(request_of(**{"x-key": "k1"})).health()
    assert stub.last.headers["x-api-key"] == "k1"
    assert "authorization" not in stub.last.headers


def test_the_token_claims_come_from_the_setting(biscuit: dict[str, Any], stub: StubServer) -> None:
    biscuit.update(audience="biscuit-staging", token_ttl=300)
    client_for("acme").health()
    signer = Token(test_settings.BISCUIT_TEST_SECRET, audience="biscuit-staging", ttl=300)
    payload = signer.verify(stub.last.headers["authorization"].split()[1])
    assert payload["exp"] - payload["iat"] == 300


@pytest.mark.usefixtures("biscuit")
def test_a_token_has_60_seconds_with_no_setting(stub: StubServer, token: Token) -> None:
    client_for("acme").health()
    payload = caller_of(stub, token)
    assert payload["exp"] - payload["iat"] == 60


@pytest.mark.usefixtures("biscuit")
def test_client_for_a_tenant_a_user_or_an_auth(stub: StubServer, token: Token) -> None:
    client_for("acme", 7, claims={"role": "admin"}).health()
    payload = caller_of(stub, token)
    assert (payload["tenant"], payload["sub"], payload["claims"]) == (
        "acme",
        "7",
        {"role": "admin"},
    )

    def auth(_request: Request) -> dict[str, str]:
        return {"x-one": "1"}

    client_for(auth=auth).health()
    assert stub.last.headers["x-one"] == "1"
    client_for().health()
    assert "authorization" not in stub.last.headers
    with pytest.raises(ValueError, match="not both"):
        client_for("acme", auth=auth)


def test_the_client_options_come_from_the_setting(
    biscuit: dict[str, Any], stub: StubServer
) -> None:
    biscuit.update(retries=0, headers={"x-app": "shop"})
    stub.answer("health", 503)
    with pytest.raises(ServerError):
        client_for().health()
    assert len(stub.requests) == 1
    assert stub.last.headers["x-app"] == "shop"
    assert client_for()._transport._options.timeout == 12


def test_a_missing_or_wrong_setting_is_refused(settings: Any, biscuit: dict[str, Any]) -> None:
    biscuit["base_uri"] = "x"
    with pytest.raises(ConfigurationError, match="base_uri"):
        client_for()
    settings.BISCUIT = {"secret": test_settings.BISCUIT_TEST_SECRET}
    with pytest.raises(ConfigurationError, match="base_url"):
        client_for("acme")
    settings.BISCUIT = {"base_url": "https://app.example.com/biscuit"}
    with pytest.raises(ConfigurationError, match="secret"):
        client_for("acme")
    del settings.BISCUIT
    with pytest.raises(ConfigurationError, match="BISCUIT"):
        client_for()


def test_the_system_check(settings: Any, biscuit: dict[str, Any]) -> None:
    assert check_settings() == []
    assert checks.run_checks() == []
    biscuit["secret"] = "short"
    found = check_settings()
    assert [error.id for error in found] == ["biscuit_django.E001"]
    assert "short" not in found[0].msg
    # `manage.py check` runs it too.
    assert checks.run_checks() == found
    settings.BISCUIT = {"base_url": "https://app.example.com/biscuit", "auth_for": lambda r: None}
    assert check_settings() == []
    settings.BISCUIT = {
        "base_url": "https://app.example.com/biscuit",
        "secret": test_settings.BISCUIT_TEST_SECRET,
    }
    assert "tenant_of" in check_settings()[0].msg


def test_the_client_needs_no_configured_django(stub: StubServer) -> None:
    assert isinstance(BiscuitClient(stub.base_url), BiscuitClient)
