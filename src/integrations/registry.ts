import winston from "winston";
import { PluginManager } from "@owneraio/finp2p-nodejs-skeleton-adapter";
import { FinP2PClient } from "@owneraio/finp2p-client";
import { FinP2PContract } from "@owneraio/finp2p-ethereum-orchestrator";
import { registerDeposits } from "./deposits";

export interface IntegrationContext {
  orgId: string;
  logger: winston.Logger;
  pluginManager: PluginManager;
  finP2PClient: FinP2PClient;
  rpcUrl: string | undefined;
  finP2PContract: FinP2PContract;
}

export type IntegrationRegistrar = (ctx: IntegrationContext) => void;

const integrations: IntegrationRegistrar[] = [
  registerDeposits,
];

/** Register runtime integrations (plugins) — runs after the FinP2P contract is configured. */
export function registerIntegrations(ctx: IntegrationContext): void {
  for (const register of integrations) register(ctx);
}
