import { test, expect } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { E2E_PASSWORD, getE2eToken, setLanguage } from './helpers/test-auth';

test('a manager adds an employee, adds the month salary and records an advance', async ({
  page,
}) => {
  const headers = { Authorization: `Bearer ${getE2eToken()}` };
  const name = `Payroll Cook ${Math.random().toString(36).slice(2, 8)}`;

  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill('manager@flo.local');
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL('**/pos/**', { timeout: 20000 });
  await setLanguage(page, 'en');

  await page.goto(`${BASE}/payroll`);
  await expect(page.getByTestId('payroll-page')).toBeVisible({ timeout: 20000 });
  await page.getByTestId('payroll-add-employee').click();
  const form = page.getByTestId('payroll-employee-form');
  await form.getByTestId('payroll-employee-name').fill(name);
  await form.getByTestId('payroll-employee-rate').fill('300');
  await form.getByTestId('payroll-employee-save').click();
  await expect(form).toBeHidden();

  await page.getByTestId('payroll-run').click();
  const row = page.getByTestId('payroll-row').filter({ hasText: name });
  await expect(row).toContainText('300');

  await row.click();
  const ledger = page.getByTestId('payroll-ledger');
  await ledger.getByTestId('payroll-entry-kind').selectOption('advance');
  await ledger.getByTestId('payroll-entry-amount').fill('100');
  await ledger.getByTestId('payroll-entry-method').selectOption('card');
  await ledger.getByTestId('payroll-entry-save').click();
  await expect(ledger.getByTestId('payroll-entry-row')).toHaveCount(2);
  await expect(ledger.getByTestId('payroll-ledger-totals')).toContainText('200');

  const expenses = await page.request.get(`${BASE}/api/expenses?status=all&limit=100`, { headers });
  const advance = (
    (await expenses.json()).expenses as { payee: string; category_name: string }[]
  ).find((expense) => expense.payee === name);
  expect(advance?.category_name, 'the advance is filed as a Payroll expense').toBe('Payroll');
});
