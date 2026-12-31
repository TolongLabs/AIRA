# ADR-0266: Take a Person's Other Address From the Session

- **Date:** 2026-12-31
- **Status:** Accepted
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0257](0257-keep-unknown-whatsapp-chats-silent-until-approved.md)

## Decision

When a WhatsApp message names a person by phone or by LID alone, the gate takes the other form from the session's own
number records. It counts only when the record of the phone and the record of the LID name each other. A record that
contradicts a message naming both forms is a conflict, which can never be approved. See
[Bridge Gate](../trd/access-requests.md#bridge-gate).

## Rationale

In the first test with a real account the first private message named only the LID, so its request could never be
approved, although WhatsApp had already told the session which phone it belongs to. The pinned library writes these
records only from what WhatsApp's server or the account's own devices say: it drops the two kinds of message content
that carry such pairs unless they come from the account itself. The gate reads the stored records, because the library's
lookup functions fill one direction from the other and can ask WhatsApp's servers.

## Consequences

- The inserted line also hands the gate the library's key store, so the hash of the patched bridge changes.
- A message can wait up to one second for its lookup. Its order is kept.
- A person whose number the session does not know stays unapprovable until a later message comes with it.
- A new version of the library needs a new look at who can write these records.

## Source

The owner's test of 31 Dec 2026, on the build of `1fa6638e`.
