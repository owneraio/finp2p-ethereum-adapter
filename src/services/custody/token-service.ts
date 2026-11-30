import {
  Asset, AssetBind, AssetCreationStatus, AssetDenomination, AssetNotFoundError, InstructionCapability,
  Balance, Destination, ExecutionContext, HealthService, OperationType, Receipt,
  ReceiptOperation, Signature, Source, SwapLeg, SwapOperation, TokenService, EscrowService,
  failedReceiptOperation, failedAssetCreation, failedSwapOperation,
  successfulSwapOperation
} from '@owneraio/finp2p-nodejs-skeleton-adapter';
import { contractRequired, contractUnavailable, custodyCapabilities, pickVenue } from '../onchain/capabilities';
import { NamedSwapVenue, checksOwnDeadline, settleSwaps } from '../../swap-venues';
import winston from 'winston';
import { isAddress, parseUnits, Provider, Signer, Wallet, ZeroAddress } from "ethers";
import { AssetRecord, ReleaseType, TokenOperationResult, SwapIntent, SwapVenue, mirrored } from '@owneraio/finp2p-ethereum-adapter-contract';
import { CustodyProvider, CustodyWallet } from './custody-provider';
import { AccountResolver, AssetStore, ledgerAccountAddress, validateSwapWallets } from "../accounts";
import { tokenStandardRegistry } from '../../integrations/token-standards/registry';
import { TokenStandardName as ERC20_TOKEN_STANDARD, DEFAULT_NEW_ERC20_DECIMALS } from '@owneraio/finp2p-ethereum-erc20-plugin';
import { buildOperationContext, deriveReleaseType } from "../operations";
import { runWithIdempotencyKey } from './idempotency-scope';

/** LedgerBindingNotSupportedErr — the ledger does not support the requested network/standard. */
const LEDGER_BINDING_NOT_SUPPORTED = 7311;

function resultToReceipt(
  result: TokenOperationResult, ast: Asset, operationType: OperationType, quantity: string,
  source: Source | undefined,
  destination: Destination | undefined,
  exCtx: ExecutionContext | undefined, operationId: string | undefined,
): ReceiptOperation {
  if (result.status === 'failure') {
    return failedReceiptOperation(1, result.reason);
  }
  return {
    operation: "receipt",
    type: "success",
    receipt: {
      id: result.transactionId,
      asset: ast,
      source,
      destination,
      operationType,
      proof: undefined,
      quantity,
      timestamp: result.timestamp,
      tradeDetails: { executionContext: exCtx },
      transactionDetails: { operationId, transactionId: result.transactionId }
    }
  };
}

const swapMovementReceipt = (id: string, transactionId: string, operationId: string, leg: SwapLeg,
                             exCtx: ExecutionContext | undefined, timestamp: number): Receipt => ({
  id,
  asset: leg.asset,
  source: leg.source,
  destination: leg.destination,
  quantity: leg.quantity,
  operationType: "swap",
  proof: undefined,
  timestamp,
  tradeDetails: { executionContext: exCtx },
  transactionDetails: { transactionId, operationId },
});

/**
 * Custody-backed token & escrow operations (direct account model).
 *
 * Gas model — funding is plan-scoped, not per-operation: the signing wallets
 * of a plan's instructions are topped up once at plan approval by
 * GasPrefundingOption (see ConfigurablePlanApprovalService), so these methods
 * assume the wallet they sign with already holds gas and do not self-fund.
 *
 * Consequence: an operation reaching these methods WITHOUT a preceding
 * approvePlan for its plan — a standalone/non-plan call, or a wallet drained
 * between approval and execution — will fail with an insufficient-funds error
 * rather than lazily topping up. If a deployment needs standalone direct
 * operations with self-funding, wallets must be funded out of band (or a
 * gas-check step reintroduced explicitly for that path).
 */
export class CustodyTokenService implements TokenService, EscrowService, HealthService {

