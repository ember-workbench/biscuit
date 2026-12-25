---
"@biscuit-ts/server": patch
---

The handler stops the read of a body with no declared length at `maxBodyBytes`, also on the MCP endpoint. An `async` `onError` hook that fails does not stop the process any more.
