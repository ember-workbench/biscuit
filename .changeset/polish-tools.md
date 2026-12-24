---
"@biscuit-ts/tools": patch
---

An output that is longer than a small `maxResultBytes` (below about 300) does not run for ever. An
object that is in an output two times stays in both places, and a date that is not valid is `null`.