  constructor(
    readonly logger: winston.Logger,
    readonly custodyProvider: CustodyProvider,
    // hold/release/rollback and escrow-backed redeem sign from here; absent
    // (no ASSET_ESCROW_CUSTODY_ACCOUNT_ID) those operations fail closed while
    // everything else works.
    readonly escrowWallet: CustodyWallet | undefined,
    readonly readProvider: Provider,
    readonly accountMapping: AccountResolver,
    readonly assetStore: AssetStore,
    // env-injected issuer (ASSET_ISSUER_PRIVATE_KEY) — signs deploys and is the
    // per-call wallet for mint; never a custody wallet. Absent when the key is
    // not configured: deploy/issue then fail closed instead of stranding assets
    // behind a throwaway signer.
    readonly issuerWallet: CustodyWallet | undefined,
    // configured swap venues, the first is the default; empty disables swap
    readonly swapVenues: NamedSwapVenue[] = [],
    reportCapabilities: boolean = false,
  ) {
    if (reportCapabilities) {
      this.getCapabilities = (asset) => this.assetCapabilities(asset);
    }
  }

  /** Set only when capability reporting is enabled; the route answers 501 otherwise. */
  getCapabilities?: (asset: Asset) => Promise<InstructionCapability[]>;

  private readSigner?: Signer;

  private capabilities(chainId: bigint): InstructionCapability[] {
    return custodyCapabilities(chainId, { issuer: this.issuerWallet !== undefined, escrow: this.escrowWallet !== undefined }, this.swapVenues);
  }

  private reportedCapabilities(chainId: bigint): { capabilities?: InstructionCapability[] } {
    return this.getCapabilities ? { capabilities: this.capabilities(chainId) } : {};
  }

  private async assetCapabilities(asset: Asset): Promise<InstructionCapability[]> {
    if (await this.assetStore.getAsset(asset.assetId) === undefined) {
      throw new AssetNotFoundError(`asset ${asset.assetId} not found`);
    }
    const { chainId } = await this.readProvider.getNetwork();
    return this.capabilities(chainId);
  }

  /**
   * Custody providers list no contracts, so a requested contract is refused
   * before any chain call.
   */
  private refuseContract(instruction: string, exCtx: ExecutionContext | undefined): ReceiptOperation | undefined {
    return exCtx?.contract === undefined ? undefined : failedReceiptOperation(1, contractUnavailable(exCtx.contract, instruction));
  }

  /**
   * The venue for a swap: the one whose listed address the request names, or an
   * error before any chain call. A request that names no contract runs on the
   * first venue, or is refused when capability reporting is on.
   */
  private async pickSwapVenue(exCtx: ExecutionContext | undefined): Promise<{ venue: SwapVenue } | { error: string }> {
    const requested = exCtx?.contract;
    if (requested === undefined) {
      if (this.swapVenues.length === 0) return { error: 'Swap is not supported: no swap venue is configured' };
      return this.getCapabilities ? { error: contractRequired('SWAP') } : { venue: this.swapVenues[0].venue };
    }
    if (this.swapVenues.length === 0) return { error: contractUnavailable(requested, 'SWAP') };
    try {
      const { chainId } = await this.readProvider.getNetwork();
      return pickVenue(exCtx, this.swapVenues, chainId, this.getCapabilities !== undefined);
    } catch (e) {
      return { error: `${e}` };
    }
  }

  private requireEscrow(): CustodyWallet {
    if (!this.escrowWallet) throw new Error('No escrow wallet configured — set ASSET_ESCROW_CUSTODY_ACCOUNT_ID to enable hold/release/rollback and escrow-backed redeem');
    return this.escrowWallet;
  }

  private issuerSigner(): Signer {
    if (this.issuerWallet) return this.issuerWallet.signer;
    this.readSigner ??= Wallet.createRandom().connect(this.readProvider);
    return this.readSigner;
  }

  async liveness(): Promise<void> {
    await this.readProvider.getNetwork();
  }

  async readiness(): Promise<void> {
    await this.readProvider.getBlockNumber();
  }

  private async resolveAddress(finId: string): Promise<string> {
    const address = await this.accountMapping.resolveAccount(finId);
    if (address === undefined) throw new Error(`Cannot resolve address for finId: ${finId}`);
    return address;
  }

