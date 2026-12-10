// The free cloud backup trial through the whole system (billing/backup-trial.ts,
// server lib/backup-trial.ts). The seed gives Canada alone a 30-day trial arm
// (../server/scripts/e2e-seed.ts); the other cases' countries never see it.

import { expect, test, type Page } from '@playwright/test';
import { addAccount, cards, install, policyOf, syncNow } from './stack';

const SHOTS = process.env.SHOTS;

/**
 * The popup opened again once an add's hour has passed (backup-trial.ts
 * ASK_AFTER_ADD_MS): the moment it waits for is moved back, not the clock.
 */
async function openAnHourOn(page: Page) {
  await page.evaluate(async () => {
    const key = 'billingBackupTrialShown';
    const shown = ((await chrome.storage.local.get(key))[key] ?? {}) as Record<string, unknown>;
    if (typeof shown.askAfter === 'number') await chrome.storage.local.set({ [key]: { ...shown, askAfter: 1 } });
  });
  await reopen(page);
}

async function reopen(page: Page) {
  await page.reload();
  await expect(cards(page).first()).toBeVisible();
}

/** The popup opened `days` from now: its own clock moved on (the server keeps real time). Once per page. */
async function openDaysOn(page: Page, days: number) {
  await page.clock.install({ time: new Date(Date.now() + days * 86_400_000) });
  await reopen(page);
}

test('a Canadian install is offered the trial on the first open an hour after an add, turns it on with one button, and its first copy is up', async () => {
  const ca = await install('CA');
  const { page } = ca;
  try {
    const policy = (await policyOf(page)) as unknown as { backup_trial?: number; paywall: { content?: { trial?: unknown } } };
    expect(policy.backup_trial).toBe(30);
    expect(policy.paywall.content?.trial).toBeTruthy();

    await addAccount(page, 'first@example.com');
    // Not over the code just added: the site that wants it is waiting.
    await page.waitForTimeout(1500);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // Nor on an open before the hour is out.
    await reopen(page);
    await page.waitForTimeout(1500);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // The first open an hour on.
    await openAnHourOn(page);
    const offer = page.getByRole('dialog', { name: 'Keep your codes safe in the cloud' });
    await expect(offer).toBeVisible();
    await expect(offer).toContainText('first@example.com');
    await expect(offer.getByRole('button', { name: 'Turn on', exact: true })).toBeVisible();
    if (SHOTS) {
      await page.waitForTimeout(600); // the screen fades in
      await page.screenshot({ path: `${SHOTS}/trial-offer-420.png` });
    }
    await page.setViewportSize({ width: 320, height: 480 });
    // The button stays in view in the smallest popup.
    await expect(offer.getByRole('button', { name: 'Turn on', exact: true })).toBeInViewport();
    if (SHOTS) {
      await page.waitForTimeout(600); // the screen fades in
      await page.screenshot({ path: `${SHOTS}/trial-offer-320.png` });
    }
    await page.setViewportSize({ width: 420, height: 720 });

    await offer.getByRole('button', { name: 'Turn on', exact: true }).click();
    const done = page.getByRole('dialog', { name: /your codes are in the cloud/ });
    await expect(done).toBeVisible({ timeout: 20_000 });
    await done.getByRole('button', { name: /recovery code/i }).click();
    await expect(done.locator('code')).toHaveText(/^[A-Z0-9]{5}(-[A-Z0-9]{5})+$/);
    if (SHOTS) {
      await page.waitForTimeout(600); // the screen fades in
      await page.screenshot({ path: `${SHOTS}/trial-done.png` });
    }

    const stored = await page.evaluate(async () => {
      const local = await chrome.storage.local.get(null);
      const sync = await chrome.storage.sync.get(null);
      const token = String(local.billingEntitlement ?? '');
      const payload = token ? JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) : null;
      return {
        payload,
        record: local.billingBackupTrial,
        uploaded: (local.cloudBackupState as { at?: number } | undefined)?.at ?? null,
        syncKeys: Object.keys(sync),
      };
    });
    expect(stored.payload).toMatchObject({ kind: 'trial', features: ['cloud_backup'] });
    expect(stored.record?.until).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect(stored.uploaded).not.toBeNull();

    await done.getByRole('button', { name: 'Got it' }).click();
    await page.getByRole('button', { name: 'Yes, I wrote it down' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Still the free limit of the tier (2): the trial lifts no limit.
    await syncNow(page);
    const again = (await policyOf(page)) as unknown as { free_limit: number; backup_trial?: number };
    expect(again.free_limit).toBe(2);
    expect(again.backup_trial ?? 0).toBe(0);

    // A second add: no offer again.
    await addAccount(page, 'second@example.com');
    await openAnHourOn(page);
    await page.waitForTimeout(1500);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await cards(page).count()).toBe(2);
    if (SHOTS) {
      await page.waitForTimeout(600); // the screen fades in
      await page.screenshot({ path: `${SHOTS}/trial-list.png` });
    }
  } finally {
    await ca.close();
  }
});

