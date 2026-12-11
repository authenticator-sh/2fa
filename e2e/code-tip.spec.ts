// "The site says the code is wrong?" over a new install's list
// (components/CodeRejectedTip.tsx): shown after the first account in the first
// two days, closed for good with the ×, and never shown to an install that is
// not new.

import { addAccountByHand, expect, openPage, otherSecret, test } from './fixtures';
import { readFileSync } from 'node:fs';

// Read from the source rather than imported: the component pulls in '@/…'
// modules the test runner does not resolve.
const CODE_TIP_ENABLED = /CODE_TIP_ENABLED = true/.test(
  readFileSync(new URL('../src/components/CodeRejectedTip.tsx', import.meta.url), 'utf8')
);

// Off for now (CODE_TIP_ENABLED); these run again once it is on.
test.skip(!CODE_TIP_ENABLED, 'the tip is switched off');

test.afterEach(({ pageErrors }) => {
  expect(pageErrors, 'uncaught exceptions on extension pages').toEqual([]);
});

const TITLE = 'Site says the code is wrong?';

test('a new install sees the tip once it has an account, and closing it is for good', async ({ context, extensionId }) => {
  const popup = await openPage(context, extensionId, 'popup.html');
  await expect(popup.getByText(TITLE)).toBeHidden();

  await addAccountByHand(popup, 'GitHub');
  await popup.reload();
  await expect(popup.getByText(TITLE)).toBeVisible();
  if (process.env.SHOT) await popup.screenshot({ path: process.env.SHOT });

  await popup.getByText(TITLE).locator('xpath=../..').getByRole('button', { name: 'Close' }).click();
  await expect(popup.getByText(TITLE)).toBeHidden();
  await popup.reload();
  await expect(popup.getByRole('button', { name: 'Other reasons' })).toBeHidden();
  await expect(popup.getByText(TITLE)).toBeHidden();
});

test('not past three accounts', async ({ context, extensionId }) => {
  const popup = await openPage(context, extensionId, 'popup.html');
  for (let i = 0; i < 4; i++) await addAccountByHand(popup, `Site ${i}`, otherSecret(i + 1));
  await popup.reload();
  await expect(popup.getByTestId('account-card')).toHaveCount(4);
  await expect(popup.getByText(TITLE)).toBeHidden();
});

test('not for an install older than two days', async ({ context, extensionId }) => {
  const popup = await openPage(context, extensionId, 'popup.html');
  await addAccountByHand(popup, 'GitHub');
  await popup.evaluate(async () => {
    const key = 'billingInstall';
    const found = (await chrome.storage.local.get(key))[key] as { installedAt: number | null };
    await chrome.storage.local.set({ [key]: { ...found, installedAt: Date.now() - 3 * 24 * 3_600_000 } });
  });
  await popup.reload();
  await expect(popup.getByTestId('account-card')).toHaveCount(1);
  await expect(popup.getByText(TITLE)).toBeHidden();
});
