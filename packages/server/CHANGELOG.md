# @biscuit-ts/server

## 0.2.0

### Patch Changes

- b3b12b0: The handler stops the read of a body with no declared length at `maxBodyBytes`, also on the MCP endpoint. An `async` `onError` hook that fails does not stop the process any more.
- Updated dependencies [39e0387]
- Updated dependencies [d5b9ccc]
  - @biscuit-ts/core@0.2.0
  - @biscuit-ts/mcp@0.2.0

## 0.1.0

### Minor Changes

- f4446c8: First 0.x preview.

### Patch Changes

- Updated dependencies [f4446c8]
  - @biscuit-ts/core@0.1.0
  - @biscuit-ts/mcp@0.1.0
