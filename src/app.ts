import express from "express";
import { logger as expressLogger } from "express-winston";
import winston from "winston";
import {
  register,
  PluginManager,
  PlanApprovalServiceImpl,
  PaymentsServiceImpl,
  NetworkAccountService,
  workflows,
  storage as storageModule,
} from "@owneraio/finp2p-nodejs-skeleton-adapter";
import { FinP2PClient } from "@owneraio/finp2p-client";
import {
  CredentialsMappingService,
  OnChainTokenService,
  OnChainNetworkAccountService,
  probeWalletResolutionMode,
} from "./services/onchain";
import { WalletResolutionMode } from "@owneraio/finp2p-ethereum-orchestrator";
import {
  buildMappingConfig,
  EvmNetworkAccountValidator,
} from "./services/accounts";
import { CommonServiceImpl as DirectCommonServiceImpl } from "./services/operations";
import { registerIntegrations } from "./integrations/registry";
import { AppConfig, FinP2PContractAppConfig, getNetworkRpcUrl } from "./config";
import { venuesFromConfig } from "./swap-venues";

export interface WorkflowsConfig {
  migration: workflows.MigrationConfig;
  finP2PClient?: FinP2PClient;
}

function wrapWithWorkflowProxy<T extends object>(
  service: T, workflowStorage: workflows.WorkflowStorage,
  finP2PClient: FinP2PClient | undefined, ...methods: (keyof T)[]
): T {
  return workflows.createServiceProxy(() => Promise.resolve(), workflowStorage, finP2PClient, service, ...methods);
}

function registerFinP2PContractServices(
  app: express.Application, contractConfig: FinP2PContractAppConfig,
  paymentsService: PaymentsServiceImpl, pluginManager: PluginManager,
  workflowStorage: workflows.WorkflowStorage, finP2PClient: FinP2PClient | undefined,
  networkAccountService: NetworkAccountService,
  walletResolutionMode: WalletResolutionMode,
) {
  if (contractConfig.accountModel === 'omnibus') {
    throw new Error('Omnibus account model is not supported with finp2p-contract provider');
  }
  const proxiedNetworkAccountService = wrapWithWorkflowProxy(networkAccountService, workflowStorage, finP2PClient, 'createAccount', 'removeAccount');
  let planApprovalService = new PlanApprovalServiceImpl(contractConfig.orgId, pluginManager, contractConfig.finP2PClient);
  const tokenService = new OnChainTokenService(contractConfig.finP2PContract, contractConfig.finP2PClient, contractConfig.execDetailsStore, contractConfig.proofProvider, pluginManager, contractConfig.defaultAssetStandard, venuesFromConfig(contractConfig), contractConfig.reportCapabilities ?? false);
  const mappingService = new CredentialsMappingService(contractConfig.finP2PContract, walletResolutionMode);
  const mappingConfig = buildMappingConfig();

  const commonService = new DirectCommonServiceImpl(workflowStorage);

  const proxiedTokenService = wrapWithWorkflowProxy(tokenService, workflowStorage, finP2PClient, 'createAsset', 'issue', 'transfer', 'redeem', 'swap');
  const proxiedEscrowService = wrapWithWorkflowProxy(tokenService, workflowStorage, finP2PClient, 'hold', 'release', 'rollback');
  const proxiedPlanService = wrapWithWorkflowProxy(planApprovalService, workflowStorage, finP2PClient, 'approvePlan', 'proposeCancelPlan', 'proposeResetPlan', 'proposeInstructionApproval');
  register(app, proxiedTokenService, proxiedEscrowService, commonService, tokenService, paymentsService, proxiedPlanService, proxiedNetworkAccountService, { mappingConfig, mappingService });
}

async function createApp(
  workflowsConfig: WorkflowsConfig | undefined,
  logger: winston.Logger,
  appConfig: AppConfig,
  dbConnectionString: string,
): Promise<express.Application> {
  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.use(expressLogger({
    winstonInstance: logger,
    meta: true,
    expressFormat: true,
    statusLevels: true,
    ignoreRoute: (req) => req.url.toLowerCase() === "/health/readiness" || req.url.toLowerCase() === "/health/liveness"
  }));

  // Run database migrations if configured
  if (workflowsConfig?.migration) {
    await workflows.migrateIfNeeded(workflowsConfig.migration);
  }

  const pluginManager = new PluginManager();
  const finP2PClient = workflowsConfig?.finP2PClient;

  // Postgres schema for skeleton tables — must match what migration created.
  // Read from migration config (preferred), then LEDGER_SCHEMA env var, then
  // the same ADAPTER_ID-derived default index.ts uses (schemaName is mandatory
  // in skeleton 0.28.28+; the library no longer supplies a default).
  const ledgerSchema = workflowsConfig?.migration?.schemaName || process.env.LEDGER_SCHEMA
    || storageModule.toPostgresIdentifier(process.env.ADAPTER_ID || 'ethereum_adapter');

  // Shared data stores — decoupled from workflow storage
  const { Pool } = require('pg');
  const dbPool = new Pool({ connectionString: dbConnectionString });
  dbPool.on('error', () => {}); // Suppress pool errors during shutdown
  const workflowStorage = new workflows.WorkflowStorage(dbPool, ledgerSchema);

  // Investor network-account onboarding (sync trust model, no ownership
  // challenge): registers generated wallets in the operator contract's
  // credentials registry.
  const networkAccountStore = new storageModule.PgNetworkAccountStore(dbPool, ledgerSchema);
  // The contract's wallet resolution mode is read once at boot: under
  // FinIdDerivation (demo mode) the credentials mapping is disabled and
  // onboarding/mapping writes are no-ops.
  const walletResolutionMode = await probeWalletResolutionMode(appConfig.finP2PContract, logger);
  const networkAccountService: NetworkAccountService =
    new OnChainNetworkAccountService(networkAccountStore, appConfig.finP2PContract, walletResolutionMode, new EvmNetworkAccountValidator());

  registerIntegrations({
    orgId: appConfig.orgId,
    logger,
    pluginManager,
    finP2PClient: finP2PClient!,
    rpcUrl: process.env.NETWORK_HOST ? getNetworkRpcUrl() : undefined,
    finP2PContract: appConfig.finP2PContract,
  });

  const paymentsService = new PaymentsServiceImpl(pluginManager);

  registerFinP2PContractServices(app, appConfig, paymentsService, pluginManager, workflowStorage, finP2PClient, networkAccountService, walletResolutionMode);

  return app;
}

export default createApp;
