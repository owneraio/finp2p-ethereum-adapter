# @owneraio/finp2p-ethereum-adapter-contract

The FinP2P Ethereum adapter's plugin SPI — the single source of truth for what a
token-standard plugin implements: the `TokenStandard` interface, the optional
`InvestorWhitelisting` and `IssuerApiIssuance` capabilities, and the runtime
values plugins use (`successfulTokenOp` / `failedTokenOp`, `issuesByApi`, the
`LegType` / `PrimaryType` / `Phase` / `ReleaseType` enums).

`SwapVenue` crosses the 2 legs of a swap on 1 ledger. A venue can offer the
optional `register()`, the authorize step of 1 side: it records the deal on
the venue, then approves the venue. `swap()` then only executes and never
approves. The optional `check()` reads the deal once and sends nothing:
pending, the execution, or a failure. The observer side calls
`monitorSwap()`, which repeats `check()` until an answer and stops on an
`AbortSignal`. A venue without `register()` keeps the 1-call `swap()`.

Owned and released from the adapter repository by its own tag pipeline
(`adapter-contract-v*`), like `finp2p-contracts/`. Versioning: the
major.minor line is shared with the platform (`0.29.x`); the patch version is
independent of the adapter's — the same policy every package in this
ecosystem follows. The adapter consumes it via a registry pin; plugins
declare it as a peerDependency (plus devDependency for local builds). Nobody
depends on the adapter package itself.

The peer expresses which contract a plugin implements — it cannot constrain the
adapter version. Runtime compatibility across versions rests on structural
typing; a structurally incompatible SPI change must ship as a plugin version
outside old adapters' semver ranges.

This package must stay tiny and free of adapter runtime imports (only `ethers`
types). See issue #325 for the architectural decision record.
