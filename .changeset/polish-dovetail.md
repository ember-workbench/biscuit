---
"@biscuit-ts/dovetail": patch
---

`liveMirror` removes a resource from its rooms when the `resource` option does not make it any more,
for example for a record that became private. It stays when another record of the room makes the same
resource. A resource that is not JSON goes to `onError`, and it
does not stop the process or the rest of the batch.
