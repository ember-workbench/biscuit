# @biscuit-ts/github

## 0.2.0

### Patch Changes

- 87e30e6: The error of a connect does not hold the token. The sync reads the pull requests of a repository
  that has its issues turned off. A GraphQL answer about a used-up rate limit is `RATE_LIMITED`. A
  time that no date can hold gives no time, and not a `RangeError`. A record id with a part `.` or
  `..` sends no request. A `backfillDays` with a start before 1970 reads the whole history.
- Updated dependencies [39e0387]
  - @biscuit-ts/core@0.2.0

## 0.1.0

### Minor Changes

- f4446c8: First 0.x preview.

### Patch Changes

- Updated dependencies [f4446c8]
  - @biscuit-ts/core@0.1.0
