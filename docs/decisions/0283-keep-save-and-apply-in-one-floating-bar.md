# ADR-0283: Keep Save and Apply in One Floating Bar

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Site](README.md#site)

## Decision

Host Settings shows unsaved and unapplied model changes in one [floating save bar](../DESIGN.md#save-bar). Saving and
applying stay two steps. A standalone page saves and applies in the bar. A host page uses the bar for Apply only.

## Rationale

Save sat at the bottom of the form and Apply at the top of the page, so owners did not find the second step. Applying
can restart the core, so one button for both is rejected.

Rejected:

- **Host saves in the bar too:** the host page has a route editor, one editor per settings group and one per
  credential. Each holds its own draft, and one Save button could not say which draft it writes.
- **A sticky bar inside the form:** it leaves the viewport when the owner scrolls above the form.

## Source

[#687](https://github.com/TolongLabs/AIRA/issues/687).
