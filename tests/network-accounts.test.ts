import { AccountInvalidShapeError, storage } from "@owneraio/finp2p-nodejs-skeleton-adapter";
import { EvmNetworkAccountValidator } from "../src/services/accounts";
import { WalletResolutionMode } from "@owneraio/finp2p-ethereum-orchestrator";
import { OnChainTokenService, OnChainNetworkAccountService, CredentialsMappingService, probeWalletResolutionMode } from "../src/services/onchain";

const ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

describe("EvmNetworkAccountValidator", () => {

  const validator = new EvmNetworkAccountValidator();

  test("accepts a wallet with a valid EVM address", async () => {
    await expect(validator.validate({ type: "walletAccount", address: ADDRESS })).resolves.toBeUndefined();
  });

  test("rejects non-wallet account types", async () => {
    await expect(validator.validate({ type: "none" })).rejects.toThrow(AccountInvalidShapeError);
  });

  test("rejects malformed addresses", async () => {
    await expect(validator.validate({ type: "walletAccount", address: "not-an-address" } as any)).rejects.toThrow(AccountInvalidShapeError);
    await expect(validator.validate({ type: "walletAccount", address: "0x1234" } as any)).rejects.toThrow(AccountInvalidShapeError);
  });
});

describe("OnChainTokenService credential resolution", () => {

  const FIN_ID = "02b3e7cbe9b2e91832ea4a11a17a2e30d3cf52dae486ec1e1e3d0741e1f77210ab";

  const contractMock = (registered: boolean) => ({
    getCredentialAddress: registered
      ? jest.fn().mockResolvedValue(ADDRESS)
      : jest.fn().mockRejectedValue(new Error("credential not found")),
    addCredential: jest.fn().mockResolvedValue({ hash: "0x0" }),
  });

  const ensure = (service: OnChainTokenService, finId: string) =>
    (service as any).ensureCredential(finId);

  test("known credential resolves and is cached", async () => {
    const contract = contractMock(true);
    const service = new OnChainTokenService(contract as any, undefined, undefined, undefined, undefined);
    await ensure(service, FIN_ID);
    await ensure(service, FIN_ID);
    expect(contract.getCredentialAddress).toHaveBeenCalledTimes(1);
    expect(contract.addCredential).not.toHaveBeenCalled();
  });

  test("unknown credential rethrows — never registers during checking", async () => {
    const contract = contractMock(false);
    const service = new OnChainTokenService(contract as any, undefined, undefined, undefined, undefined);
    await expect(ensure(service, FIN_ID)).rejects.toThrow("credential not found");
    expect(contract.addCredential).not.toHaveBeenCalled();
  });
});

