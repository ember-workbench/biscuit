---
"@biscuit-ts/codegen": patch
---

A body property with a name such as `constructor` now goes to the top level of the input. A summary or a description of spaces only counts as no text. `biscuit-codegen --config` with no value now fails and does not use the default config.
