# ADR-0286: Draw the Guided Setup as One Thread

- **Date:** 2027-01-01
- **Status:** Accepted
- **Group:** [Deployment](README.md#deployment)

## Decision

On a terminal that can show it, `aira start` draws one connected thread with a sign per step, framed plans and one
moving line for long work. A finished step folds into one line. `aira setup`, `aira whatsapp` and `aira agents` use the
same form. Any doubt about the terminal gives the plain form, which stays the complete one.

It stays with Python's standard library.

## Rationale

The owner found the plain form too basic after the first real run, and named the Vercel Skills CLI as the standard. A
terminal library would add a dependency to a command that must run before anything is installed. The few control
sequences that this form needs fit in one module.

The styled form is chosen by what the terminal says about itself, not by a question, because a first question would
already need one of the two forms.

## Consequences

- The sign-in link, and over SSH the tunnel command, leave the screen when their step is finished. `aira login` prints
  both again.
- A terminal with a wrong locale gets the plain form.

## Source

[Issue 689](https://github.com/TolongLabs/AIRA/issues/689).
