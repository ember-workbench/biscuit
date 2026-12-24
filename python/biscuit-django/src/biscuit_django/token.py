"""Short-lived signed tokens that tell the Biscuit server who the caller is.

A token is a JWT with HMAC-SHA256 (HS256). The Django app and the Node process share the
secret. The ``authenticate`` hook of the server verifies the token: the README has that code.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import math
import time
from collections.abc import Callable, Mapping
from typing import Any

from .errors import ConfigurationError, TokenError

HEADER = {"alg": "HS256", "typ": "JWT"}
# RFC 7518, section 3.2: a key of HS256 has 256 bits or more.
MIN_SECRET_BYTES = 32


def _encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _json(value: Mapping[str, Any]) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def _decode(part: str) -> dict[str, Any]:
    try:
        raw = base64.b64decode(part + "=" * (-len(part) % 4), altchars=b"-_", validate=True)
        parsed = json.loads(raw)
    except (binascii.Error, ValueError) as error:
        raise TokenError("The token is not a JWT.") from error
    if not isinstance(parsed, dict):
        raise TokenError("The token is not a JWT.")
    return parsed


def _parts(token: object) -> list[str]:
    """The three parts of a JWT."""
    # A character that is not ASCII is in no JWT, and the digest cannot read it.
    parts = token.split(".") if isinstance(token, str) and token.isascii() else []
    if len(parts) != 3:
        raise TokenError("The token is not a JWT.")
    return parts


def _is_after(expires: object, now: float | None) -> bool:
    """``True`` for a whole number of seconds after now."""
    return type(expires) is int and expires > int(time.time() if now is None else now)


class Token:
    """Signs and verifies the caller tokens of one secret.

    >>> token = Token(secret)
    >>> client = BiscuitClient(url, auth=token.auth(tenant="acme", user_id="42"))
    """

    def __init__(self, secret: str | bytes, *, audience: str = "biscuit", ttl: float = 60) -> None:
        key = secret.encode("utf-8") if isinstance(secret, str) else secret
        if not isinstance(key, bytes) or len(key) < MIN_SECRET_BYTES:
            raise ConfigurationError(f"The Biscuit secret needs {MIN_SECRET_BYTES} bytes or more.")
        if isinstance(ttl, bool) or not isinstance(ttl, int | float) or not 0 < ttl < math.inf:
            raise ConfigurationError("The token lifetime must be a positive number.")
        self._secret = key
        self.audience = audience
        self.ttl = ttl

    def sign(
        self,
        *,
        tenant: str,
        user_id: object | None = None,
        claims: Mapping[str, Any] | None = None,
        now: float | None = None,
    ) -> str:
        """A token for one caller. ``user_id`` goes in ``sub``. ``claims`` goes in ``claims``."""
        if not tenant:
            raise ValueError("A token needs a tenant.")
        issued = int(time.time() if now is None else now)
        payload: dict[str, Any] = {
            "tenant": str(tenant),
            "aud": self.audience,
            "iat": issued,
            "exp": issued + math.ceil(self.ttl),
        }
        if user_id is not None:
            payload["sub"] = str(user_id)
        if claims is not None:
            payload["claims"] = dict(claims)
        signing_input = f"{_encode(_json(HEADER))}.{_encode(_json(payload))}"
        return f"{signing_input}.{_encode(self._digest(signing_input))}"

    def auth(
        self, *, tenant: str, user_id: object | None = None, claims: Mapping[str, Any] | None = None
    ) -> Callable[[object], dict[str, str]]:
        """A callable for ``BiscuitClient(auth=...)``. It signs a new token for each request."""
        if not tenant:
            raise ValueError("A token needs a tenant.")

        def headers(_request: object) -> dict[str, str]:
            signed = self.sign(tenant=tenant, user_id=user_id, claims=claims)
            return {"authorization": f"Bearer {signed}"}

        return headers

    def verify(self, token: str, *, now: float | None = None) -> dict[str, Any]:
        """The payload of a token of this secret. Raises ``TokenError`` for each other token."""
        head, body, signature = _parts(token)
        if not hmac.compare_digest(_encode(self._digest(f"{head}.{body}")), signature):
            raise TokenError("The token signature is wrong.")
        if _decode(head) != HEADER:
            raise TokenError("The token algorithm is not HS256.")
        payload = _decode(body)
        if not _is_after(payload.get("exp"), now):
            raise TokenError("The token has expired.")
        if payload.get("aud") != self.audience:
            raise TokenError("The token is for another audience.")
        return payload

    def __repr__(self) -> str:
        # The secret never shows in a log or a console.
        return f"<Token audience={self.audience!r} ttl={self.ttl}>"

    def _digest(self, text: str) -> bytes:
        return hmac.new(self._secret, text.encode("ascii"), hashlib.sha256).digest()
