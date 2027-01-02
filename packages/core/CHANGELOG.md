# @biscuit-ts/core

## 0.2.0

### Patch Changes

- 39e0387: A token refresh that the network stops keeps the grant. A 2xx response that ends early is an
  `UPSTREAM` error, not an empty success. An approved action that ran is not marked `failed` when the
  store cannot write its result. A `Retry-After` or `expires_in` that no date can hold does not throw.
  An input key such as `constructor` goes to the body of a REST operation.

## 0.1.0

### Minor Changes

- f4446c8: First 0.x preview.
