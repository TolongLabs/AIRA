# ADR-0218: Sign In to the Dashboard With a Host CLI Link

- **Date:** 2026-12-17
- **Status:** Accepted. The deploy installs the CLI again since [ADR-0252](0252-rehearse-on-a-copy-then-switch-the-host.md)
- **Group:** [Site](README.md#site)

## Decision

The host command `aira login` prints the SSH tunnel when needed and a sign-in link that carries the owner token in its
URL fragment, and `aira login --new` makes a new token. The deploy job installs the CLI on the legacy host.

## Rationale

The owner reported on 17 Dec 2026 that monitoring the chatbot on dev2 was blocked at every step. The site listens
only on `127.0.0.1:9898`, so it needs an SSH tunnel nobody wrote down. The prompt asked for a "site token" and named
`aira dashboard --show-token`, but dev2 had no `aira` on `PATH`. The token lives in `~/.hermes/brain/.site-token`, a
file the owner did not know about and could not replace.

A fragment is never sent in a request, so it cannot reach a server log or a `Referer` header. The dashboard removes it
before the first request. The same token already sits in that browser's local storage, so a reader of that profile
gains nothing. Browser history sync, address-bar suggestions and extensions with tab access can still see the URL;
that residual risk is accepted, because the token only works through the owner's tunnel or private network. The link
is printed only to an interactive owner terminal, like `--show-token`. A leaked link is answered with
`aira login --new`. Both modes keep their authority from
[ADR-0186](0186-select-owner-authority-by-installation-mode.md). A one-time code was rejected: in legacy mode the
dashboard needs the real token for the host owner service, so a code exchange would have to return the token from an
API. See [Owner Sign-In](../trd/deployment.md#owner-sign-in) and the site rule in
[Owner Sign-In](../trd/site.md#owner-sign-in).

The tunnel stays for now. Binding the site to the host's tailnet address through `AIRA_SITE_BIND`
([Deployment](../trd/deployment.md)) would remove it, and `aira login` already skips the tunnel for a non-loopback
address; that is the next step if the owner wants it.

## Consequences

The rule that the token never appears in a browser URL now excludes the fragment of a sign-in link. A legacy
`--new` also changes the token of the owner's operations site and of the host settings service, which signs a pending
edit with it, so `--new` waits until no edit is pending. The model probe, the updater check and the dashboard entry
script re-read the file on each use and keep working.

## Source

Owner request in the session of 17 Dec 2026, tracked in [#528](https://github.com/TolongLabs/AIRA/issues/528) and
built in [PR #531](https://github.com/TolongLabs/AIRA/pull/531).
