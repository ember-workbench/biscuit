# @biscuit-ts/ical

## 0.2.0

### Patch Changes

- 9a86fe2: `writeICalendar` writes one `RDATE` or `EXDATE` line for each form of a time, and it drops a line end
  in a URL, an address or a rule. `parseICalendar` and `expandEvents` refuse a rule with an empty value
  in a list, such as `BYHOUR=`.
- Updated dependencies [39e0387]
  - @biscuit-ts/core@0.2.0

## 0.1.0

### Minor Changes

- f4446c8: First 0.x preview.

### Patch Changes

- Updated dependencies [f4446c8]
  - @biscuit-ts/core@0.1.0
