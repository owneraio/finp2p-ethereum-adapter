// @ts-nocheck
// Integration test: drives AUTHORIZE and its RevertAuthorize rollback end-to-end through the
// adapter's OnChainTokenService against a live FINP2POperator AND a deployed AllowanceSwap venue
// on a local EVM. Passing a real relatedSwap exercises the recording path the old body skipped:
//
//   authorize(..., relatedSwap)  -> grants the venue an ERC20 allowance AND records the swap terms
//                                   on the venue (FINP2POperator.authorize -> venue.recordAuthorization)
//   rollback(quantity=0)         -> core's RevertAuthorize; reads the recorded terms keyed by the
//                                   swap operationId and decrements by that exact amount
//
// Gated like the other chain-touching tests: needs an EVM at ETH_RPC_URL (default a local hardhat
// node). Run with: npx jest --config jest.authorize-rollback.config.js
import { JsonRpcProvider, Wallet, ContractFactory, NonceManager } from "ethers";
import { randomBytes } from "crypto";
import { v4 as uuid } from "uuid";
import {
  FinP2PContract,
  term,
  termToEIP712,
  newInvestmentMessage,
  emptyLoanTerms,
  signEIP712,
  getFinId,
  finIdToAddress,
  PrimaryType,
} from "@owneraio/finp2p-ethereum-orchestrator";
import { ERC20WithOperator__factory } from "@owneraio/finp2p-ethereum-erc20-plugin";
import { OnChainTokenService, InMemoryExecDetailsStore } from "../src/services/onchain";

const FINP2P = require("@owneraio/finp2p-ethereum-orchestrator/dist/artifacts/contracts/finp2p/FINP2POperator.sol/FINP2POperator.json");
const ALLOWANCE_SWAP = require("@owneraio/finp2p-ethereum-allowance-swap/artifacts/contracts/AllowanceSwap.sol/AllowanceSwap.json");

const RPC = process.env.ETH_RPC_URL || "http://127.0.0.1:8545";
// Standard hardhat/anvil account #0 — deployer and operator.
const OPERATOR_PK = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const DEC = 2;
const AMOUNT = "10";
const logger: any = { info() {}, warn() {}, error() {}, debug() {}, trace() {} };

const toUnits = (n: string) => BigInt(n) * 10n ** BigInt(DEC);
const mkInvestor = () => {
  const signer = Wallet.createRandom();
  const finId = getFinId(signer);
  return { signer, finId, address: finIdToAddress(finId) };
};

// Integration suite: runs only when RUN_EVM_INTEGRATION is set (and needs an EVM at ETH_RPC_URL).
// Otherwise the whole suite is reported as SKIPPED, never a silent pass. A CI job that stands up an
// anvil/hardhat node sets the flag; without it the suite is explicitly skipped.
const runEvm = !!process.env.RUN_EVM_INTEGRATION;
const describeEvm = runEvm ? describe : describe.skip;

