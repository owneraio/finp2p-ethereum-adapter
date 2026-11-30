import { getAddress } from "ethers";
import { ContractCapability, ExecutionContext, InstructionCapability } from "@owneraio/finp2p-nodejs-skeleton-adapter";
import { SwapVenue } from "@owneraio/finp2p-ethereum-adapter-contract";
import { NamedSwapVenue } from "../../swap-venues";

const OPERATOR_INSTRUCTIONS = [
  "INSTRUCTION_HOLD",
  "INSTRUCTION_TRANSFER",
  "INSTRUCTION_RELEASE",
  "INSTRUCTION_ISSUE",
  "INSTRUCTION_REVERT_HOLD",
  "INSTRUCTION_REDEEM",
] as const;

export type OperatorInstruction = (typeof OPERATOR_INSTRUCTIONS)[number];

const CAIP10_CONTRACT = /^([A-Za-z0-9-]{3,8}):([0-9]+):(0x[0-9a-fA-F]{40})$/;

/** An instruction the adapter runs its own way, naming no contract. */
const native = (instruction: OperatorInstruction): InstructionCapability => ({ instruction, native: true });

const contractId = (chainId: bigint, address: string): ContractCapability => ({
  address: `eip155:${chainId}:${getAddress(address)}`,
  addressFormat: "caip10",
});

/**
 * The 0x address of a requested contract written as CAIP-10 for this chain.
 * The namespace (eip155) is compared in any letter case, the chain reference
 * exactly. Anything else, including a bare 0x address, is undefined.
 */
export const requestedEvmAddress = (requested: string, chainId: bigint): string | undefined => {
  const match = CAIP10_CONTRACT.exec(requested);
  return match && match[1].toLowerCase() === "eip155" && match[2] === chainId.toString() ? match[3] : undefined;
};

/** True when the requested contract is `address` on this chain, the address in any letter case. */
export const isRequestedContract = (requested: string, chainId: bigint, address: string): boolean =>
  requestedEvmAddress(requested, chainId)?.toLowerCase() === address.toLowerCase();

/** The SWAP row listing every venue's address, or nothing when there is no venue. Swap runs only through a venue, so it is never native. */
const swapCapabilities = (chainId: bigint, venues: NamedSwapVenue[]): InstructionCapability[] =>
  venues.length === 0
    ? []
    : [{ instruction: "INSTRUCTION_SWAP", native: false, contracts: venues.map(({ listedAddress }) => contractId(chainId, listedAddress)) }];

export const onChainCapabilities = (
  chainId: bigint,
  operatorAddress: string,
  venues: NamedSwapVenue[],
): InstructionCapability[] => [
  ...OPERATOR_INSTRUCTIONS.map((instruction) => ({
    instruction,
    native: true,
    contracts: [contractId(chainId, operatorAddress)],
  })),
  ...swapCapabilities(chainId, venues),
];

/**
 * Capabilities of a custody adapter, which runs no contract of its own: ISSUE
 * needs an issuer wallet, HOLD, RELEASE and REVERT_HOLD need an escrow wallet,
 * and SWAP needs a venue. Every instruction but SWAP is native and lists no
 * contract; SWAP lists its venues only.
 */
export const custodyCapabilities = (
  chainId: bigint,
  wallets: { issuer: boolean; escrow: boolean },
  venues: NamedSwapVenue[],
): InstructionCapability[] => {
  const available = (instruction: OperatorInstruction): boolean => {
    switch (instruction) {
      case "INSTRUCTION_ISSUE":
        return wallets.issuer;
      case "INSTRUCTION_HOLD":
      case "INSTRUCTION_RELEASE":
      case "INSTRUCTION_REVERT_HOLD":
        return wallets.escrow;
      default:
        return true;
    }
  };
  return [
    ...OPERATOR_INSTRUCTIONS.filter(available).map(native),
    ...swapCapabilities(chainId, venues),
  ];
};

/** The refusal for a requested contract an adapter cannot run; `instruction` is the name without its prefix, such as HOLD. */
export const contractUnavailable = (contract: string, instruction: string): string =>
  `contract ${contract} is not available for ${instruction} on this adapter`;

/** The refusal for a request that names no contract for an instruction the adapter runs only through one. */
export const contractRequired = (instruction: string): string =>
  `no contract named for ${instruction}, which this adapter runs only through a listed contract`;

/** Returns an error message when the requested contract is not the operator on this chain, undefined otherwise. */
export const operatorContractError = (
  instruction: OperatorInstruction,
  exCtx: ExecutionContext | undefined,
  operatorAddress: string,
  chainId: bigint,
): string | undefined => {
  const requested = exCtx?.contract;
  if (requested === undefined || isRequestedContract(requested, chainId, operatorAddress)) {
    return undefined;
  }
  return contractUnavailable(requested, instruction.replace("INSTRUCTION_", ""));
};

/**
 * The venue for a swap: the one whose listed address the request names. A
 * request that names no contract runs on the first venue unless the adapter
 * reports capabilities (`requireContract`), where swap is listed as non-native
 * and such a request is refused.
 */
export const pickVenue = (
  exCtx: ExecutionContext | undefined,
  venues: NamedSwapVenue[],
  chainId: bigint,
  requireContract: boolean,
): { venue: SwapVenue } | { error: string } => {
  const requested = exCtx?.contract;
  if (requested === undefined) {
    if (venues.length === 0) {
      return { error: "no swap venue is configured" };
    }
    return requireContract ? { error: contractRequired("SWAP") } : { venue: venues[0].venue };
  }
  const found = venues.find((candidate) => isRequestedContract(requested, chainId, candidate.listedAddress));
  return found ? { venue: found.venue } : { error: contractUnavailable(requested, "SWAP") };
};
