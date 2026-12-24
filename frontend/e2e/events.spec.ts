import { test, expect, type Page } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { E2E_PASSWORD } from './helpers/test-auth';

/**
 * Catering events: an owner books a wedding with a per-head package, an item and a charge, then
 * takes the advance, which the POS records as its own sale.
 */
test.describe.configure({ mode: 'serial' });

const STAMP = Date.now();
const TITLE = `E2E Walima ${STAMP}`;

async function signIn(page: Page): Promise<Record<string, string>> {
  const login = await page.request.post(`${BASE}/api/auth/login`, {
    data: { email: 'owner@flo.local', password: E2E_PASSWORD },
  });
  expect(login.ok()).toBeTruthy();
  const { access_token } = await login.json();
  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill('owner@flo.local');
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith('/auth/login'), { timeout: 20000 });
  return { Authorization: `Bearer ${access_token}` };
}

test('an event is quoted, booked and takes its advance as a POS sale', async ({ page }) => {
  const headers = await signIn(page);
  await page.goto(`${BASE}/events`);
  await expect(page.getByTestId('events-page')).toBeVisible({ timeout: 20000 });

  await page.getByTestId('events-new').click();
  const editor = page.getByTestId('event-editor');
  await editor.getByTestId('event-title').fill(TITLE);
  await editor.getByTestId('event-guests').fill('200');
  await editor.getByTestId('event-date').fill('2030-03-14');
  await editor.getByTestId('event-contact-name').fill('Ahmed Raza');

  // The per-head package takes the guest count as its quantity.
  await editor.getByTestId('event-add-package').click();
  const lines = editor.getByTestId('event-line');
  await lines.nth(0).getByTestId('event-line-name').fill('Walima menu A');
  await expect(lines.nth(0).getByTestId('event-line-quantity')).toHaveValue('200');
  await lines.nth(0).getByTestId('event-line-price').fill('15');
  await editor.getByTestId('event-add-item').click();
  await lines.nth(1).getByTestId('event-line-name').fill('Kheer');
  await lines.nth(1).getByTestId('event-line-quantity').fill('2');
  await lines.nth(1).getByTestId('event-line-price').fill('50');
  await editor.getByTestId('event-add-charge').click();
  await lines.nth(2).getByTestId('event-line-name').fill('Serving staff');
  await lines.nth(2).getByTestId('event-line-price').fill('100');
  // 200 × 15 + 2 × 50 + 100 = 3,200 (the fixture store uses two-decimal THB).
  await expect(editor.getByTestId('event-editor-total')).toContainText('3,200.00');
  await editor.getByTestId('event-save').click();

  const detail = page.getByTestId('event-detail');
  await expect(detail).toBeVisible({ timeout: 15000 });
  await expect(detail.getByTestId('event-status')).toHaveText('Inquiry');
  await expect(detail.getByTestId('event-balance')).toContainText('3,200.00');

  await detail.getByTestId('event-take-payment').click();
  await detail.getByTestId('event-payment-amount').fill('1000');
  await detail.getByTestId('event-payment-method').selectOption('card');
  await detail.getByTestId('event-payment-reference').fill('E2E-REF');
  await detail.getByTestId('event-payment-submit').click();
  await expect(detail.getByTestId('event-payment-row')).toHaveCount(1, { timeout: 15000 });
  await expect(detail.getByTestId('event-status')).toHaveText('Confirmed');
  await expect(detail.getByTestId('event-balance')).toContainText('2,200.00');

  const list = await page.request.get(`${BASE}/api/events`, { headers });
  const summary = (await list.json()).events.find((e: { title: string }) => e.title === TITLE);
  const { event } = await (
    await page.request.get(`${BASE}/api/events/${summary.id}`, { headers })
  ).json();
  expect(event.received_minor).toBe(100000);
  const order = await (
    await page.request.get(`${BASE}/api/orders/${event.payments[0].order_id}`, { headers })
  ).json();
  expect(order.order.status).toBe('completed');
  expect(order.order.items).toHaveLength(1);
  expect(order.order.items[0].product_id).toBe('prod_event_payment');

  // The booking shows on the upcoming list with what is still due.
  await page.getByRole('button', { name: 'Close' }).first().click();
  const row = page.getByTestId('event-row').filter({ hasText: TITLE });
  await expect(row).toContainText('Confirmed');
  await expect(row).toContainText('2,200.00');

  // Completing with money still due asks first, then locks the quote and flags the balance.
  await row.click();
  await expect(detail.getByTestId('event-edit')).toBeVisible();
  await detail.getByTestId('event-complete').click();
  const warning = page.getByRole('dialog').filter({ hasText: 'is still due for this event' });
  await expect(warning).toContainText('2,200.00');
  await warning.getByRole('button', { name: 'Mark completed' }).click();
  await expect(detail.getByTestId('event-status')).toHaveText('Completed');
  await expect(detail.getByTestId('event-partially-paid')).toHaveText('Partially paid');
  await expect(detail.getByTestId('event-edit')).toHaveCount(0);
  await expect(detail.getByTestId('event-take-payment')).toBeVisible();
  const locked = await page.request.patch(`${BASE}/api/events/${summary.id}`, {
    headers,
    data: { guest_count: 10 },
  });
  expect(locked.status()).toBe(409);
});
