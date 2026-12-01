import { Wallet } from "ethers";
import {
  OwneraCollateralPlugin,
  WalletResolver as CollateralWalletResolver,
} from "@owneraio/finp2p-ethereum-collateral";
import { FinP2PContract } from "@owneraio/finp2p-ethereum-orchestrator";
import { IntegrationContext } from "../../registry";
import { pooledProvider, pooledSigner } from "../../signer-pool";

/**
 * Registers the Ownera triparty collateral PaymentsPlugin when
 * COLLATERAL_REGISTRY_ADDRESS is set.
 *
 * The collateral agent EOA is its **own** signer, keyed by
 * COLLATERAL_AGENT_PRIVATE_KEY — deliberately separate from
 * OPERATOR_PRIVATE_KEY. They sign different things (the operator drives
 * FINP2POperator / hold-release flows; the collateral agent drives the
 * triparty registry) and sharing a key would let either path's
 * out-of-band ops scripts drift the other's in-memory NonceManager.
 *
 * The agent's address is derived from the key — there is no
 * COLLATERAL_AGENT_ADDRESS env var to keep in sync.
 *
 * 0.28.6's WalletResolver is address-only: `(finId) => Promise<string | undefined>`.
 * It calls FINP2POperator.getCredentialAddress(finId) directly: the on-chain
 * credentials registry maps finIds to ETH addresses.
 */
export function registerCollateralPlugin(ctx: IntegrationContext): void {
  const registryAddress = process.env.COLLATERAL_REGISTRY_ADDRESS;
  const agentKey = process.env.COLLATERAL_AGENT_PRIVATE_KEY;
  if (!registryAddress || !agentKey) return;

  const { orgId, logger, pluginManager, finP2PClient, rpcUrl, finP2PContract } = ctx;
  if (!rpcUrl) {
    throw new Error('Collateral plugin requires NETWORK_HOST to be set');
  }

  const provider = pooledProvider(rpcUrl);
  const agentAddress = new Wallet(agentKey).address;
  const agentSigner = pooledSigner(rpcUrl, agentKey);

  const ledgerName = process.env.LEDGER_NAME ?? 'ethereum';
  const collateralWalletResolver = buildCollateralWalletResolver(finP2PContract);

  const plugin = new OwneraCollateralPlugin(
    orgId, provider, agentSigner, finP2PClient, logger, collateralWalletResolver, registryAddress, ledgerName,
  );
  pluginManager.registerPaymentsPlugin(plugin);

  logger.info(`Collateral plugin activated: registry=${registryAddress}, agent=${agentAddress}, ledger=${ledgerName}`);
}

function buildCollateralWalletResolver(finP2PContract: FinP2PContract): CollateralWalletResolver {
  // Resolve finId → ETH address from the FINP2POperator credentials registry.
  // Unmapped finIds revert with "Credential not found" (FINP2POperator.sol:127) —
  // translate that one revert into `undefined` so the plugin's normal
  // "no address" path runs; bubble any other failure up.
  return async (finId: string) => {
    try {
      return await finP2PContract.getCredentialAddress(finId);
    } catch (e) {
      if (e instanceof Error && /Credential not found/.test(e.message)) return undefined;
      throw e;
    }
  };
}
