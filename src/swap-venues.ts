import { isAddress } from "ethers";
import process from "process";
import { SwapSubmission, SwapVenue, failedSwap } from "@owneraio/finp2p-ethereum-adapter-contract";
import { AllowanceSwapVenue } from "@owneraio/finp2p-ethereum-allowance-swap";

/**
 * A venue with the name it is logged under. `listedAddress` is the contract
 * the asset lists for swap and the router sends back in the execution context.
 */
export type NamedSwapVenue = {
  name: string;
  listedAddress: string;
  venue: SwapVenue;
};

export const DEFAULT_VENUE_NAME = "AllowanceSwap";
export const VENUE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

const PLURAL_VARIABLE = "FINP2P_ETHEREUM_ALLOWANCE_SWAP_ADDRESSES";
const SINGULAR_VARIABLE = "FINP2P_ETHEREUM_ALLOWANCE_SWAP_ADDRESS";
const ADDRESS_SUFFIX_LENGTH = 8;

type VenueList = {
  variable: string;
  defaultName: string;
  create: (name: string, address: string) => NamedSwapVenue;
};

const parseVenueAddress = (variable: string, value: string): string => {
  if (!isAddress(value)) {
    throw new Error(`Invalid ${variable}: '${value}' is not an Ethereum address`);
  }
  return value;
};

/** `Name=0xaddress` or a bare `0xaddress`. */
const parseEntry = (variable: string, raw: string): { name?: string; address: string } => {
  const separator = raw.indexOf("=");
  if (separator < 0) {
    return { address: parseVenueAddress(variable, raw) };
  }
  const name = raw.slice(0, separator).trim();
  if (!VENUE_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid venue name in ${variable}: '${name}' must match ${VENUE_NAME_PATTERN}`);
  }
  return { name, address: parseVenueAddress(variable, raw.slice(separator + 1).trim()) };
};

/**
 * An unnamed entry is called by the list's default name when it is the only
 * venue and `<default name>-<first 8 hex digits of the address, lower case>`
 * otherwise, so every adapter configured with the same address derives the same name.
 */
const defaultName = (base: string, address: string, total: number): string =>
  total === 1 ? base : `${base}-${address.slice(2, 2 + ADDRESS_SUFFIX_LENGTH).toLowerCase()}`;

const allowanceSwap = (name: string, address: string): NamedSwapVenue => ({
  name,
  listedAddress: address,
  venue: new AllowanceSwapVenue(address),
});

const allowanceList: VenueList = {
  variable: PLURAL_VARIABLE,
  defaultName: DEFAULT_VENUE_NAME,
  create: allowanceSwap,
};

const venuesOf = (list: VenueList, value: string): NamedSwapVenue[] => {
  const entries = value.split(",").map((raw) => raw.trim()).filter((raw) => raw !== "")
    .map((raw) => parseEntry(list.variable, raw));
  if (entries.length === 0) {
    throw new Error(`${list.variable} is set but lists no venue: give 0xaddress or Name=0xaddress entries, or leave it unset`);
  }
  const addresses = new Set<string>();
  const names = new Set<string>();
  return entries.map(({ name, address }) => {
    const resolved = name ?? defaultName(list.defaultName, address, entries.length);
    if (addresses.has(address.toLowerCase())) {
      throw new Error(`Duplicate address in ${list.variable}: '${address}'`);
    }
    if (names.has(resolved)) {
      throw new Error(`Duplicate venue name in ${list.variable}: '${resolved}'`);
    }
    addresses.add(address.toLowerCase());
    names.add(resolved);
    return list.create(resolved, address);
  });
};

/**
 * Allowance swap venues. A swap runs on the venue its request names. A request
 * naming none runs on the first venue while capability reporting is off and is
 * refused while it is on. The plural variable wins over the singular one.
 * Entries are `0xaddress` or `Name=0xaddress`; addresses (any letter case) and
 * names must be unique.
 */
export const detectSwapVenues = (
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = () => undefined,
): NamedSwapVenue[] => {
  const plural = env[PLURAL_VARIABLE];
  const singular = env[SINGULAR_VARIABLE];
  if (plural) {
    if (singular) {
      warn(`${SINGULAR_VARIABLE} is ignored because ${PLURAL_VARIABLE} is set`);
    }
    return venuesOf(allowanceList, plural);
  }
  return singular ? [allowanceSwap(DEFAULT_VENUE_NAME, parseVenueAddress(SINGULAR_VARIABLE, singular))] : [];
};

/** The venue list of an app config, falling back to the single `swapVenue` of older configs. */
export const venuesFromConfig = (config: { swapVenues?: NamedSwapVenue[]; swapVenue?: SwapVenue }): NamedSwapVenue[] => {
  if (config.swapVenues) {
    return config.swapVenues;
  }
  return config.swapVenue
    ? [{ name: DEFAULT_VENUE_NAME, listedAddress: config.swapVenue.venueAddress, venue: config.swapVenue }]
    : [];
};

/**
 * Runs every swap call to completion and reports a call that throws as a failed
 * swap, so no leg is still sending when the caller acts on the results.
 */
export const settleSwaps = async (calls: Array<() => Promise<SwapSubmission>>): Promise<SwapSubmission[]> =>
  (await Promise.allSettled(calls.map(async (call) => call()))).map((outcome) =>
    outcome.status === "fulfilled"
      ? outcome.value
      : failedSwap(outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)));
