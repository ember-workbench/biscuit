# @biscuit-ts/dovetail

## 0.2.0

### Patch Changes

- abc8966: `liveMirror` removes a resource from its rooms when the `resource` option does not make it any more,
  for example for a record that became private. It stays when another record of the room makes the same
  resource. A resource that is not JSON goes to `onError`, and it does not stop the process or the rest
  of the batch.
- Updated dependencies [39e0387]
  - @biscuit-ts/core@0.2.0

## 0.1.0

### Minor Changes

- f4446c8: First 0.x preview.

### Patch Changes

- Updated dependencies [f4446c8]
  - @biscuit-ts/core@0.1.0
