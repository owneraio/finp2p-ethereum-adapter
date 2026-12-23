// Compile-only: register() and check() are optional parts of SwapVenue.
import { monitorSwap } from '../src';
import type { Logger, SwapCheck, SwapIntent, SwapSubmission, SwapVenue, TokenOperationResult, TokenWallet } from '../src';

declare const submission: SwapSubmission;
declare const registration: TokenOperationResult;
declare const pending: SwapCheck;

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

// a venue with the register part and check
export const withCheck: SwapVenue = {
  venueAddress: '0x0',
  async register() { return registration; },
  async swap() { return submission; },
  async check(_wallet: TokenWallet, _intent: SwapIntent, _logger: Logger) { return pending; },
};

// check answers a SwapCheck only
export const badCheck: SwapVenue = {
  venueAddress: '0x0',
  async swap() { return submission; },
  // @ts-expect-error 'waiting' is not a status of SwapCheck
  async check() { return { status: 'waiting' as const }; },
};

// monitor() of the 0.29.2 drafts is not part of SwapVenue
export const oldMonitor: SwapVenue = {
  venueAddress: '0x0',
  async swap() { return submission; },
  // @ts-expect-error monitor is not a member of SwapVenue
  async monitor() { return submission; },
};

// the caller checks that check exists before it calls it
export async function readOnce(venue: SwapVenue, wallet: TokenWallet, intent: SwapIntent, logger: Logger): Promise<SwapCheck | undefined> {
  // @ts-expect-error check is optional, so a call without a check does not compile
  await venue.check(wallet, intent, logger);
  return venue.check ? venue.check(wallet, intent, logger) : undefined;
}

// pending narrows away: the rest is a SwapSubmission
export const finalOf = (answer: SwapCheck): SwapSubmission | undefined => (answer.status === 'pending' ? undefined : answer);

// the observer waits with monitorSwap and stops it with a standard AbortSignal
export async function observe(venue: SwapVenue, wallet: TokenWallet, intent: SwapIntent, logger: Logger): Promise<SwapSubmission> {
  const shutdown = new AbortController();
  return monitorSwap(venue, wallet, intent, logger, { signal: shutdown.signal, pollIntervalMs: 1_000, graceMs: 30_000 });
}

// signal and pollIntervalMs are required, graceMs is not
export async function observeWithDefaultGrace(venue: SwapVenue, wallet: TokenWallet, intent: SwapIntent, logger: Logger, signal: AbortSignal): Promise<SwapSubmission> {
  // @ts-expect-error the options are required
  await monitorSwap(venue, wallet, intent, logger);
  // @ts-expect-error signal is required
  await monitorSwap(venue, wallet, intent, logger, { pollIntervalMs: 1_000 });
  // @ts-expect-error pollIntervalMs is required
  await monitorSwap(venue, wallet, intent, logger, { signal });
  return monitorSwap(venue, wallet, intent, logger, { signal, pollIntervalMs: 1_000 });
}
