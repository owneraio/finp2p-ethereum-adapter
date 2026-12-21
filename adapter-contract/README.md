# @owneraio/finp2p-ethereum-adapter-contract

The FinP2P Ethereum adapter's plugin SPI — the single source of truth for what a
token-standard plugin implements: the `TokenStandard` interface, the optional
`InvestorWhitelisting` and `IssuerApiIssuance` capabilities, and the runtime
values plugins use (`successfulTokenOp` / `failedTokenOp`, `issuesByApi`, the
`LegType` / `PrimaryType` / `Phase` / `ReleaseType` enums).

The swap venue SPI (`SwapVenue`) crosses the 2 legs of a swap on 1 ledger.
A venue can offer the optional `register()`. Then each side has 2 calls.
`register()` is the authorize step of 1 side. It records the whole deal of
that side on the venue. Then it sends the authorization to the spender that
the venue knows: an ERC20 `approve` for an allowance venue, or the ERC20
allowance to Permit2 and the on-chain Permit2 approval for a Permit2 venue.
`swap()` is the execution. It checks both registrations and both
authorizations, then crosses both legs. It never registers and never
approves, so a side that is not registered fails. A venue without
`register()` keeps the 1-call `swap()`.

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
