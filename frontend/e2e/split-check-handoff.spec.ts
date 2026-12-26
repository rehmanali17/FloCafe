import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  E2E_PASSWORD,
  getE2eToken,
  readOrdersLayout,
  setOrdersLayout,
  setLanguage,
  type E2EOrdersLayout,
} from './helpers/test-auth';
import { E2E_BASE_URL as BASE } from './helpers/urls';

/**
 * Item-based split checks from the payment screen: while a split hands off to
 * the departing check, no payment may reach any check.
 *
 * The suite shares one database and one server with every other spec, so the
 * fixtures it creates are unique per run and the tenant settings it pins are
 * restored.
 */

const managerHeaders = {
  Authorization: `Bearer ${getE2eToken('e2e-manager', 'manager@flo.local', 'manager')}`,
};

type Bill = {
  id: number;
  bill_number: string;
  split_group_id: string | null;
  split_label: string | null;
  payment_status: string;
  payment_details: string | { method: string; amount: number }[] | null;
  paid_amount: number | string;
  balance: number | string;
  total: number | string;
};

type Fixture = {
  productId: string;
  productName: string;
};

let splitSettingBefore = 'false';
let ordersLayoutBefore: E2EOrdersLayout = 'split';
const ordersLayoutToken = getE2eToken();

function minorAmount(value: number | string): number {
  return Number(value);
}

async function readSplitSetting(request: APIRequestContext): Promise<string> {
  const response = await request.get(`${BASE}/api/settings/split_checks_enabled`, {
    headers: managerHeaders,
  });
  expect(response.ok()).toBeTruthy();
  return (await response.json()).setting?.value ?? 'false';
}

async function writeSplitSetting(request: APIRequestContext, value: string): Promise<void> {
  const response = await request.put(`${BASE}/api/settings/split_checks_enabled`, {
    headers: managerHeaders,
    data: { value },
    timeout: 5_000,
  });
  expect(response.ok()).toBeTruthy();
}

async function activeCategoryId(request: APIRequestContext): Promise<string> {
  const response = await request.get(`${BASE}/api/categories`, { headers: managerHeaders });
  expect(response.ok()).toBeTruthy();
  const categories = (await response.json()).categories as { id: string; is_active: boolean }[];
  const category = categories.find((candidate) => candidate.is_active);
  expect(category, 'an active category exists for the fixture products').toBeTruthy();
  return category!.id;
}

async function createProduct(
  request: APIRequestContext,
  categoryId: string,
  name: string,
  price: number,
): Promise<string> {
  const response = await request.post(`${BASE}/api/products`, {
    headers: managerHeaders,
    data: { name, category_id: categoryId, price, tax_category_id: null, tax_behavior: 'exempt' },
  });
  expect(response.status(), `the fixture product ${name} is created`).toBe(201);
  return (await response.json()).product.id as string;
}

/** A dine-in check whose total is exactly the product price times its quantity (the fixture carries no tax). */
async function createCheck(
  request: APIRequestContext,
  productId: string,
  note: string,
  guestCount = 3,
  options: { tableId?: string; quantity?: number } = {},
): Promise<{ id: number; order_number: string }> {
  const response = await request.post(`${BASE}/api/orders`, {
    headers: managerHeaders,
    data: {
      type: 'dine_in',
      guest_count: guestCount,
      special_instructions: note,
      items: [{ product_id: productId, quantity: options.quantity ?? 1 }],
      ...(options.tableId ? { table_id: options.tableId } : {}),
    },
  });
  expect(response.status(), 'the fixture order is created').toBe(201);
  return (await response.json()).order;
}

async function readBills(request: APIRequestContext, orderId: number): Promise<Bill[]> {
  const response = await request.get(`${BASE}/api/bills?order_id=${orderId}`, {
    headers: managerHeaders,
  });
  expect(response.ok()).toBeTruthy();
  return (await response.json()).bills as Bill[];
}

async function login(page: Page): Promise<void> {
  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill('manager@flo.local');
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL('**/pos/**', { timeout: 20000 });
  await setLanguage(page, 'en');
}

