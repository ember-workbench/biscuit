---
"@biscuit-ts/ical": patch
---

`writeICalendar` writes one `RDATE` or `EXDATE` line for each form of a time, and it drops a line end
in a URL, an address or a rule. `parseICalendar` and `expandEvents` refuse a rule with an empty value
in a list, such as `BYHOUR=`.
