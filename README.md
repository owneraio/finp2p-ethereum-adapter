© 2025 XCap Ecosystem Ltd trading as Ownera®. All rights reserved. SPDX-License-Identifier: Apache-2.0

# FinP2P Ethereum Reference Adapter

The FinP2P Ethereum adapter is a reference implementation of a FinP2P adapter to EVM compatiable ledgers. It allows to execute FinP2P instructions to trade tokenized assets on the Ethereum network.
The Adapter communicated with a FinP2P proxy contract on Ethereum network which is responsible to verify and execute the asset movements on chain.

## Plugins

The adapter runs in FinP2P-contract mode only: asset movements go through the FinP2P operator contract. Custody providers (Fireblocks, DFNS, and others) are served by the generic custody adapter, not by this repo.

| Plugin | Package | Registration |
| :--- | :--- | :--- |
| Ownera triparty collateral (payments) | `@owneraio/finp2p-ethereum-collateral` | `COLLATERAL_REGISTRY_ADDRESS` + `COLLATERAL_AGENT_PRIVATE_KEY` |

## Swap venues

Swap is enabled by configuring one or more allowance swap venues. `FINP2P_ETHEREUM_ALLOWANCE_SWAP_ADDRESS` configures a single venue. `FINP2P_ETHEREUM_ALLOWANCE_SWAP_ADDRESSES` takes a comma-separated list instead, the first entry is listed first, and the singular variable is ignored when the plural one is set.

Each entry is `0xaddress` or `Name=0xaddress`, for example `AllowanceSwapA=0x8A79...C318,AllowanceSwapB=0xA51c...91C0`. The name is only used in logs and must match `^[A-Za-z0-9._-]{1,64}$`; the router identifies a venue by its address. A duplicate name or address (any letter case) is rejected at startup.

An entry without a name is called `AllowanceSwap` when it is the only venue (this includes the singular variable). Otherwise it is called `AllowanceSwap-` followed by the first 8 hex digits of its address in lower case, so adapters configured with the same addresses derive the same names in their logs whatever the order.

### Permit2 swap venues

`FINP2P_ETHEREUM_PERMIT2_SWAP_ADDRESSES` lists Permit2Swap contracts from `@owneraio/finp2p-ethereum-permit2-swap`, in the same `0xaddress` or `Name=0xaddress` format. An entry without a name is called `Permit2Swap` (or `Permit2Swap-` and 8 address digits when there are several). Permit2 venues join the same venue list after the allowance venues, but this adapter runs `finp2p-contract` mode only, so they are parsed and validated at startup and then dropped; see below. The feature is off unless the variable is set. An address or name used in both lists is rejected at startup.

| Variable | Default | Meaning |
|----------|---------|---------|
| `FINP2P_ETHEREUM_PERMIT2_SWAP_ADDRESSES` | unset (off) | Permit2Swap contract addresses |
| `FINP2P_ETHEREUM_PERMIT2_ADDRESS` | canonical Permit2 | The Permit2 deployment the venues grant allowances through |

Permit2Swap works like AllowanceSwap: the first `swap(operationId, leg)` call records a leg and the counterparty's mirrored call moves both legs through `Permit2.transferFrom` in one transaction. The contract has no roles, but each party must submit its own leg (the caller must be `leg.party`), so the operator cannot relay it. Each leg needs a Permit2 allowance from the party to the Permit2Swap contract that covers the amount and has not expired.

The adapter runs `finp2p-contract` mode only, where the operator key relays for the party. It cannot submit a party's leg or grant a party's Permit2 allowance, so Permit2 venues are parsed but not used: they are not reported as swap contracts, the router cannot pick them, and the adapter logs a warning naming each one at startup. A Permit2 swap needs each party to submit its own leg and grant its own Permit2 allowance, which this adapter does not do.

### Swap deadline

For allowance venues the service rejects an expired swap before calling the venue, because that contract has no deadline and a leg prepared late could still be executed by the counterparty.

## Asset capabilities

Set `ASSET_CAPABILITIES_ENABLED=true` to report which contracts can run each instruction for an asset, and which instructions the adapter runs natively. It is off by default: the adapter then returns no capability list on asset creation, which the router reads as the full instruction set, and `POST /assets/getCapabilities` answers 501. The omnibus account model does not report capabilities.

With the flag on, the creation response and `getCapabilities` list the FinP2P operator contract for hold, transfer, release, issue, revert hold and redeem, each also marked `native: true`, and every configured allowance swap venue for swap with `native: false` (Permit2 venues are not used in this mode). `native: true` means the adapter runs the instruction on its own path when the router names no contract. In this mode that path is the operator contract, so native hides no choice. Swap is never native: the router must name one of the listed venues. A contract is listed by address and format only, as `eip155:<chainId>:<checksummed address>` with format `caip10`; it has no name or description. `getCapabilities` answers 404 for an unknown asset.

After turning capability reporting on, run `POST /assets/{assetId}/capabilities/update` on every asset that was created while it was off. Swaps on those assets that name no contract are refused until you do.

The router sends the address of the contract it chose in `executionContext.contract`, in the form the asset listed it. The adapter accepts a CAIP-10 id whose namespace is `eip155` (any letter case), whose chain reference is this chain's decimal id, and whose 0x address matches a listed contract in any letter case. It runs the instruction through that contract. Anything else, including a bare 0x address, another chain, or a `contractFormat` other than `caip10`, is refused (an absent `contractFormat` is accepted) with a failed receipt and no transaction. This check applies whether or not the flag is on.

When the router names a contract for swap, the adapter runs the venue listed under that address, matched the same way, and refuses a contract that matches no venue with a failed swap and no chain call, whether or not the flag is on. With no contract named, swap depends on the flag. With the flag off the adapter reports no list, so the router names no contract and the swap runs on the first configured venue, as before; with no venue configured it fails with a not-supported message. With the flag on, swap is listed as non-native, so a swap that names no contract is refused with a failed swap and no chain call. The other instructions run natively through the operator contract when no contract is named.

## Documentation

- [Design choices](specs/design.md)
- [Contract details and scripts](./finp2p-contracts/README.md)

### Getting started


#### Install dependencies


`npm clean-install`

#### Compile contracts and generate typescript bindings

The contracts project is located in ./finp2p-contract folder and has its own dependencies to be installed. 

`cd finp2p-contracts && npm install && npm run compile`

#### Run contracts tests

`cd finp2p-contracts && npm run test`

#### Run adapter tests

By default, test environment starts Hardhat node within test-containers and adapter server and run tests against it.

`npm test`

#### External ethereum network

To run tests against external network, set `network.rpcUrl` parameter in `jest.config.js` to the desired network url.


To run tests against external adapter, set `adapter.url` parameter in `jest.config.js` to the desired adapter url.


#### Run migration scripts

After deploying new FinP2P contract the old data should be migrated to the new contract. The migration script could be run using npx command:

```
npx -p @owneraio/finp2p-ethereum-adapter migration \
    --operator_pk 0xa11db02ddd62302c8cb4e6f07f058726061e7fa42502cda442a65fb8aaf76ca1 \
    --rpc_url https://ethereum-sepolia-rpc.publicnode.com \
    --organization_id bank-us \
    --oss_url http://localhost:9000 \
    --finp2p_contract_address 0x8464135c8F25Da09e49BC8782676a84730C318bD

```
