# Changelog

## Unreleased

- The first version: the client of each route of the Biscuit server, the caller token, the
  errors, the `BISCUIT` setting, `get_client` and `client_for`. It is not published.
- `settings` for `connections.start` and `connections.create_with_token`, and `nativeTypes` in
  each connector of `connectors.list`, as the server has them.
- `Token.verify` raises `TokenError` for a text with a character that is not ASCII. `Token` refuses
  a lifetime that is not a finite number.
- An error answer that is cut keeps its status. A 2xx answer with no value of the route raises
  `InvalidResponseError`.
- A path part `.` or `..` raises `ValueError`. The shared type `event` is in the types.
