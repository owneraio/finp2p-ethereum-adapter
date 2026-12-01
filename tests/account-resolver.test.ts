import { ledgerAccountAddress } from '../src/services/accounts/account-resolver';

describe('ledgerAccountAddress', () => {
  const CHAIN = 11155111n;
  const ADDR = '0x742d35Cc6634C0532925a3b844Bc9e7595f2bD18';

  test('walletAccount address passes through', () => {
    expect(ledgerAccountAddress({ type: 'walletAccount', address: ADDR }, CHAIN)).toBe(ADDR);
  });

  test('caip10Account on this chain resolves', () => {
    expect(ledgerAccountAddress({ type: 'caip10Account', network: 'eip155:11155111', address: ADDR }, CHAIN)).toBe(ADDR);
  });

  test('caip10Account on another chain throws instead of settling here', () => {
    expect(() => ledgerAccountAddress({ type: 'caip10Account', network: 'eip155:1', address: ADDR }, CHAIN))
      .toThrow(/does not match this adapter's chain/);
  });

  test('non-eip155 caip10 network throws', () => {
    expect(() => ledgerAccountAddress({ type: 'caip10Account', network: 'cosmos:cosmoshub-4', address: ADDR }, CHAIN))
      .toThrow(/does not match this adapter's chain/);
  });

  test('custodialAccount carries no address', () => {
    expect(ledgerAccountAddress({ type: 'custodialAccount', provider: 'custodian', vaultAccountId: '85' }, CHAIN)).toBeUndefined();
  });

  test('absent account is undefined', () => {
    expect(ledgerAccountAddress(undefined, CHAIN)).toBeUndefined();
  });
});
