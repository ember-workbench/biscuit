# @biscuit-ts/slack

## 0.2.0

### Patch Changes

- 6abe8e0: A token refresh that fails for a time (a rate limit, an internal error, an answer that is not JSON)
  keeps the connection. A text of many open mentions does not block the server. An upload that is not
  base64 is refused. A time that no date can hold gives no time, and not a `RangeError`. A refreshed
  token with no time does not keep the time of the old one.
- Updated dependencies [39e0387]
  - @biscuit-ts/core@0.2.0

## 0.1.0

### Minor Changes

- f4446c8: First 0.x preview.

### Patch Changes

- Updated dependencies [f4446c8]
  - @biscuit-ts/core@0.1.0
