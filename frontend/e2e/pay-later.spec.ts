import { test, expect, type Page } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { E2E_PASSWORD } from './helpers/test-auth';

/**
 * Pay later: a customer's bill is settled on Pay later at checkout, the order is labelled, and the
 * Customers page tracks what they owe until they pay it back.
 */
test.describe.configure({ mode: 'serial' });

const STAMP = Date.now();
const NAME = `E2E Udhaar ${STAMP}`;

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

test('a bill goes on Pay later and the customer pays it back', async ({ page }) => {
  test.setTimeout(90_000);
  const headers = await signIn(page);
  const created = await page.request.post(`${BASE}/api/customers`, {
    headers,
    data: { name: NAME, phone: `+9230${String(STAMP).slice(-8)}` },
  });
  expect(created.ok()).toBeTruthy();
  const { customer } = await created.json();
  const products = await (await page.request.get(`${BASE}/api/products`, { headers })).json();
  const product = (products.products || products)[0];
  const orderRes = await page.request.post(`${BASE}/api/orders`, {
    headers: { ...headers, 'Idempotency-Key': `pay-later-${STAMP}` },
    data: {
      type: 'takeaway',
      customer_id: customer.id,
      items: [{ product_id: product.id, quantity: 2 }],
    },
  });
  expect(orderRes.ok()).toBeTruthy();
  const { order } = await orderRes.json();

  await page.goto(`${BASE}/orders`);
  await page.getByRole('button').filter({ hasText: order.order_number }).first().click();
  await page
    .getByRole('button', { name: /Checkout|Take Payment/ })
    .first()
    .click();
  const station = page
    .getByTestId('checkout-payment-station')
    .locator('..')
    .locator('..')
    .locator('..');
  await expect(station).toBeVisible({ timeout: 10000 });
  await station.getByRole('button', { name: 'Pay later', exact: true }).click();
  await expect(station.getByLabel('Pay later amount')).not.toHaveValue('');
  const paid = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /\/api\/bills\/[^/]+\/payments?$/.test(response.url()),
  );
  await station.locator('[data-checkout-zone="footer"]').locator('button').last().click();
  expect((await paid).status()).toBe(200);

  const { order: settled } = await (
    await page.request.get(`${BASE}/api/orders/${order.id}`, { headers })
  ).json();
  expect(settled.status).toBe('completed');
  const owedMinor = Math.round(Number(settled.total) * 100);

  await page.goto(`${BASE}/customers`);
  await page.getByPlaceholder('Search by name, phone, or email…').fill(NAME);
  const row = page.getByRole('row').filter({ hasText: NAME });
  await expect(row.getByTestId('customer-pay-later-owed')).not.toHaveText('—', { timeout: 10000 });
  await row.getByRole('button', { name: 'Pay later history' }).click();
  const dialog = page.getByTestId('pay-later-dialog');
  await expect(dialog.getByTestId('pay-later-bills')).toContainText('Unpaid');

  await dialog.getByTestId('pay-later-amount').fill(String(owedMinor / 200));
  await dialog.locator('select').selectOption('card');
  await dialog.getByTestId('pay-later-submit').click();
  await expect(dialog.getByTestId('pay-later-repayments').locator('li')).toHaveCount(1, {
    timeout: 10000,
  });
  await expect(dialog.getByTestId('pay-later-bills')).toContainText('Partly repaid');

  const { account } = await (
    await page.request.get(`${BASE}/api/pay-later/customers/${customer.id}`, { headers })
  ).json();
  expect(account.outstanding_minor).toBe(owedMinor - Math.round(owedMinor / 2));
});
