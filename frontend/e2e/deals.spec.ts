import { test, expect, type Page } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { E2E_PASSWORD, getE2eToken, setLanguage } from './helpers/test-auth';

async function signIn(page: Page, landing: string): Promise<void> {
  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill('manager@flo.local');
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(landing, { timeout: 20000 });
  await setLanguage(page, 'en');
}

test('a deal built on the Products screen is picked on the POS with its upgrade price', async ({
  page,
}) => {
  const headers = { Authorization: `Bearer ${getE2eToken()}` };
  const suffix = Math.random().toString(36).slice(2, 8);
  const burger = `Deal Burger ${suffix}`;
  const cola = `Deal Cola ${suffix}`;
  const lemon = `Deal Lemonade ${suffix}`;
  const dealName = `Lunch Deal ${suffix}`;
  const created: string[] = [];

  try {
    for (const name of [burger, cola, lemon]) {
      const response = await page.request.post(`${BASE}/api/products`, {
        headers,
        data: { name, category_id: 'e2e-category', price: 50 },
      });
      expect(response.status(), `${name} is created`).toBe(201);
      created.push((await response.json()).product.id as string);
    }

    await signIn(page, '**/pos/**');
    await page.goto(`${BASE}/products`);
    await page.getByTestId('deal-add').click();
    const editor = page.getByTestId('deal-editor');
    await editor.getByTestId('deal-editor-name').fill(dealName);
    await editor.getByTestId('deal-editor-price').fill('90');
    await editor.getByTestId('deal-editor-slot-name').first().fill('Burger');
    await editor.getByTestId('deal-editor-option-product').first().selectOption({ label: burger });
    await editor.getByTestId('deal-editor-add-slot').click();
    const drinkSlot = editor.getByTestId('deal-editor-slot').nth(1);
    await drinkSlot.getByTestId('deal-editor-slot-name').fill('Drink');
    await drinkSlot.getByTestId('deal-editor-option-product').first().selectOption({ label: cola });
    await drinkSlot.getByTestId('deal-editor-add-option').click();
    await drinkSlot.getByTestId('deal-editor-option-product').nth(1).selectOption({ label: lemon });
    await drinkSlot.getByLabel('Extra charge').nth(1).fill('10');
    await editor.getByTestId('deal-editor-save').click();
    await expect(editor).toBeHidden({ timeout: 15000 });
    await expect(page.getByText(dealName)).toBeVisible();

    const products = await page.request.get(`${BASE}/api/products`, { headers });
    const deal = ((await products.json()).products as { id: string; name: string }[]).find(
      (product) => product.name === dealName,
    );
    expect(deal, 'the deal is listed with the products').toBeTruthy();
    created.push(deal!.id);

    await page.goto(`${BASE}/pos`);
    await page.getByTestId('pos-product-card').filter({ hasText: dealName }).click();
    const picker = page.getByTestId('deal-picker');
    await expect(picker).toBeVisible();
    await expect(picker.getByTestId('deal-picker-add')).toBeDisabled();
    await picker.getByTestId('deal-picker-option').filter({ hasText: lemon }).click();
    await expect(picker.getByTestId('deal-picker-add')).toContainText('100');
    await picker.getByTestId('deal-picker-add').click();

    const cart = page.getByTestId('cart-shell');
    await expect(cart.getByText(dealName)).toBeVisible();
    await expect(cart.getByText(new RegExp(`\\+ ${lemon}`))).toBeVisible();
  } finally {
    for (const id of created.reverse()) {
      await page.request.delete(`${BASE}/api/products/${id}`, { headers });
    }
  }
});