test('"Not now" closes it, and the next add the same day does not ask again', async () => {
  const ca = await install('CA');
  const { page } = ca;
  try {
    await addAccount(page, 'first@example.com');
    await openAnHourOn(page);
    const offer = page.getByRole('dialog', { name: 'Keep your codes safe in the cloud' });
    await expect(offer).toBeVisible();
    await offer.getByRole('button', { name: 'Not now' }).click();
    await expect(offer).toBeHidden();
    await addAccount(page, 'second@example.com');
    await openAnHourOn(page);
    await page.waitForTimeout(1500);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const entitlement = await page.evaluate(async () => (await chrome.storage.local.get('billingEntitlement')).billingEntitlement ?? null);
    expect(entitlement).toBeNull();
  } finally {
    await ca.close();
  }
});

test('a US install (no trial arm) is never offered it', async () => {
  const us = await install('US');
  const { page } = us;
  try {
    await addAccount(page, 'first@example.com');
    await openAnHourOn(page);
    await page.waitForTimeout(1500);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  } finally {
    await us.close();
  }
});

test('"Turn on" in Settings opens the free trial where there is one, and the price where there is none', async () => {
  const ca = await install('CA');
  const us = await install('US');
  try {
    for (const { page } of [ca, us]) {
      await addAccount(page, 'first@example.com');
      await page.getByRole('button', { name: 'Settings' }).click();
      await page.getByRole('tab', { name: 'Backup' }).click();
    }
    // Canada: the trial's arm. Its row does not say "With Pro", and its button opens the free screen.
    await expect(ca.page.getByText('With Pro, an encrypted copy')).toHaveCount(0);
    await ca.page.getByRole('button', { name: 'Turn on cloud backup' }).click();
    const offer = ca.page.getByRole('dialog', { name: 'Keep your codes safe in the cloud' });
    await expect(offer).toBeVisible();
    if (SHOTS) {
      await ca.page.waitForTimeout(600);
      await ca.page.screenshot({ path: `${SHOTS}/trial-from-settings.png` });
    }
    await offer.getByRole('button', { name: 'Turn on', exact: true }).click();
    await expect(ca.page.getByRole('dialog', { name: /your codes are in the cloud/ })).toBeVisible({ timeout: 20_000 });
    // The US: no trial, so the paywall, as before.
    await expect(us.page.getByText('With Pro, an encrypted copy')).toBeVisible();
    await us.page.getByRole('button', { name: 'Turn on cloud backup' }).click();
    await expect(us.page.getByRole('dialog', { name: 'Keep your codes safe in the cloud' })).toHaveCount(0);
    await expect(us.page.getByRole('dialog')).toBeVisible();
  } finally {
    await ca.close();
    await us.close();
  }
});

/** The popup's clock moved ahead: its own warning about the device clock goes, for the screenshots. */
async function hideClockWarning(page: Page) {
  const dismiss = page.getByRole('button', { name: 'Dismiss' });
  if (await dismiss.isVisible().catch(() => false)) await dismiss.click();
}

