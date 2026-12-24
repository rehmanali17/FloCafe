/**
 * Features switched off in this build: the loyalty program (points, cashback, wallet redemption)
 * and delivery partner integrations. Nothing in the app turns these settings on; stored loyalty
 * balances and partner records stay in the database untouched.
 */
import { getSettingValue } from '../db';

export const LOYALTY_AVAILABLE_SETTING = 'loyalty_program_available';
export const DELIVERY_PARTNERS_SETTING = 'delivery_partners_available';

export function loyaltyProgramAvailable(): boolean {
  return getSettingValue(LOYALTY_AVAILABLE_SETTING) === 'true';
}

/** Whether loyalty is on: the store's own setting, and only while the program is available. */
export function loyaltyOn(loyaltyEnabledSetting: string | null | undefined): boolean {
  return loyaltyProgramAvailable() && ['true', '1'].includes(loyaltyEnabledSetting || '');
}

export function deliveryPartnersAvailable(): boolean {
  return getSettingValue(DELIVERY_PARTNERS_SETTING) === 'true';
}
