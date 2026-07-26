# 9. pnpm only, and the supply chain posture

## Context

Installing dependencies is the softest point of any Node project. A compromised package
typically acts through a lifecycle script that runs on install, and the window between a
malicious version being published and being pulled is usually hours.

## Decision

pnpm is the only supported package manager, enforced by the `packageManager` field so corepack
rejects the others. Dependency lifecycle scripts are blocked by default with an empty
`onlyBuiltDependencies`. Versions published less than three days ago are ignored through
`minimumReleaseAge`. Any package that genuinely needs to run a build script is named
explicitly in `allowBuilds`.

## Consequences

The quarantine works, and there is a visible instance of it: `undici` 8.9.0 had been published
two days before the install and the resolver took 8.8.0. That is the policy doing its job
rather than a problem.

Three transitive packages arrive through Testcontainers and want build scripts. All three are
denied: `ssh2` falls back to pure JavaScript without `cpu-features`, and we talk to a local
Docker socket rather than over SSH. The denial is written down with that reasoning instead of
being a bare `false`.

The cost is friction. A brand new release cannot be adopted for three days, and a dependency
that truly needs a native build has to be allowed by name. Both are cheap compared to the
thing they prevent.

Two related choices sit alongside this one. TypeScript is pinned one major behind the latest,
because `typescript-eslint` declares support only up to that version and type aware lint rules
matter more here than being first. And `erasableSyntaxOnly` is on, so the compiler refuses
syntax that Node cannot strip: a constructor parameter property once passed every test and
could not start the process, because the test runner transpiles properly and Node does not.
