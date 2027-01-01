"""The signed caller token."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
from typing import Any

import pytest

from biscuit_django import ConfigurationError, Token, TokenError

from .settings import BISCUIT_TEST_SECRET

NOW = 1_800_000_000


def decode(part: str) -> Any:
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))


def encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def test_sign_makes_a_jwt_with_hs256(token: Token) -> None:
    head, body, signature = token.sign(tenant="acme", user_id=42, now=NOW).split(".")
    assert decode(head) == {"alg": "HS256", "typ": "JWT"}
    assert decode(body) == {
        "tenant": "acme",
        "sub": "42",
        "aud": "biscuit",
        "iat": NOW,
        "exp": NOW + 60,
    }
    digest = hmac.new(BISCUIT_TEST_SECRET.encode(), f"{head}.{body}".encode(), hashlib.sha256)
    assert signature == encode(digest.digest())


def test_sign_matches_a_known_vector() -> None:
    # Made with `CompactSign` of the `jose` package of Node (6.3.1), for the same bytes and
    # secret. The Ruby gem has the same vector.
    token = Token("spec-secret-spec-secret-spec-secret-0123")
    assert token.sign(tenant="acme", user_id="42", now=NOW) == (
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9."
        "eyJ0ZW5hbnQiOiJhY21lIiwiYXVkIjoiYmlzY3VpdCIsImlhdCI6MTgwMDAwMDAwMCwiZXhwIjoxODAwMDAwMDYwLCJzdWIiOiI0MiJ9."
        "yi4cxNm_NGCgIgfGirK9N5Cjyc1VvkL35NljMP073XQ"
    )


def test_a_token_of_the_tenant_has_no_user(token: Token) -> None:
    payload = token.verify(token.sign(tenant="acme", claims={"role": "admin"}, now=NOW), now=NOW)
    assert "sub" not in payload
    assert payload["claims"] == {"role": "admin"}


def test_the_lifetime_and_the_audience(token: Token) -> None:
    custom = Token(BISCUIT_TEST_SECRET, ttl=300, audience="biscuit-staging")
    payload = custom.verify(custom.sign(tenant="acme", now=NOW), now=NOW)
    assert (payload["exp"], payload["aud"]) == (NOW + 300, "biscuit-staging")
    with pytest.raises(TokenError, match="audience"):
        token.verify(custom.sign(tenant="acme", now=NOW), now=NOW)


@pytest.mark.parametrize(("ttl", "seconds"), [(0.5, 1), (1, 1), (1.5, 2)])
def test_a_short_lifetime_goes_up_to_a_whole_second(ttl: float, seconds: int) -> None:
    custom = Token(BISCUIT_TEST_SECRET, ttl=ttl)
    assert custom.verify(custom.sign(tenant="acme", now=NOW), now=NOW)["exp"] == NOW + seconds


def test_a_token_needs_a_tenant(token: Token) -> None:
    with pytest.raises(ValueError, match="tenant"):
        token.sign(tenant="")
    with pytest.raises(ValueError, match="tenant"):
        token.auth(tenant="")


def test_the_secret_needs_32_bytes_and_is_not_repeated() -> None:
    with pytest.raises(ConfigurationError) as caught:
        Token("short-secret")
    Token("s" * 32)
    with pytest.raises(ConfigurationError):
        Token("s" * 31)
    assert "short-secret" not in str(caught.value)
    with pytest.raises(ConfigurationError):
        Token(None)  # type: ignore[arg-type]
    for ttl in (0, -1, True, "60", float("nan"), float("inf")):
        with pytest.raises(ConfigurationError):
            Token(BISCUIT_TEST_SECRET, ttl=ttl)  # type: ignore[arg-type]
    assert Token(BISCUIT_TEST_SECRET.encode()).sign(tenant="a", now=NOW) == Token(
        BISCUIT_TEST_SECRET
    ).sign(tenant="a", now=NOW)


def test_verify_refuses_an_expired_token(token: Token) -> None:
    signed = token.sign(tenant="acme", user_id="42", now=NOW)
    assert token.verify(signed, now=NOW + 59)["tenant"] == "acme"
    with pytest.raises(TokenError, match="expired"):
        token.verify(signed, now=NOW + 60)


def test_verify_refuses_a_token_of_another_secret(token: Token) -> None:
    other = Token(BISCUIT_TEST_SECRET[::-1]).sign(tenant="acme", now=NOW)
    with pytest.raises(TokenError, match="signature"):
        token.verify(other, now=NOW)


def test_verify_refuses_a_changed_payload(token: Token) -> None:
    head, _, signature = token.sign(tenant="acme", now=NOW).split(".")
    forged = encode(json.dumps({"tenant": "other", "aud": "biscuit", "exp": NOW * 2}).encode())
    with pytest.raises(TokenError):
        token.verify(f"{head}.{forged}.{signature}", now=NOW)


def test_verify_refuses_the_algorithm_none(token: Token) -> None:
    _, body, _ = token.sign(tenant="acme", now=NOW).split(".")
    none = encode(json.dumps({"alg": "none", "typ": "JWT"}).encode())
    with pytest.raises(TokenError):
        token.verify(f"{none}.{body}.", now=NOW)


def signed(head: dict[str, Any], payload: Any) -> str:
    """A token with a correct signature, whatever its parts are."""
    text = ".".join(encode(json.dumps(part).encode()) for part in (head, payload))
    digest = hmac.new(BISCUIT_TEST_SECRET.encode(), text.encode(), hashlib.sha256)
    return f"{text}.{encode(digest.digest())}"


def test_verify_reads_each_part_after_the_signature(token: Token) -> None:
    head = {"alg": "HS256", "typ": "JWT"}
    payload = {"tenant": "acme", "aud": "biscuit", "exp": NOW + 1}
    assert token.verify(signed(head, payload), now=NOW) == payload
    with pytest.raises(TokenError, match="HS256"):
        token.verify(signed({**head, "alg": "none"}, payload), now=NOW)
    with pytest.raises(TokenError, match="not a JWT"):
        token.verify(signed(head, ["acme"]), now=NOW)
    for expires in (None, True, str(NOW + 1), NOW + 1.5):
        with pytest.raises(TokenError, match="expired"):
            token.verify(signed(head, {**payload, "exp": expires}), now=NOW)


def test_verify_reads_the_characters_of_url_safe_base64(token: Token) -> None:
    # Standard base64 has `+` and `/` in the place of `-` and `_`.
    made = token.sign(tenant="a>>>b???c", user_id="ÿÿÿ", now=NOW)
    body = made.split(".")[1]
    assert "-" in body and "_" in body
    payload = token.verify(made, now=NOW)
    assert (payload["tenant"], payload["sub"]) == ("a>>>b???c", "ÿÿÿ")


def test_verify_refuses_a_part_with_a_character_that_is_not_base64(token: Token) -> None:
    head, body, _ = token.sign(tenant="acme", now=NOW).split(".")
    # Four of them, so that the length of the part stays correct.
    text = f"{head}.{body[:4]}!!!!{body[4:]}"
    digest = hmac.new(BISCUIT_TEST_SECRET.encode(), text.encode(), hashlib.sha256)
    with pytest.raises(TokenError, match="not a JWT"):
        token.verify(f"{text}.{encode(digest.digest())}", now=NOW)


@pytest.mark.parametrize(
    "text", ["", "a.b", "a.b.c.d", "not a token", None, "é.b.c", "a.é.c", "a.b.é"]
)
def test_verify_refuses_a_text_that_is_no_jwt(token: Token, text: Any) -> None:
    with pytest.raises(TokenError):
        token.verify(text, now=NOW)
