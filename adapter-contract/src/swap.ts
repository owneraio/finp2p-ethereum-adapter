import type { TokenWallet, Logger, TokenOperationResult } from './types';

export interface SwapSide {
  token: string;
  party: string;
  amount: bigint;
}

/**
 * A signed authorization of give.party, for a venue that takes one (for
 * example a Permit2 permit). The venue defines the signed message. It covers
 * its own give.party only, so mirrored() drops it.
 */
export interface SwapPermit {
  signature: string;
  nonce: bigint;
  deadline: number;
}

export interface SwapIntent {
  operationId: string;
  give: SwapSide;
  take: SwapSide;
  deadline?: number;
  permit?: SwapPermit;
}

export const mirrored = ({ permit, ...intent }: SwapIntent): SwapIntent =>
  ({ ...intent, give: intent.take, take: intent.give });

export type SwapSubmission =
  | { status: 'executed'; transactionId: string; blockNumber: number; timestamp: number }
  | { status: 'failure'; reason: string; preparedTransactionId?: string };

export const executedSwap = (transactionId: string, blockNumber: number, timestamp: number): SwapSubmission =>
  ({ status: 'executed', transactionId, blockNumber, timestamp });

export const failedSwap = (reason: string, preparedTransactionId?: string): SwapSubmission =>
  ({ status: 'failure', reason, ...(preparedTransactionId ? { preparedTransactionId } : {}) });

/**
 * A venue that crosses the 2 legs of a swap atomically. wallet acts for
 * give.party. A venue may refuse a wallet whose signer is not give.party.
 *
 * With register(), a side takes 2 calls: register() records the deal and
 * approves, then swap() executes or monitor() waits for the execution.
 * Without it, swap() is the only call.
 */
export interface SwapVenue {
  /**
   * The venue's funds-entry point: the address give.party must direct its
   * authorization (or deposit) at before swap() — the ERC20 spender for
   * allowance venues, Permit2 for permit-based ones, a deposit account for
   * custodial venues. Known at construction (venues are built from their
   * on-chain config), hence a plain readonly value.
   *
   * A venue with register() sends that authorization itself.
   */
  readonly venueAddress: string;

  /**
   * Optional authorize step of this side: everything except the execution.
   * 1. Record the deal on the venue (give against take, for operationId).
   * 2. Then approve the venue for give.amount of give.token. The venue knows
   *    its spender: 1 ERC20 approve for an allowance venue, the ERC20
   *    allowance to Permit2 plus the Permit2 approval for a Permit2 venue.
   *
   * Moves no funds. Retry-safe: it sends only what is missing and resolves
   * with the same registering transaction. A side registered on other terms,
   * or already executed, fails.
   */
  register?(wallet: TokenWallet, intent: SwapIntent, logger: Logger): Promise<TokenOperationResult>;

  /**
   * Settle the calling side of the swap. Synchronous contract: resolves only
   * once both legs have crossed (AMM venues execute in a single transaction;
   * bilateral venues submit this leg and wait for the counterparty's mirror),
   * or fails when intent.deadline passes.
   *
   * A venue with register(): swap() is the execution only. It checks both
   * registered sides and both authorizations against the intent, then
   * crosses both legs, or reports the counterparty's execution. It never
   * registers and never approves. A side that is not registered fails.
   * The side that must not execute calls monitor() instead.
   *
   * Implementations MUST be resumable and race-safe:
   * - if this side's leg is already recorded on-chain for the operationId
   *   (e.g. a retry after a crash), resume waiting instead of resubmitting;
   * - if the submission loses a race against the counterparty's simultaneous
   *   call, recover by mirroring or waiting — both parties calling swap()
   *   concurrently with mirrored intents is the normal single-operator flow.
   */
  swap(wallet: TokenWallet, intent: SwapIntent, logger: Logger): Promise<SwapSubmission>;

  /**
   * Optional observer side, with register(): wait until the registered deal
   * is executed, and report that execution. Sends no transaction. Fails when
   * intent.deadline passes: preparedTransactionId then marks this side as
   * still registered, so the counterparty's swap() can still execute it.
   */
  monitor?(wallet: TokenWallet, intent: SwapIntent, logger: Logger): Promise<SwapSubmission>;
}
