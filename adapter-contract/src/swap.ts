import type { TokenWallet, Logger, TokenOperationResult } from './types';

export interface SwapSide {
  token: string;
  party: string;
  amount: bigint;
}

/**
 * A signed authorization of give.party, for a venue that takes one, for
 * example a Permit2 PermitSingle or a Permit2 PermitWitnessTransferFrom. The
 * venue defines the signed message. It rebuilds the message from these
 * fields, from the intent and from its own config. The party or the adapter
 * signs it outside the SPI. register() or swap() presents it. It authorizes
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
 * A venue that crosses the 2 legs of a swap atomically, on 1 ledger.
 * wallet acts for give.party in every method. A venue may require that
 * wallet.signer is give.party. It then refuses a relaying wallet.
 */
export interface SwapVenue {
  /**
   * The address at which give.party directs its authorization (or deposit):
   * the ERC20 spender for an allowance venue, Permit2 for a Permit2 venue, a
   * deposit account for a custodial venue. The authorization is an explicit
   * step before register() or swap(), outside both. The adapter or the party
   * runs it. Known at construction, so a plain readonly value.
   */
  readonly venueAddress: string;

  /**
   * Optional register part. Record this side (give against take) for
   * intent.operationId ahead of the execution. Present intent.permit when the
   * venue takes one. Check that the authorization of give.party covers
   * give.amount, and record nothing when it does not. Move no funds, grant
   * nothing, sign nothing. A side already registered on the same terms is a
   * success that carries the registering transaction. A side registered on
   * other terms, or an executed operationId, is a failure.
   */
  register?(wallet: TokenWallet, intent: SwapIntent, logger: Logger): Promise<TokenOperationResult>;

  /**
   * Settle this side of the swap. Synchronous contract: resolves only once
   * both legs have crossed, or fails when intent.deadline passes.
   *
   * A venue without register(): submit this side and wait for the mirror
   * (bilateral venues), or settle in 1 transaction (AMM venues).
   *
   * A venue with register(): register this side first when it is not
   * registered, so an adapter that never calls register() works unchanged.
   * Then execute once the counter side is registered on mirrored terms. Else
   * wait until intent.deadline.
   *
   * swap() never grants: the authorization of give.party is in place before
   * the call.
   *
   * Implementations MUST be resumable and race-safe:
   * - decide from venue state: an executed operationId reports that
   *   execution, and a side already recorded is not sent again (a retry
   *   after a crash);
   * - a submission or an execution that loses a race against the
   *   counterparty's simultaneous call recovers from venue state. Both
   *   parties call swap() at the same time with mirrored intents: that is the
   *   normal flow.
   */
  swap(wallet: TokenWallet, intent: SwapIntent, logger: Logger): Promise<SwapSubmission>;
}