  private async assetRecord(assetId: string): Promise<AssetRecord> {
    const dbAsset = await this.assetStore.getAsset(assetId);
    if (dbAsset === undefined) throw new Error(`Asset ${assetId} is not registered in DB`);
    return {
      contractAddress: dbAsset.contract_address,
      decimals: dbAsset.decimals,
      tokenStandard: dbAsset.token_standard,
    };
  }

  private async resolveSourceWallet(finId: string): Promise<{ address: string; wallet: CustodyWallet } | undefined> {
    const full = this.accountMapping.resolveFullAccount
      ? await this.accountMapping.resolveFullAccount(finId)
      : undefined;

    if (full?.custodyAccountId && this.custodyProvider.createWalletForCustodyId) {
      const wallet = await this.custodyProvider.createWalletForCustodyId(full.custodyAccountId);
      return { address: full.ledgerAccountId, wallet };
    }

    const address = full?.ledgerAccountId ?? await this.accountMapping.resolveAccount(finId);
    if (!address) return undefined;
    const wallet = await this.custodyProvider.resolveWallet(address);
    if (!wallet) return undefined;
    return { address, wallet };
  }

  async createAsset(
    idempotencyKey: string, assetId: string, assetBind: AssetBind,
    assetMetadata: any, assetName: string | undefined, issuerId: string | undefined,
    assetDenomination: AssetDenomination | undefined,
  ): Promise<AssetCreationStatus> {
    const explicitStandard = assetBind.standard;
    const requestedStandard = explicitStandard ?? ERC20_TOKEN_STANDARD;
    const { chainId } = await this.readProvider.getNetwork();
    const defaultNetwork = `eip155:${chainId}`;

    const tokenAddress = assetBind.tokenId;

    if (tokenAddress === undefined) {
      if (assetBind.network && assetBind.network !== defaultNetwork) {
        return failedAssetCreation(LEDGER_BINDING_NOT_SUPPORTED,
          `unsupported ledger network '${assetBind.network}', only ${defaultNetwork} is supported`);
      }
      if (!tokenStandardRegistry.has(requestedStandard)) {
        return failedAssetCreation(LEDGER_BINDING_NOT_SUPPORTED,
          `unsupported token standard '${requestedStandard}', available: ${tokenStandardRegistry.availableStandards.join(', ')}`);
      }
    } else if (!tokenStandardRegistry.has(requestedStandard)) {
      this.logger.error(`createAsset: assetId=${assetId} requested token standard '${requestedStandard}' is not registered; available: ${tokenStandardRegistry.availableStandards.join(', ')}`);
    }
    const standard = tokenStandardRegistry.resolve(requestedStandard);
    this.logger.info(`createAsset: assetId=${assetId} token standard '${requestedStandard}'${explicitStandard === undefined ? ' (defaulted, none requested)' : ''} resolved to ${standard.constructor.name}`);

    if (tokenAddress === undefined) {
      this.logger.info(`createAsset: deploy path — assetId=${assetId} standard=${requestedStandard} name=${assetName ?? 'OWNERACOIN'}`);
      if (!this.issuerWallet) {
        return failedAssetCreation(1, 'ASSET_ISSUER_PRIVATE_KEY is not set — refusing to deploy an asset a throwaway signer would strand');
      }
      const wallet = this.issuerWallet;
      const symbol = "OWNERA"; // TODO: align with product team which metadata fields to use for token name/symbol/decimals
      const result = await standard.deploy(wallet, assetName ?? "OWNERACOIN", symbol, DEFAULT_NEW_ERC20_DECIMALS, this.logger);
      await this.assetStore.saveAsset({
        contract_address: result.contractAddress,
        decimals: result.decimals,
        token_standard: result.tokenStandard,
        id: assetId,
      });
      // TODO(custody-registration): onAssetRegistered forwards to the custody
      // provider's ERC20 registration (Fireblocks registerNewAsset). It is an
      // ERC20-custody-only concern — collateral/registry standards are not
      // custody-held tokens and fail registration — and it lost its gate when
      // isErc20Compatible was retired. Disabled pending a purpose-specific
      // capability; reassess whether this feature is needed before re-enabling.
      // await this.custodyProvider.onAssetRegistered?.(result.contractAddress, symbol);

      return {
        operation: "createAsset",
        type: "success",
        result: { ledgerIdentifier: { assetIdentifierType: 'CAIP-19', network: defaultNetwork, tokenId: result.contractAddress, standard: result.tokenStandard }, reference: undefined, ...this.reportedCapabilities(chainId) }
      };
    } else {
      this.logger.info(`createAsset: bind path — assetId=${assetId} standard=${requestedStandard} tokenAddress=${tokenAddress} network=${assetBind.network ?? defaultNetwork}`);

      const decimals = await standard.decimals(this.readProvider, tokenAddress, this.logger);
      this.logger.info(`createAsset: standard '${requestedStandard}' reported decimals=${decimals} for ${tokenAddress}`);
      await this.assetStore.saveAsset({
        contract_address: tokenAddress,
        decimals,
        token_standard: requestedStandard,
        id: assetId,
      });

      // TODO(custody-registration): see the deploy path above — disabled pending
      // a purpose-specific capability; reassess before re-enabling.
      // await this.custodyProvider.onAssetRegistered?.(tokenAddress);

      return {
        operation: "createAsset",
        type: "success",
        result: { ledgerIdentifier: { assetIdentifierType: 'CAIP-19', network: assetBind.network || defaultNetwork, tokenId: tokenAddress, standard: requestedStandard }, reference: undefined, ...this.reportedCapabilities(chainId) }
      };
    }
  }