/** The trial turned on from its offer after a first add; the done screen left open. */
async function turnOn(page: Page) {
  await addAccount(page, 'first@example.com');
  await openAnHourOn(page);
  const offer = page.getByRole('dialog', { name: 'Keep your codes safe in the cloud' });
  await offer.getByRole('button', { name: 'Turn on', exact: true }).click();
  const done = page.getByRole('dialog', { name: /your codes are in the cloud/ });
  await expect(done).toBeVisible({ timeout: 20_000 });
  return done;
}

test('"Got it" asks whether the recovery code is written down, with the code in view', async () => {
  const ca = await install('CA');
  const { page } = ca;
  try {
    const done = await turnOn(page);
    await done.getByRole('button', { name: 'Got it' }).click();
    const ask = page.getByRole('dialog', { name: 'Did you write down the recovery code?' });
    await expect(ask).toBeVisible();
    await expect(ask.locator('code')).toHaveText(/^[A-Z0-9]{5}(-[A-Z0-9]{5})+$/);
    await expect(ask.getByRole('button', { name: 'Copy the code' })).toBeVisible();
    if (SHOTS) {
      await page.waitForTimeout(600); // the screen fades in
      await page.screenshot({ path: `${SHOTS}/trial-ask.png` });
    }
    await ask.getByRole('button', { name: 'Yes, I wrote it down' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  } finally {
    await ca.close();
  }
});

test('the last days say so over the accounts, and once over the copy is off and asks to be kept', async () => {
  const ca = await install('CA');
  const { page } = ca;
  try {
    const done = await turnOn(page);
    await done.getByRole('button', { name: 'Got it' }).click();
    await page.getByRole('button', { name: 'Yes, I wrote it down' }).click();
    await syncNow(page);

    // Two days before the end (the popup's clock; the server keeps its own).
    await openDaysOn(page, 28);
    await hideClockWarning(page);
    await expect(page.getByText(/Free cloud backup ends on/)).toBeVisible();
    if (SHOTS) {
      await page.waitForTimeout(600); // the screen fades in
      await page.screenshot({ path: `${SHOTS}/trial-ending.png` });
    }

    // A day after it.
    await page.clock.setSystemTime(new Date(Date.now() + 31 * 86_400_000));
    await reopen(page);
    const lapsed = page.getByRole('dialog', { name: 'Your cloud backup is off' });
    await expect(lapsed).toBeVisible({ timeout: 10_000 });
    await expect(lapsed).toContainText('Since January');
    if (SHOTS) {
      await page.waitForTimeout(600); // the screen fades in
      await page.screenshot({ path: `${SHOTS}/trial-lapsed.png` });
    }
    await page.keyboard.press('Escape');
    await expect(lapsed).toBeHidden();
    await hideClockWarning(page);
    // Every account is in the frozen copy: nothing at risk, no line.
    await expect(page.getByText('Not in the cloud copy:')).toHaveCount(0);
    if (SHOTS) {
      await page.waitForTimeout(600); // the screen fades in
      await page.screenshot({ path: `${SHOTS}/trial-lapsed-list.png` });
    }

    // One added since: the line names it.
    await addAccount(page, 'new@example.com');
    const line = page.getByText('Not in the cloud copy:');
    await expect(line).toBeVisible();
    await expect(page.getByText('new@example.com', { exact: false }).first()).toBeVisible();
    await hideClockWarning(page);
    // One ask at a time over the codes: the line, and no password offer next to it.
    await expect(page.getByText('Protect your codes with a password')).toHaveCount(0);
    if (SHOTS) {
      await page.waitForTimeout(600); // the screen fades in
      await page.screenshot({ path: `${SHOTS}/trial-lapsed-line.png` });
    }
    // Closed, it stays closed on the next open.
    await line.locator('xpath=../..').getByRole('button', { name: 'Close' }).click();
    await expect(line).toBeHidden();
    // The password offer gets its turn once the line is closed.
    await expect(page.getByText('Protect your codes with a password')).toBeVisible();
    await page.reload();
    await expect(cards(page).first()).toBeVisible();
    await expect(page.getByText('Not in the cloud copy:')).toHaveCount(0);
  } finally {
    await ca.close();
  }
});
