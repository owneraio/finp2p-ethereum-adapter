// Compile-only: register() is an optional part of SwapVenue.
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
