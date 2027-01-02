# @biscuit-ts/test-support

## 0.2.0

### Patch Changes

- 917ab01: The checks for a leak also find a secret that JSON escapes, for example a private key with line
  breaks. `data` with a NaN, a Map or a function is not plain JSON. The fake service answers `fail`
  for a route of another origin with a parameter, follows `strict: false` for GraphQL, and reads the
  short form of a query with a field named `query`. The OpenAPI check keeps definitions with almost
  the same name apart. The suite names the GraphQL operation that has no route.
- Updated dependencies [39e0387]
  - @biscuit-ts/core@0.2.0

## 0.1.0

### Minor Changes

- f4446c8: First 0.x preview.

### Patch Changes

- Updated dependencies [f4446c8]
  - @biscuit-ts/core@0.1.0