  async getBalance(ast: Asset, finId: string): Promise<string> {
    const address = await this.accountMapping.resolveAccount(finId);
    if (address === undefined) return "0";
    const asset = await this.assetRecord(ast.assetId);
    const standard = tokenStandardRegistry.resolve(asset.tokenStandard);
    return standard.balanceOf(
      this.readProvider, this.issuerSigner(),
      asset, address, this.logger,
    );
  }

  async balance(ast: Asset, finId: string): Promise<Balance> {
    const b = await this.getBalance(ast, finId);
    return { current: b, available: b, held: "0" };
  }

  async issue(
    idempotencyKey: string, ast: Asset, destination: Destination, quantity: string,
    exCtx: ExecutionContext | undefined
  ): Promise<ReceiptOperation> {
    const refused = this.refuseContract('ISSUE', exCtx);
    if (refused) return refused;
    try {
      const asset = await this.assetRecord(ast.assetId);
      const standard = tokenStandardRegistry.resolve(asset.tokenStandard);
      const wallet = this.issuerWallet;
      if (!wallet) return failedReceiptOperation(1, 'ASSET_ISSUER_PRIVATE_KEY is not set — issuance is disabled');
      const address = await this.accountMapping.resolveAccount(destination.finId)
        ?? ledgerAccountAddress(destination.account, (await this.readProvider.getNetwork()).chainId);
      if (!address) throw new Error(`Cannot resolve address for finId: ${destination.finId}`);
      const amount = parseUnits(quantity, asset.decimals);

      const result = await runWithIdempotencyKey(idempotencyKey, () => standard.mint(wallet, asset, address, amount, this.logger));
      return resultToReceipt(result, ast, "issue", quantity, destination, destination, exCtx, undefined);
    } catch (e) {
      this.logger.error(`Issue failed: asset=${ast.assetId} to=${destination.finId} quantity=${quantity}`, e);
      return failedReceiptOperation(1, `${e}`);
    }
  }

  async transfer(
    idempotencyKey: string, nonce: string, source: Source, destination: Destination,
    ast: Asset, quantity: string, signature: Signature,
    exCtx: ExecutionContext | undefined
  ): Promise<ReceiptOperation> {
    const refused = this.refuseContract('TRANSFER', exCtx);
    if (refused) return refused;
    try {
      const asset = await this.assetRecord(ast.assetId);
      const standard = tokenStandardRegistry.resolve(asset.tokenStandard);
      const resolved = await this.resolveSourceWallet(source.finId);
      if (!resolved) return failedReceiptOperation(1, 'Source address cannot be resolved to a custody wallet');
      const { wallet } = resolved;
      const amount = parseUnits(quantity, asset.decimals);

      const destinationAddress = await this.accountMapping.resolveAccount(destination.finId)
        ?? ledgerAccountAddress(destination.account, (await this.readProvider.getNetwork()).chainId);
      if (!destinationAddress) throw new Error(`Cannot resolve address for finId: ${destination.finId}`);
      const opCtx = buildOperationContext(ast, signature, exCtx);
      const result = await runWithIdempotencyKey(idempotencyKey, () => standard.transfer(wallet, asset, destinationAddress, amount, this.logger, opCtx));
      return resultToReceipt(result, ast, "transfer", quantity, source, destination, exCtx, undefined);
    } catch (e) {
      this.logger.error(`Transfer failed: asset=${ast.assetId} from=${source.finId} to=${destination.finId} quantity=${quantity}`, e);
      return failedReceiptOperation(1, `${e}`);
    }
  }

