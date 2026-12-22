// Compile-only: register() and monitor() are optional parts of SwapVenue.
import type { Logger, SwapIntent, SwapSubmission, SwapVenue, TokenOperationResult, TokenWallet } from '../src';

declare const submission: SwapSubmission;
declare const registration: TokenOperationResult;

// a venue written for 0.29.1: venueAddress and swap() only
export const swapOnly: SwapVenue = {
  venueAddress: '0x0',
  async swap(_wallet: TokenWallet, _intent: SwapIntent, _logger: Logger) { return submission; },
};

// a venue with the register part
export const withRegister: SwapVenue = {
  venueAddress: '0x0',
  async register(_wallet: TokenWallet, _intent: SwapIntent, _logger: Logger) { return registration; },
  async swap() { return submission; },
};

// the caller checks that register exists before it calls it
export async function registerIfOffered(venue: SwapVenue, wallet: TokenWallet, intent: SwapIntent, logger: Logger): Promise<TokenOperationResult | undefined> {
  // @ts-expect-error register is optional, so a call without a check does not compile
  await venue.register(wallet, intent, logger);
  return venue.register ? venue.register(wallet, intent, logger) : undefined;
}

// a venue with the register part and the monitor
export const withMonitor: SwapVenue = {
  venueAddress: '0x0',
  async register() { return registration; },
  async swap() { return submission; },
  async monitor(_wallet: TokenWallet, _intent: SwapIntent, _logger: Logger) { return submission; },
};

// the observer calls monitor when the venue offers it
export async function observe(venue: SwapVenue, wallet: TokenWallet, intent: SwapIntent, logger: Logger): Promise<SwapSubmission> {
  // @ts-expect-error monitor is optional, so a call without a check does not compile
  await venue.monitor(wallet, intent, logger);
  return venue.monitor ? venue.monitor(wallet, intent, logger) : venue.swap(wallet, intent, logger);
}
