---
'@biscuit-ts/slack': patch
---

A token refresh that fails for a time (a rate limit, an internal error, an answer that is not JSON)
keeps the connection. A text of many open mentions does not block the server. An upload that is not
base64 is refused. A time that no date can hold gives no time, and not a `RangeError`. A refreshed
token with no time does not keep the time of the old one.