  /**
   * A swap leg's token and decimals. In a cross-org swap one leg's asset may
   * live only on the counterparty's adapter, so a leg with no DB row falls
   * back to the token address in its ledger identifier and reads decimals from chain.
   */
  private async swapLegRecord(leg: SwapLeg): Promise<{ contractAddress: string; decimals: number }> {
    const { assetId, ledgerIdentifier } = leg.asset;
    const dbAsset = await this.assetStore.getAsset(assetId);
    if (dbAsset !== undefined) return { contractAddress: dbAsset.contract_address, decimals: dbAsset.decimals };
    const tokenId = ledgerIdentifier?.tokenId;
    if (!tokenId || !isAddress(tokenId)) {
      throw new Error(`Asset ${assetId} is not registered in DB and its ledger identifier carries no token address to read decimals from`);
    }
    await this.requireOwnNetwork(assetId, ledgerIdentifier.network);
    const requested = ledgerIdentifier.standard;
    const standard = tokenStandardRegistry.resolve(requested && tokenStandardRegistry.has(requested) ? requested : ERC20_TOKEN_STANDARD);
    return { contractAddress: tokenId, decimals: await standard.decimals(this.readProvider, tokenId, this.logger) };
  }

  /**
   * A token address read from a ledger identifier is only meaningful on its own
   * network. An identifier that names another network, or one that is not
   * `eip155:<id>`, is refused; an identifier with no network is taken as ours.
   */
  private async requireOwnNetwork(assetId: string, network: string | undefined): Promise<void> {
    if (network === undefined) return;
    const { chainId } = await this.readProvider.getNetwork();
    const match = /^eip155:(\d+)$/.exec(network);
    if (!match) {
      throw new Error(`Asset ${assetId} ledger network '${network}' is not an eip155 network, so its token cannot be used on eip155:${chainId}`);
    }
    if (match[1] !== chainId.toString()) {
      throw new Error(`Asset ${assetId} lives on ledger network '${network}', not on this adapter's chain eip155:${chainId}`);
    }
  }

  private async toSwapIntent(operationId: string, asset: SwapLeg, settlement: SwapLeg,
                             party: string, counterParty: string, deadline: number): Promise<SwapIntent> {
    const assetRecord = await this.swapLegRecord(asset);
    const settlementRecord = await this.swapLegRecord(settlement);
    return {
      operationId,
      give: { token: assetRecord.contractAddress, party, amount: parseUnits(asset.quantity, assetRecord.decimals) },
      take: { token: settlementRecord.contractAddress, party: counterParty, amount: parseUnits(settlement.quantity, settlementRecord.decimals) },
      deadline: deadline || undefined,
    };
  }