describe("OnChainNetworkAccountService onboarding", () => {

  const storeMock = (): jest.Mocked<storage.NetworkAccountStore> => ({
    insert: jest.fn().mockImplementation(async (row) => row),
    getByFinId: jest.fn().mockResolvedValue(undefined),
    remove: jest.fn().mockResolvedValue(undefined),
  });

  const contractMock = () => ({
    addCredential: jest.fn().mockResolvedValue({ hash: "0x0" }),
  });

  const FIN_ID = "02b3e7cbe9b2e91832ea4a11a17a2e30d3cf52dae486ec1e1e3d0741e1f77210ab";

  const build = (store: storage.NetworkAccountStore, contract: any, mode: WalletResolutionMode) =>
    new OnChainNetworkAccountService(store, contract, mode, new EvmNetworkAccountValidator());

  test("wallet-mapping: bind-existing registers the wallet in the credentials registry", async () => {
    const store = storeMock();
    const contract = contractMock();
    const op = await build(store, contract, WalletResolutionMode.WalletMapping)
      .createAccount("ik-1", "org", "asset", FIN_ID, { account: { type: "walletAccount", address: ADDRESS } });
    expect(op.type).toBe("success");
    expect((op as any).record.account).toEqual({ type: "walletAccount", address: ADDRESS });
    expect(contract.addCredential).toHaveBeenCalledWith(FIN_ID, ADDRESS);
    expect(store.insert).toHaveBeenCalledTimes(1);
  });

  test("wallet-mapping: create-new is not supported — the adapter never derives a wallet off-chain", async () => {
    const store = storeMock();
    const contract = contractMock();
    await expect(build(store, contract, WalletResolutionMode.WalletMapping).createAccount("ik-2", "org", "asset", FIN_ID, undefined))
      .rejects.toThrow(/create-new account mode is not supported/);
    expect(contract.addCredential).not.toHaveBeenCalled();
    expect(store.insert).not.toHaveBeenCalled();
  });

  test("wallet-mapping: bind-existing with invalid wallet is rejected before any chain call", async () => {
    const store = storeMock();
    const contract = contractMock();
    await expect(build(store, contract, WalletResolutionMode.WalletMapping)
      .createAccount("ik-2b", "org", "asset", FIN_ID, { account: { type: "walletAccount", address: "0x1234" } as any }))
      .rejects.toThrow(AccountInvalidShapeError);
    expect(contract.addCredential).not.toHaveBeenCalled();
    expect(store.insert).not.toHaveBeenCalled();
  });

  test("finId-derivation (demo): onboarding is a no-op success — no registration, nothing stored", async () => {
    const store = storeMock();
    const contract = contractMock();
    const service = build(store, contract, WalletResolutionMode.FinIdDerivation);
    const op = await service.createAccount("ik-3", "org", "asset", FIN_ID, { account: { type: "walletAccount", address: ADDRESS } });
    expect(op.type).toBe("success");
    expect((op as any).record.account).toEqual({ type: "walletAccount", address: ADDRESS });
    expect(contract.addCredential).not.toHaveBeenCalled();
    expect(store.insert).not.toHaveBeenCalled();

    const removed = await service.removeAccount("ik-4", "acc-1");
    expect(removed.type).toBe("success");
    expect(store.remove).not.toHaveBeenCalled();
  });
});

describe("CredentialsMappingService wallet resolution modes", () => {

  const FIN_ID = "02b3e7cbe9b2e91832ea4a11a17a2e30d3cf52dae486ec1e1e3d0741e1f77210ab";
  const contractMock = () => ({
    addCredential: jest.fn().mockResolvedValue({ hash: "0x0" }),
    removeCredential: jest.fn().mockResolvedValue({ hash: "0x0" }),
    getCredentialAddress: jest.fn().mockResolvedValue(ADDRESS),
  });

  test("wallet-mapping: writes reach the credentials registry", async () => {
    const contract = contractMock();
    const service = new CredentialsMappingService(contract as any, WalletResolutionMode.WalletMapping);
    await service.saveAccount(FIN_ID, { ledgerAccountId: ADDRESS });
    await service.deleteAccount(FIN_ID);
    expect(contract.addCredential).toHaveBeenCalledWith(FIN_ID, ADDRESS);
    expect(contract.removeCredential).toHaveBeenCalledWith(FIN_ID);
  });

  test("finId-derivation (demo): writes are no-ops — the registry is disabled", async () => {
    const contract = contractMock();
    const service = new CredentialsMappingService(contract as any, WalletResolutionMode.FinIdDerivation);
    const saved = await service.saveAccount(FIN_ID, { ledgerAccountId: ADDRESS });
    await service.deleteAccount(FIN_ID);
    expect(saved).toEqual({ finId: FIN_ID, fields: { ledgerAccountId: ADDRESS } });
    expect(contract.addCredential).not.toHaveBeenCalled();
    expect(contract.removeCredential).not.toHaveBeenCalled();
  });
});

describe("probeWalletResolutionMode fallback", () => {

  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

  test("a healthy probe reports the contract's mode", async () => {
    const contract = { getWalletResolutionMode: async () => WalletResolutionMode.FinIdDerivation } as any;
    expect(await probeWalletResolutionMode(contract, logger)).toBe(WalletResolutionMode.FinIdDerivation);
  });

  test("a probe failure defaults to WalletMapping instead of stopping the application", async () => {
    const contract = { getWalletResolutionMode: async () => { throw new Error("execution reverted"); } } as any;
    expect(await probeWalletResolutionMode(contract, logger)).toBe(WalletResolutionMode.WalletMapping);
  });
});
