---
"@biscuit-ts/lumberyard": patch
---

A `Retry-After` header with a number that is too large does not throw a `RangeError`. A note with a
status that Lumberyard does not know always has the state `open`.
