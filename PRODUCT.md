# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Delegated by user, with constraint: whatever fits SEO/marketing content best while staying in the Cloudflare ecosystem (e.g. static content site such as Astro deployed on Cloudflare). The landing prototype itself is throwaway plain static HTML.

## Users

Developers building AI agents, and infrastructure-minded developers who prefer to self-host. They evaluate open tools by reading code, docs, and READMEs — not marketing copy. They are allergic to hype.

## Product Purpose

**Onflare** is the umbrella brand for open, self-hostable developer tools. Its first product is **Onflare Mail**: Cloudflare-native, source-available programmable email inboxes for AI agents. The umbrella site (onflare.dev) hosts marketing and SEO content; products live at paths like onflare.dev/mail, with product subdomains (mail.onflare.dev) redirecting there for now and later serving logged-in dashboards. Success for the landing: a first-time visitor understands the vision and clicks through to the product.

## Positioning

Source-available + Cloudflare-native + self-hostable as one commitment: you deploy the infrastructure onto your own Cloudflare account (one-click Deploy button), you own it, and the code is open enough to read and fork. Onflare Mail additionally implements an independent AgentMail-compatible API subset — a mechanism claim competitors cannot truthfully copy without the same compatibility work. Agents are the first niche, not the ceiling.

## Operating Context

Visitors arrive from HN/GitHub/search, scan fast, and judge credibility by specificity. The Deploy to Cloudflare button is a real, working proof artifact. The product surfaces: REST API, remote MCP endpoint, AgentMail SDK compatibility.

## Capabilities and Constraints

- Onflare Mail facts available for copy: API-key-authenticated inboxes, inbound via Cloudflare Email Routing, outbound via Email Service, message/thread APIs, signed raw-message and attachment downloads, events and signed webhooks, remote MCP endpoint, AgentMail-compatible `/v0` subset, Onflare Source License 1.0.
- The control panel being introduced here is a single-organization operator panel for one deployment, not a multi-tenant customer dashboard.
- Confirmed limits (honest copy may use them): single org/deployment domain, no IMAP/SMTP.
- URL structure committed: onflare.dev (umbrella) → onflare.dev/mail (product) ; mail.onflare.dev redirects to /mail until a dashboard exists.
- Undecided: future product names beyond mail; whether a newsletter/waitlist exists (do not fabricate signup forms with real backends — prototype may show intent only).

## Brand Commitments

- Name: Onflare. Domain: onflare.dev (purchased).
- Tone: no hype ("revolutionary", big promises, gradient-bro AI clichés are wrong); not corporate-enterprise.
- Must not look like a generic SaaS template — plain-indistinguishable is as wrong as hype.

## Evidence on Hand

- Real: README with feature list and code samples, working Deploy-to-Cloudflare button, AgentMail SDK compatibility snippet, GLOSSARY.md terminology, Onflare Source License 1.0 LICENSE.
- Absent (never fabricate): customers, testimonials, pricing, benchmarks, usage metrics, team size.

## Product Principles

1. Prove, don't claim — show working code, real compatibility, honest limits.
2. The reader's intelligence is the conversion lever — specificity over adjectives.
3. Open means open — source-available license and self-hosting are the headline, not a footnote.
4. The umbrella is a quiet frame; products carry the detail.
