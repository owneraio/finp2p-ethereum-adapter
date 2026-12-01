import { IntegrationContext } from "../registry";
import { registerCollateralPlugin } from "./collateral";

/**
 * Registers every deposit / PaymentsPlugin integration in one place. Each
 * registrar self-gates on its env (COLLATERAL_*).
 */
export function registerDeposits(ctx: IntegrationContext): void {
  registerCollateralPlugin(ctx);
}
