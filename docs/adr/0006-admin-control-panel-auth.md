# Use operator sessions and secret rotation for the admin control panel

The control panel is a single-Organization operator interface. It uses time-limited bearer Admin Sessions rather than API keys or cookies. Session tokens are stored only as hashes, and password-changing sessions are tightly scoped so the mandatory first-password change must happen before operational data or key management is available.

Password login is throttled by the singleton control-plane object. Repeated failures temporarily lock password admission even when the caller already holds a session, because password verification remains a credential operation rather than a browser convenience.

API keys generated in the panel are full-Organization keys. They authenticate the existing REST and MCP bearer path without introducing a second authorization model; narrower key scopes remain future work.

`ADMIN_INITIAL_PASSWORD` is a permanent deployment recovery credential, not a continuing login password. After the forced change it no longer logs the operator in unless an operator deliberately rotates the Worker secret. Rotating it is therefore the approved recovery mechanism: presenting the new secret once proves possession, resets the panel password requirement, and revokes existing sessions. Worker version metadata participates in that decision so version skew during deployment cannot roll back a newer credential.

Cloudflare defers Durable Object code updates by default for up to 300 seconds. Immediately after the first deployment that introduces these RPCs, admin login can therefore be unavailable until the singleton object adopts the new code. This delay is accepted; an immediate code-update strategy could reset active Mailbox objects and interrupt in-flight mail work.

## Consequences

Operators have browser access without exposing the root deployment key to the panel. Recovery is possible but deliberately disruptive because it revokes sessions and forces a fresh password choice. The model remains single-Organization and does not represent customer users, invitations, tenant roles, or a multi-tenant dashboard.
