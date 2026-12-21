# @owneraio/finp2p-ethereum-adapter-contract

The FinP2P Ethereum adapter's plugin SPI — the single source of truth for what a
token-standard plugin implements: the `TokenStandard` interface, the optional
`InvestorWhitelisting` and `IssuerApiIssuance` capabilities, and the runtime
values plugins use (`successfulTokenOp` / `failedTokenOp`, `issuesByApi`, the
`LegType` / `PrimaryType` / `Phase` / `ReleaseType` enums).

The swap venue SPI (`SwapVenue`) crosses the 2 legs of a swap on 1 ledger with
`venueAddress` and `swap()`. A venue can also offer the optional `register()`.
It records 1 side ahead of the execution, after a check of the authorization of
the giving party. `register()` and `swap()` never grant and never sign: the
adapter or the party directs the authorization at `venueAddress` as its own
step. A venue with `register()` still registers a missing side inside `swap()`,
so an adapter written for 0.29.1 keeps working. A signed permit, for example a
Permit2 `PermitSingle`, travels in `SwapIntent.permit`, and `register()`
presents it.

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