  async swap(
    idempotencyKey: string, nonce: string, operationId: string, asset: SwapLeg,
    settlement: SwapLeg, numberOfReceipts: number, deadline: number, exCtx: ExecutionContext | undefined
  ): Promise<SwapOperation> {
    const picked = await this.pickSwapVenue(exCtx);
    if ('error' in picked) return failedSwapOperation(1, picked.error);
    const swapVenue = picked.venue;
    if (numberOfReceipts === 2) {
      return this.swapBothLegs(swapVenue, operationId, asset, settlement, deadline, exCtx);
    }
    if (numberOfReceipts !== 1) {
      return failedSwapOperation(1, `numberOfReceipts must be 1 or 2, got ${numberOfReceipts}`);
    }
    try {
      if (deadline && !checksOwnDeadline(swapVenue) && deadline <= Math.floor(Date.now() / 1000)) {
        return failedSwapOperation(1, `swap deadline ${deadline} has already passed`);
      }
      const { chainId } = await this.readProvider.getNetwork();
      const { approvalWallet, destinationWallet } = validateSwapWallets(asset, settlement, chainId);

      if (!swapVenue) {
        const approval = approvalWallet ?? await this.accountMapping.resolveAccount(asset.source.finId);
        if (!approval) return failedSwapOperation(1, `No wallet address for asset source ${asset.source.finId} — pass source.account or map the finId`);
        const to = destinationWallet ?? await this.accountMapping.resolveAccount(settlement.destination.finId);
        if (!to) return failedSwapOperation(1, `No wallet address for settlement destination ${settlement.destination.finId} — pass destination.account or map the finId`);
        this.logger.info(`Swap ${operationId}: approval from ${approval}, settle to ${to} — no swap venue is configured`);
        return failedSwapOperation(1, 'Swap is not supported: no swap venue is configured');
      }

      if (asset.destination.finId !== settlement.source.finId) {
        return failedSwapOperation(1, `asset destination finId '${asset.destination.finId}' does not match settlement source finId '${settlement.source.finId}'`);
      }
      if (settlement.destination.finId !== asset.source.finId) {
        return failedSwapOperation(1, `settlement destination finId '${settlement.destination.finId}' does not match asset source finId '${asset.source.finId}'`);
      }

      const resolved = await this.resolveSourceWallet(asset.source.finId);
      if (!resolved) return failedSwapOperation(1, `Asset source ${asset.source.finId} cannot be resolved to a custody wallet`);
      if (approvalWallet && approvalWallet.toLowerCase() !== resolved.address.toLowerCase()) {
        return failedSwapOperation(1, `asset source wallet ${approvalWallet} does not match the custody wallet ${resolved.address} holding the allowance`);
      }
      if (destinationWallet && destinationWallet.toLowerCase() !== resolved.address.toLowerCase()) {
        return failedSwapOperation(1, `settlement destination wallet ${destinationWallet} does not match the custody wallet ${resolved.address} the swap settles to`);
      }

      const counterParty = ledgerAccountAddress(settlement.source.account, chainId)
        ?? await this.accountMapping.resolveAccount(settlement.source.finId);
      if (!counterParty) return failedSwapOperation(1, `No wallet address for settlement source ${settlement.source.finId} — pass source.account or map the finId`);

      const intent = await this.toSwapIntent(operationId, asset, settlement, resolved.address, counterParty, deadline);
      const submission = await swapVenue.swap(resolved.wallet, intent, this.logger);
      if (submission.status === 'failure') {
        return failedSwapOperation(1, submission.reason);
      }
      const { transactionId, timestamp } = submission;
      return successfulSwapOperation(
        swapMovementReceipt(`${transactionId}:${asset.asset.assetId}`, transactionId, operationId, asset, exCtx, timestamp),
      );
    } catch (e) {
      this.logger.error(`Swap failed: operationId=${operationId} asset=${asset.asset.assetId} settlement=${settlement.asset.assetId}`, e);
      return failedSwapOperation(1, `${e}`);
    }
  }

