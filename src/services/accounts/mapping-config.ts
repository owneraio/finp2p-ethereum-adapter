import { AccountMappingValidator } from "@owneraio/finp2p-nodejs-skeleton-adapter";
import { FIELD_LEDGER_ACCOUNT_ID } from "./mapping-validator";

export interface AccountMappingConfig {
  fields: { field: string; description: string; exampleValue: string }[];
  validator?: AccountMappingValidator;
}

export function buildMappingConfig(): AccountMappingConfig {
  return {
    fields: [
      { field: FIELD_LEDGER_ACCOUNT_ID, description: 'Ethereum address', exampleValue: '0x742d35Cc6634C0532925a3b844Bc9e7595f2bD18' },
    ],
  };
}