describeEvm("OnChainTokenService authorize -> rollback(revert) against a live venue", () => {
  let provider: JsonRpcProvider;
  let assetToken: any;
  let venue: any;
  let assetId: string;
  let settlementId: string;
  let venueAddress: string;
  let service: OnChainTokenService;
  let seller: ReturnType<typeof mkInvestor>;
  let buyer: ReturnType<typeof mkInvestor>;
  let verifyingContract: string;
  let signVerifyingContract: string;
  let chainId: bigint;

  beforeAll(async () => {
    provider = new JsonRpcProvider(RPC, undefined, { staticNetwork: true });
    // The flag asked for the integration run, so an unreachable EVM fails loudly rather than passing silently.
    await provider.getNetwork();

    // NonceManager serializes nonce allocation so the setup deploys and the service's own
    // authorize/rollback transactions (all from account #0) can't race on the EVM's tx nonce.
    const operator = new NonceManager(new Wallet(OPERATOR_PK, provider));
    const operatorAddress = await operator.getAddress();

    const contract = await new ContractFactory(FINP2P.abi, FINP2P.bytecode, operator).deploy(operatorAddress, 0);
    await contract.waitForDeployment();
    verifyingContract = await contract.getAddress();
    // Sign against the contract's own EIP-712 domain, exactly as it reconstructs it when verifying.
    const dom = await contract.eip712Domain();
    chainId = dom.chainId;
    signVerifyingContract = dom.verifyingContract;

    // Both legs need a deployed, associated ERC20: recording the swap terms reads the asset and the
    // settlement token addresses, so the settlement leg can't be a bare fiat assetId here.
    assetId = `bank-us:102:${uuid()}`;
    settlementId = `bank-us:fiat:${uuid()}`;
    assetToken = await new ERC20WithOperator__factory(operator).deploy(assetId, assetId, DEC, verifyingContract);
    await assetToken.waitForDeployment();
    const settlementToken = await new ERC20WithOperator__factory(operator).deploy(settlementId, settlementId, DEC, verifyingContract);
    await settlementToken.waitForDeployment();
    await (await contract.associateAsset(assetId, await assetToken.getAddress())).wait();
    await (await contract.associateAsset(settlementId, await settlementToken.getAddress())).wait();

    // The real AllowanceSwap venue, with the operator contract granted OPERATOR_ROLE so
    // FINP2POperator.authorize can record swap terms on it (recordAuthorization is operator-gated).
    venue = await new ContractFactory(ALLOWANCE_SWAP.abi, ALLOWANCE_SWAP.bytecode, operator).deploy(operatorAddress);
    await venue.waitForDeployment();
    venueAddress = await venue.getAddress();
    await (await venue.grantOperatorTo(verifyingContract)).wait();

    seller = mkInvestor();
    buyer = mkInvestor();
    await (await contract.addCredential(seller.finId, seller.address)).wait();
    await (await contract.addCredential(buyer.finId, buyer.address)).wait();

    const finP2PContract = new FinP2PContract(provider, operator, verifyingContract, logger);
    service = new OnChainTokenService(
      finP2PContract, undefined, new InMemoryExecDetailsStore(), undefined, undefined, undefined,
      { venueAddress } as any,
    );
  }, 180000);

  test("authorize records the swap terms on the venue; revert reads them and decrements the grant", async () => {
    const swapOperationId = `swap-${uuid()}`;
    const assetTerm = term(assetId, 0, AMOUNT); // AssetType.FinP2P = 0
    const settlementTerm = term(settlementId, 1, "100"); // AssetType.Fiat = 1
    const nonce = randomBytes(32).toString("hex");

    const { types, message } = newInvestmentMessage(
      PrimaryType.Selling, nonce, buyer.finId, seller.finId,
      termToEIP712(assetTerm), termToEIP712(settlementTerm), emptyLoanTerms(),
    );
    // The wrapper prepends `0x`, matching the FinP2P API's un-prefixed hex signatures — strip it here.
    const signature = (await signEIP712(chainId, signVerifyingContract, types, message, seller.signer)).replace(/^0x/, "");
    const ast = { assetId, assetType: "finp2p" };
    const template = {
      type: "EIP712", primaryType: "Selling",
      message: {
        buyer: { idkey: buyer.finId }, seller: { idkey: seller.finId },
        asset: { assetId, assetType: "finp2p", amount: AMOUNT },
        settlement: { assetId: settlementId, assetType: "fiat", amount: "100" },
      },
    };
    // The authorize grants exactly the swap's asset leg.
    const relatedSwap = {
      swapOperationId,
      asset: { source: { finId: seller.finId }, destination: { finId: buyer.finId }, asset: ast, amount: AMOUNT },
      settlement: { source: { finId: buyer.finId }, destination: { finId: seller.finId }, asset: { assetId: settlementId, assetType: "fiat" }, amount: "100" },
    };

    const granted = await service.authorize(
      "idem-grant", nonce, { finId: seller.finId }, { finId: buyer.finId }, ast, AMOUNT,
      { signature, template } as any, "op-authorize-1", undefined, undefined as any, relatedSwap as any,
    );
    expect(granted).toMatchObject({ type: "success" });
    expect(await assetToken.allowance(seller.address, venueAddress)).toBe(toUnits(AMOUNT));

    // The terms were actually recorded on the venue — the path the old test never exercised.
    const recorded = await venue.getAuthorizedTerms(swapOperationId);
    expect(recorded.party).toBe(seller.address);
    expect(recorded.amount).toBe(toUnits(AMOUNT));

    // Core's RevertAuthorize arrives as /assets/rollback with quantity 0 and the swap operationId;
    // the revert reads the recorded amount and decrements by it, back to 0.
    const reverted = await service.rollback(
      "idem-revert", { finId: seller.finId }, ast, "0", swapOperationId, undefined, "authorize",
    );
    expect(reverted).toMatchObject({ type: "success" });
    expect(await assetToken.allowance(seller.address, venueAddress)).toBe(0n);
  }, 180000);
});