  private async swapBothLegs(
    swapVenue: SwapVenue | undefined, operationId: string, asset: SwapLeg,
    settlement: SwapLeg, deadline: number, exCtx: ExecutionContext | undefined
  ): Promise<SwapOperation> {
    try {
      if (!swapVenue) {
        return failedSwapOperation(1, 'Swap is not supported: no swap venue is configured');
      }
      if (deadline && !checksOwnDeadline(swapVenue) && deadline <= Math.floor(Date.now() / 1000)) {
        return failedSwapOperation(1, `swap deadline ${deadline} has already passed`);
      }
      if (asset.destination.finId !== settlement.source.finId) {
        return failedSwapOperation(1, `asset destination finId '${asset.destination.finId}' does not match settlement source finId '${settlement.source.finId}'`);
      }
      if (settlement.destination.finId !== asset.source.finId) {
        return failedSwapOperation(1, `settlement destination finId '${settlement.destination.finId}' does not match asset source finId '${asset.source.finId}'`);
      }
      const { chainId } = await this.readProvider.getNetwork();
      validateSwapWallets(asset, settlement, chainId);

      const resolvedAsset = await this.resolveSourceWallet(asset.source.finId);
      if (!resolvedAsset) return failedSwapOperation(1, `Asset source ${asset.source.finId} cannot be resolved to a custody wallet`);
      const resolvedSettlement = await this.resolveSourceWallet(settlement.source.finId);
      if (!resolvedSettlement) return failedSwapOperation(1, `Settlement source ${settlement.source.finId} cannot be resolved to a custody wallet`);

      const intent = await this.toSwapIntent(operationId, asset, settlement, resolvedAsset.address, resolvedSettlement.address, deadline);

      const [assetSubmission, settlementSubmission] = await settleSwaps([
        () => swapVenue.swap(resolvedAsset.wallet, intent, this.logger),
        () => swapVenue.swap(resolvedSettlement.wallet, mirrored(intent), this.logger),
      ]);
      if (assetSubmission.status === 'failure') {
        return failedSwapOperation(1, assetSubmission.reason);
      }
      if (settlementSubmission.status === 'failure') {
        return failedSwapOperation(1, settlementSubmission.reason);
      }

      const { transactionId, timestamp } = assetSubmission;
      // the settlement leg arrives here: receiptToAPI puts the counterparty's binding on source
      const settlementExCtx = exCtx && { ...exCtx, direction: 'inbound' as const };
      return successfulSwapOperation(
        swapMovementReceipt(`${transactionId}:${asset.asset.assetId}`, transactionId, operationId, asset, exCtx, timestamp),
        swapMovementReceipt(`${transactionId}:${settlement.asset.assetId}`, transactionId, operationId, settlement, settlementExCtx, timestamp),
      );
    } catch (e) {
      this.logger.error(`Swap (both legs) failed: operationId=${operationId} asset=${asset.asset.assetId} settlement=${settlement.asset.assetId}`, e);
      return failedSwapOperation(1, `${e}`);
    }
  }

  async redeem(
    idempotencyKey: string, nonce: string, source: Source, ast: Asset,
    quantity: string, operationId: string | undefined, signature: Signature,
    exCtx: ExecutionContext | undefined
  ): Promise<ReceiptOperation> {
    const refused = this.refuseContract('REDEEM', exCtx);
    if (refused) return refused;
    try {
      const asset = await this.assetRecord(ast.assetId);
      const standard = tokenStandardRegistry.resolve(asset.tokenStandard);
      const amount = parseUnits(quantity, asset.decimals);
      const opCtx = buildOperationContext(ast, signature, exCtx, operationId, ReleaseType.Redeem);

      if (operationId && tokenStandardRegistry.holdModel(asset.tokenStandard) === 'holder-reservation') {
        // The held tokens never reached the escrow wallet — hold() reserved them
        // on the investor's account, so there is nothing to burn from escrow.
        // release(ReleaseType.Redeem) resolves the reservation by operationId and
        // burns from the holder; a redemption delivers to no one, hence the
        // zero destination.
        const result = await runWithIdempotencyKey(idempotencyKey, () => standard.release(this.requireEscrow(), asset, ZeroAddress, amount, this.logger, opCtx));
        return resultToReceipt(result, ast, "redeem", quantity, source, undefined, exCtx, operationId);
      }

      let wallet: CustodyWallet;
      let burnFromAddress: string;
      if (operationId) {
        wallet = this.requireEscrow();
        burnFromAddress = await wallet.signer.getAddress();
      } else {
        const resolved = await this.resolveSourceWallet(source.finId);
        if (!resolved) return failedReceiptOperation(1, 'Source address cannot be resolved to a custody wallet');
        wallet = resolved.wallet;
        burnFromAddress = resolved.address;
      }

      const result = await runWithIdempotencyKey(idempotencyKey, () => standard.burn(wallet, asset, burnFromAddress, amount, this.logger, opCtx));
      return resultToReceipt(result, ast, "redeem", quantity, source, undefined, exCtx, operationId);
    } catch (e) {
      this.logger.error(`Redeem failed: asset=${ast.assetId} source=${source.finId} quantity=${quantity}`, e);
      return failedReceiptOperation(1, `${e}`);
    }
  }

