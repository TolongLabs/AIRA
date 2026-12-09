# ADR-0203: Execute Grounded Photo Requests In Code

- **Date:** 2026-12-03
- **Status:** Superseded by [ADR-0209](0209-let-the-model-call-send-photo-on-owned-turns.md)
- **Group:** [Architecture](README.md#architecture)
- **Extends:** [ADR-0202](0202-claim-requested-web-photos-before-native-send.md)

## Decision

Retire the member photo slash command. A proven, unambiguous current subject uses the existing
pre-read one-slot registry and budget directly, audited as policy execution. Reserve model
nomination for open references. The persona writes facts only; code selects one natural outcome
from the native ledger, without internal status or tool instructions.

## Rationale

Live testing proved that an already pinned subject could be lost when a model chose not to call
the preparation tool. Prior status text can also be copied into a factual reply, contradicting
native success. Executing proven intent in code removes that discretionary failure without
allowing external evidence or uncertain consent to authorize delivery. Keep the same native
claim, receipts, fences, recovery and independently selected sticker.
See [issue 361](https://github.com/TolongLabs/AIRA/issues/361).
