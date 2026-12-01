import { LedgerAccount } from '@owneraio/finp2p-nodejs-skeleton-adapter';

/** Address carried by an instruction-leg account, if its variant has one
 *  (custodialAccount doesn't).
 *  A caip10Account is only usable when it names this adapter's chain; a
 *  mismatch throws rather than settling on the wrong network. */
export function ledgerAccountAddress(account: LedgerAccount | undefined, chainId: bigint): string | undefined {
  if (!account) return undefined;
  switch (account.type) {
    case 'walletAccount':
      return account.address;
    case 'caip10Account': {
      const eip155 = /^eip155:(\d+)$/.exec(account.network);
      if (!eip155 || BigInt(eip155[1]) !== chainId) {
        throw new Error(`caip10 account network '${account.network}' does not match this adapter's chain eip155:${chainId}`);
      }
      return account.address;
    }
    default:
      return undefined;
  }
}
