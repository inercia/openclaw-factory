# Security policy

## Supported versions

Only the latest released version and the current `main` branch receive security
fixes. Development snapshots and older artifacts should not be assumed to
receive backports.

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Use GitHub's private
vulnerability reporting form for this repository:

https://github.com/inercia/openclaw-factory/security/advisories/new

Include the affected version, the relevant configuration boundary, a minimal
reproduction and impact. If the report contains secrets or private store data,
redact them before submission. Never use a real production Beads store as a
reproduction fixture.

The maintainers will acknowledge the report, assess its impact and coordinate a
fix and disclosure. Public disclosure should wait until the fix is available or
the maintainers explicitly agree otherwise.

## Scope

Factory is an OpenClaw plugin with operator-gated write paths. Reports involving
authorization, store isolation, command execution, path handling, delivery
evidence, session routing or package integrity are in scope. Dependency issues
should explain why the vulnerable code is reachable through this plugin.

Factory does not replace the security controls of OpenClaw, Git hosting, Beads,
the Gateway host or the operator's infrastructure. Review
[the architecture and security boundaries](docs/architecture.md) before
reporting a configuration outside Factory's control.
