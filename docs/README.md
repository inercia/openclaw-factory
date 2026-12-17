# Factory documentation

> **Lifecycle: Current index.**

Start here and choose the canonical page for the task. The npm artifact
publishes only the current documentation named in `package.json`. Retired plans
and dated evidence belong in Git history rather than the active documentation
surface.

See [the contribution rules](../CONTRIBUTING.md) for development, verification,
packaging, provenance and documentation maintenance.

## By goal

- **Use Factory:** [project README](../README.md)
- **Install, configure, operate or upgrade it:** [project README](../README.md)
- **Develop, test, package or reload it:** [contribution guide](../CONTRIBUTING.md)
- **Understand the shipped system:** [architecture](architecture.md)
- **Understand delivery, sessions and scheduling:** [delivery and ticket sessions](reference/delivery-sessions.md)
- **Understand stores, transports and contracts:** [store and runtime](reference/store-runtime.md)
- **Understand authorization and writes:** [security and write authorization](reference/security.md)
- **Run or debug isolated integration tests:** [integration testing](reference/integration-testing.md)
- **Maintain vendored provenance:** [provenance ledger](../UPSTREAM.json) and [contribution guide](../CONTRIBUTING.md)
- **Report a vulnerability:** [security policy](../SECURITY.md)

## Reference

- [Architecture](architecture.md)
- [Delivery and ticket sessions](reference/delivery-sessions.md)
- [Store and runtime](reference/store-runtime.md)
- [Security and write authorization](reference/security.md)
- [Integration testing](reference/integration-testing.md)

## Publication surface

- The package includes generated runtime distribution files, the manifest, the packaged Factory skill, attribution, the diagnosis command and the public pages named here.
- Root contribution and security policies are part of the reviewed public package surface.
- Source maps are development output and are not generated or published.
- `package.json` is the reviewed allowlist. Packaging rejects missing or unexpected distribution files and verifies the required public surface.

## Lifecycle labels

- **Current guide or reference:** intended to describe shipped behavior.
- **Decision or proposal:** a design record, not an active contract.
- **External:** behavior owned by OpenClaw, GitHub or another upstream system.

## Maintain documentation deliberately

Extend the existing owner for an audience or task. Add a page only for a
distinct active topic, then add it to this index and the package allowlist in
the same change. Run `npm run docs:check`; do not retain dated plans, forwarding
pages or duplicated guidance.