  async hold(
    idempotencyKey: string, nonce: string, source: Source, destination: Destination | undefined,
    ast: Asset, quantity: string, signature: Signature, operationId: string,
    exCtx: ExecutionContext | undefined
  ): Promise<ReceiptOperation> {
    const refused = this.refuseContract('HOLD', exCtx);
    if (refused) return refused;
    try {
      const asset = await this.assetRecord(ast.assetId);
      const standard = tokenStandardRegistry.resolve(asset.tokenStandard);
      const resolved = await this.resolveSourceWallet(source.finId);
      if (!resolved) return failedReceiptOperation(1, 'Source address cannot be resolved to a custody wallet');
      const { wallet } = resolved;
      const amount = parseUnits(quantity, asset.decimals);

      const opCtx = buildOperationContext(ast, signature, exCtx, operationId, deriveReleaseType(signature, destination));
      const result = await runWithIdempotencyKey(idempotencyKey, () => standard.hold(wallet, this.requireEscrow(), asset, amount, this.logger, opCtx));
      return resultToReceipt(result, ast, "hold", quantity, source, destination, exCtx, operationId);
    } catch (e) {
      this.logger.error(`Hold failed: asset=${ast.assetId} source=${source.finId} quantity=${quantity} operationId=${operationId}`, e);
      return failedReceiptOperation(1, `${e}`);
    }
  }

  async release(
    idempotencyKey: string, source: Source, destination: Destination, ast: Asset,
    quantity: string, operationId: string, exCtx: ExecutionContext | undefined
  ): Promise<ReceiptOperation> {
    const refused = this.refuseContract('RELEASE', exCtx);
    if (refused) return refused;
    try {
      const asset = await this.assetRecord(ast.assetId);
      const standard = tokenStandardRegistry.resolve(asset.tokenStandard);
      const destinationAddress = await this.accountMapping.resolveAccount(destination.finId)
        ?? ledgerAccountAddress(destination.account, (await this.readProvider.getNetwork()).chainId);
      if (!destinationAddress) throw new Error(`Cannot resolve address for finId: ${destination.finId}`);
      const escrowWallet = this.requireEscrow();
      const amount = parseUnits(quantity, asset.decimals);

      const opCtx = buildOperationContext(ast, undefined, exCtx, operationId);
      const result = await runWithIdempotencyKey(idempotencyKey, () => standard.release(escrowWallet, asset, destinationAddress, amount, this.logger, opCtx));
      return resultToReceipt(result, ast, "release", quantity, source, destination, exCtx, operationId);
    } catch (e) {
      this.logger.error(`Release failed: asset=${ast.assetId} destination=${destination.finId} quantity=${quantity}`, e);
      return failedReceiptOperation(1, `${e}`);
    }
  }

  async rollback(
    idempotencyKey: string, source: Source, ast: Asset, quantity: string,
    operationId: string, exCtx: ExecutionContext | undefined
  ): Promise<ReceiptOperation> {
    const refused = this.refuseContract('REVERT_HOLD', exCtx);
    if (refused) return refused;
    try {
      const asset = await this.assetRecord(ast.assetId);
      const standard = tokenStandardRegistry.resolve(asset.tokenStandard);
      const sourceAddress = await this.resolveAddress(source.finId);
      const escrowWallet = this.requireEscrow();
      const amount = parseUnits(quantity, asset.decimals);

      const opCtx = buildOperationContext(ast, undefined, exCtx, operationId);
      const result = await runWithIdempotencyKey(idempotencyKey, () => standard.release(escrowWallet, asset, sourceAddress, amount, this.logger, opCtx));
      return resultToReceipt(result, ast, "release", quantity, source, undefined, exCtx, operationId);
    } catch (e) {
      this.logger.error(`Rollback failed: asset=${ast.assetId} source=${source.finId} quantity=${quantity}`, e);
      return failedReceiptOperation(1, `${e}`);
    }
  }
}
