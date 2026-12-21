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
 *
 * A venue with register() splits a swap into 2 calls per side.
 * register() is the authorize step: it records the deal of this side and
 * gives the venue the authorization. swap() is the execution. No
 * auto-approval: swap() of such a venue never approves. The approval lives
 * inside register(), which the adapter calls as its own explicit step.
 *
 * A venue without register() keeps the 1-call swap() of 0.29.1.
 */
export interface SwapVenue {
  /**
   * The address that the authorization of give.party names first: the ERC20
   * spender for an allowance venue, Permit2 for a Permit2 venue, a deposit
   * account for a custodial venue. Known at construction, so a plain
   * readonly value.
   *
   * A venue with register() sends the authorization itself, inside
   * register(). The venue knows its spender, so the adapter needs no
   * spender. A venue without register() expects the authorization at this
   * address before swap().
   */
  readonly venueAddress: string;

  /**
   * Optional register part: everything of this side except the execution.
   * The adapter calls it in the AUTHORIZE step, once per side.
   *
   * Part a: record the whole deal of this side on the venue (give against
   * take, for intent.operationId).
   *
   * Part b: then give the venue the authorization to move give.amount of
   * give.token from give.party. The venue knows its spender and sends the
   * approval itself. An allowance venue sends 1 ERC20 approve to its swap
   * contract. A Permit2 venue sends the ERC20 allowance to Permit2 and the
   * on-chain Permit2 approval of its swap contract.
   *
   * The order is fixed: record the deal first, then approve. Move no funds.
   *
   * Retry-safe: a side already registered on the same terms is not sent
   * again, and a retry completes a missing authorization. A success carries
   * the registering transaction, the same one on every retry. A side
   * registered on other terms, or an executed operationId, is a failure.
   */
  register?(wallet: TokenWallet, intent: SwapIntent, logger: Logger): Promise<TokenOperationResult>;

  /**
   * Settle this side of the swap. Synchronous contract: resolves only once
   * both legs have crossed, or fails when intent.deadline passes.
   *
   * A venue with register(): swap() is the execution and takes the whole
   * intent again. It checks the registered deal of both sides against the
   * intent and checks both authorizations. Then it crosses both legs in 1
   * transaction. If the counterparty already sent the execution, it reports
   * that execution. If the counter side is not registered yet, it waits
   * until intent.deadline. swap() never registers and never approves. A side
   * that is not registered is a final failure: call register() first.
   *
   * A venue without register(): submit this side and wait for the mirror
   * (bilateral venues), or settle in 1 transaction (AMM venues).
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
