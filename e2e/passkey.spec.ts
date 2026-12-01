// The passkey page when the authenticator cannot do PRF.
//
// Windows Hello before the February 2026 update asks for the PIN, succeeds,
// and returns nothing to unlock with. The page used to say "This device or
// browser cannot unlock with a passkey" — to someone looking at a working
// Windows Hello (support, 2026-11-24). Here the WebAuthn calls are stood in for
// by ones that behave like that Windows Hello, and the platform reads as
// Windows, so what is checked is what such a user actually sees and what the
// page queues for the next sync.

import type { BrowserContext, Page } from '@playwright/test';
import { expect, openPage, test } from './fixtures';

const NO_PRF_WINDOWS = "Windows Hello on this computer can't unlock your codes yet.";
const LEFT_BEHIND = 'Windows may have saved a passkey that does nothing.';
const GENERIC = 'This device or browser cannot unlock with a passkey.';

/** An authenticator that creates passkeys and signs with them, without PRF; and a Windows platform. */
async function windowsHelloWithoutPrf(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    if (location.protocol !== 'chrome-extension:') return;
    const credential = () => ({
      rawId: new Uint8Array([1, 2, 3, 4]).buffer,
      getClientExtensionResults: () => ({}),
    });
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { create: async () => credential(), get: async () => credential() },
    });
    const runtime = (globalThis as any).chrome?.runtime;
    if (runtime) {
      runtime.getPlatformInfo = () => Promise.resolve({ os: 'win', arch: 'x86-64', nacl_arch: 'x86-64' });
    }
  });
}

/** Password protection on, as far as the page can tell, and optionally a passkey linked. */
async function seedVault(page: Page, opts: { linked: boolean; stageRegister: boolean }): Promise<void> {
  await page.evaluate(async ({ linked, stageRegister }) => {
    const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
    const meta: Record<string, unknown> = { version: 1, vaultId: 'e2e-vault' };
    if (linked) {
      meta.passkey = {
        credentialId: b64(new Uint8Array([1, 2, 3, 4])),
        prfSalt: b64(new Uint8Array(32).fill(9)),
        wrapped: 'x',
        label: 'This browser',
        addedAt: Date.now(),
      };
    }
    await chrome.storage.local.set({ vault_meta: meta });
    if (stageRegister) {
      await chrome.storage.session.set({
        vault_handoff: { mk: b64(new Uint8Array(32).fill(5)), stagedAt: Date.now(), purpose: 'register' },
      });
    }
  }, opts);
}

async function queuedPasskeyEvents(page: Page): Promise<Array<{ n: string; p?: Record<string, unknown> }>> {
  return page.evaluate(async () => {
    const queue = ((await chrome.storage.local.get('billingEvents')).billingEvents ?? []) as Array<{
      n: string;
      p?: Record<string, unknown>;
    }>;
    return queue.filter((e) => e.n.startsWith('passkey_'));
  });
}

test('adding a passkey with Windows Hello that has no PRF says what to do, and where the dead passkey is', async ({
  context,
  extensionId,
  pageErrors,
}, testInfo) => {
  await windowsHelloWithoutPrf(context);
  const page = await openPage(context, extensionId, 'passkey.html?mode=register');
  await seedVault(page, { linked: false, stageRegister: true });

  await page.getByRole('button', { name: 'Add a passkey' }).click();

  await expect(page.getByText(NO_PRF_WINDOWS)).toBeVisible();
  await expect(page.getByText(LEFT_BEHIND)).toBeVisible();
  await expect(page.getByText(GENERIC)).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('register-no-prf-windows.png') });

  await expect.poll(() => queuedPasskeyEvents(page)).toEqual([
    expect.objectContaining({ n: 'passkey_fail', p: { mode: 'register', reason: 'no_prf', left_behind: true } }),
  ]);
  expect(pageErrors).toEqual([]);
});

test('unlocking with Windows Hello that has no PRF says the same, without a passkey to delete', async ({
  context,
  extensionId,
  pageErrors,
}, testInfo) => {
  await windowsHelloWithoutPrf(context);
  const page = await openPage(context, extensionId, 'passkey.html?mode=unlock');
  await seedVault(page, { linked: true, stageRegister: false });

  await page.getByRole('button', { name: 'Unlock with a passkey' }).click();

  await expect(page.getByText(NO_PRF_WINDOWS)).toBeVisible();
  await expect(page.getByText(LEFT_BEHIND)).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('unlock-no-prf-windows.png') });

  await expect.poll(() => queuedPasskeyEvents(page)).toEqual([
    expect.objectContaining({ n: 'passkey_fail', p: { mode: 'unlock', reason: 'no_prf' } }),
  ]);
  expect(pageErrors).toEqual([]);
});
