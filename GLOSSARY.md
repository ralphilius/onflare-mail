# Onflare Mail

Onflare Mail is an API-first email system for AI agents. Its language centers on programmable inboxes and the conversations those inboxes send and receive.

## Language

### Ownership and access

**Organization**:
The ownership boundary for inboxes, messages, events, webhook endpoints, and API keys. In the MVP, one deployment is operated for one organization even though the model leaves room for more later.
_Avoid_: account, tenant, workspace

**API Key**:
A bearer credential that authenticates access to resources belonging to an Organization.
_Avoid_: token, password, secret

**Control Panel**:
The browser interface for operating one deployment.
_Avoid_: console, dashboard, customer portal

**Admin Session**:
The time-limited browser credential used by the Control Panel, distinct from an API Key.
_Avoid_: login token, cookie session, user account

**Deployment Domain**:
The operator-controlled email domain on which inbox addresses are created.
_Avoid_: custom domain, sending domain alone, root domain

### Email identity

**Inbox**:
A programmable mailbox identity with its own email address. An Inbox is the resource an agent sends from and receives into.
_Avoid_: mailbox, account, address alone

**Address**:
The email address string belonging to an Inbox. The Address identifies the Inbox in email protocols, but it is not a separate resource.
_Avoid_: username, sender, recipient alone

### Conversation

**Message**:
A single stored email associated with exactly one Inbox and one Thread. A Message may be inbound or outbound.
_Avoid_: email alone, notification, delivery

**Thread**:
A conversation grouping of related Messages. Threads are derived from email threading headers, with conservative fallback behavior when headers are missing.
_Avoid_: conversation alone, chain, subject group

**Attachment**:
A binary or textual file carried by a Message and retrievable as a distinct resource.
_Avoid_: file alone, blob, upload

**Raw Message**:
The original RFC 5322 representation of a Message, preserved for auditing, debugging, and exact protocol behavior.
_Avoid_: raw email alone, MIME blob

**Reply Extraction**:
The derived body content of a reply after quoted history and common boilerplate have been removed. Extraction is heuristic and never replaces the original body.
_Avoid_: clean text, parsed body, AI summary

**Draft**:
An unsent outbound composition belonging to an Inbox, editable until it is sent or discarded. Reply drafts derive recipients, subject, and threading from the referenced Message; sending a Draft removes it and produces a Message.
_Avoid_: template, outbox item, pending send

### Events and integrations

**Event**:
A durable record that something significant happened to a Message, Inbox, or related resource.
_Avoid_: webhook alone, notification, log

**Webhook Endpoint**:
A configured HTTP destination subscribed to selected Events.
_Avoid_: webhook alone, callback URL, listener

**Webhook Delivery**:
One attempt or outcome record for delivering an Event to a Webhook Endpoint.
_Avoid_: retry, invocation, job alone
