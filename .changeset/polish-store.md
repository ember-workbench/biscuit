---
"@biscuit-ts/store": patch
---

A record with half of a surrogate pair, or with a NUL in a key of its data, does not make a sync batch fail any more. `updateApproval` gives `INVALID` for each unknown state.