/** Opens the check from the Orders master/detail list and starts its checkout. */
async function openOrderCheckout(page: Page, orderNumber: string): Promise<void> {
  await page.goto(`${BASE}/orders`);
  const masterRow = page
    .getByRole('button')
    .filter({ hasText: `#${orderNumber}` })
    .first();
  await expect(masterRow).toBeVisible();
  await masterRow.click();
  await page
    .getByRole('button', { name: /Checkout|Take Payment/ })
    .first()
    .click();
  await expect(page.getByRole('heading', { name: 'Payment' })).toBeVisible();
}

test.describe('split check handoff', () => {
  let fixture: Fixture;

  test.beforeAll(async ({ request }) => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const categoryId = await activeCategoryId(request);
    fixture = {
      productId: await createProduct(request, categoryId, `Split platter ${suffix}`, 100),
      productName: `Split platter ${suffix}`,
    };
  });

  test.afterAll(async ({ request }) => {
    // The suite shares a database; the fixture products are soft-deleted so no
    // later spec sees them in the catalog.
    await request.delete(`${BASE}/api/products/${fixture.productId}`, { headers: managerHeaders });
  });

  test.beforeEach(async ({ page, request }) => {
    splitSettingBefore = await readSplitSetting(request);
    ordersLayoutBefore = await readOrdersLayout(page, BASE, ordersLayoutToken);
    await writeSplitSetting(request, 'false');
    await setOrdersLayout(page, 'split', BASE, ordersLayoutToken);
  });

  test.afterEach(async ({ page, request }) => {
    const failures: unknown[] = [];
    try {
      await writeSplitSetting(request, splitSettingBefore);
    } catch (error) {
      failures.push(error);
    }
    try {
      await setOrdersLayout(page, ordersLayoutBefore, BASE, ordersLayoutToken);
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw failures[0];
  });

  test('splitting off a guest never routes a payment to the old remainder', async ({
    page,
    request,
  }) => {
    await writeSplitSetting(request, 'true');
    const order = await createCheck(request, fixture.productId, 'Split check remainder race', 3, {
      quantity: 3,
    });
    const paymentRequests: string[] = [];
    page.on('request', (browserRequest) => {
      if (
        browserRequest.method() === 'POST' &&
        /\/payments$/.test(new URL(browserRequest.url()).pathname)
      ) {
        paymentRequests.push(new URL(browserRequest.url()).pathname);
      }
    });

    await login(page);
    await openOrderCheckout(page, order.order_number);
    const [remainder] = await readBills(request, order.id);

    // The departing check's fetch and the list refresh are held open so the
    // window between the split and the next payment screen stays visible.
    await page.route('**/api/bills/*', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await route.continue().catch(() => undefined);
    });
    await page.route('**/api/orders?*', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await route.continue().catch(() => undefined);
    });

    await page.getByRole('button', { name: 'Split check' }).click();
    await page.getByRole('button', { name: 'Selected items' }).click();
    await page
      .getByRole('row')
      .filter({ hasText: fixture.productName })
      .getByRole('spinbutton')
      .fill('1');
    await page.getByRole('button', { name: 'Create checks' }).click();
    await expect(page.getByRole('heading', { name: 'Split check' })).toHaveCount(0);

    // The check that was just split must not be payable while the departing one loads.
    await expect(page.getByRole('heading', { name: 'Payment' })).toHaveCount(1);
    const payButton = page.getByRole('button', { name: /^Pay (?!later)/ }).first();
    if (await payButton.count()) {
      await payButton.dblclick({ force: true, timeout: 1500 }).catch(() => undefined);
    }
    expect(paymentRequests, 'no payment targets any check during the handoff').toEqual([]);

    await page.unroute('**/api/bills/*');
    await page.unroute('**/api/orders?*');
    await expect(page.getByRole('button', { name: 'Cash', exact: true })).toBeVisible();

    const afterSplit = await readBills(request, order.id);
    expect(afterSplit).toHaveLength(2);
    const untouchedRemainder = afterSplit.find((candidate) => candidate.id === remainder.id)!;
    expect(untouchedRemainder.payment_status).toBe('unpaid');
    expect(minorAmount(untouchedRemainder.paid_amount)).toBe(0);
    expect(paymentRequests).toEqual([]);
  });
});
