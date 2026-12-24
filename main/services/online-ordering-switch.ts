/**
 * Online and channel orders are switched off in this build: no customer web or QR ordering, no
 * partner or integration inbox orders, and no POS "online" order type. Nothing in the app turns
 * the setting on; existing channel and online orders stay readable.
 */
import { getSettingValue } from '../db';

export const CHANNEL_ORDERS_SETTING = 'channel_orders_enabled';

export function channelOrdersEnabled(): boolean {
  return getSettingValue(CHANNEL_ORDERS_SETTING) === 'true';
}
