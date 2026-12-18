// The account list in a real browser: what the popup draws against what
// chrome.storage.local holds, across a reload, across two windows, and through
// a delete that is taken back.

import jsQR from 'jsqr';
import qrcode from 'qrcode-generator';
import sharp from 'sharp';
import {
  SECRET,
  addAccountByHand,
  cardNames,
  cards,
  deleteByHand,
  expect,
  openPage,
  otherSecret,
  storedAccounts,
  test,
  totp,
} from './fixtures';

test.afterEach(({ pageErrors }) => {
  expect(pageErrors, 'uncaught exceptions on extension pages').toEqual([]);
});

test('an account added by hand survives a reload, and the popup shows what storage holds', async ({
  context,
  extensionId,
}) => {
  const page = await openPage(context, extensionId, 'popup.html');
  await addAccountByHand(page, 'e2e@example.com');

  await page.reload();
  await expect(cards(page)).toHaveCount(1);

  // Storage, read inside the extension — not through the UI under test.
  const stored = await storedAccounts(page);
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({ name: 'e2e@example.com', secret: SECRET });
  expect(await cardNames(page)).toEqual(stored.map((account) => account.name));

  // The code on screen is the RFC 6238 code for now. The row redraws once a
  // second, so what it shows may be up to a tick old — and a read that
  // straddles the end of a 30 s slot legitimately sees either side of it.
  const code = page.getByTestId('account-code');
  await expect(code).toHaveText(/^\d{3} \d{3}$/);
  const before = Date.now();
  const shown = (await code.innerText()).replace(/\s/g, '');
  const after = Date.now();
  const acceptable = new Set([totp(SECRET, before - 1500), totp(SECRET, before), totp(SECRET, after)]);
  expect([...acceptable], `code on screen at ${new Date(before).toISOString()}`).toContain(shown);
});

test('a delete in one window reaches the other, and stays deleted after both reload', async ({
  context,
  extensionId,
}) => {
  const popup = await openPage(context, extensionId, 'popup.html');
  await addAccountByHand(popup, 'keep@example.com', otherSecret(1));
  await addAccountByHand(popup, 'drop@example.com', otherSecret(2));

  const panel = await openPage(context, extensionId, 'sidepanel.html');
  await expect(cards(panel)).toHaveCount(2);

  await deleteByHand(popup, 'drop@example.com');
  await expect(cards(popup)).toHaveCount(1);
  // No reload: the side panel has to hear about it on its own.
  await expect(cards(panel)).toHaveCount(1);
  await expect(cards(panel).filter({ hasText: 'drop@example.com' })).toHaveCount(0);

  await Promise.all([popup.reload(), panel.reload()]);
  for (const page of [popup, panel]) {
    await expect(cards(page)).toHaveCount(1);
    expect(await cardNames(page)).toEqual(['keep@example.com']);
  }
  expect((await storedAccounts(popup)).map((account) => account.name)).toEqual(['keep@example.com']);
});

test('Undo puts a deleted account back where it was', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  const names = ['first@example.com', 'middle@example.com', 'last@example.com'];
  for (const [index, name] of names.entries()) {
    await addAccountByHand(page, name, otherSecret(index + 1));
  }
  const order = await cardNames(page);
  expect(order).toHaveLength(3);
  expect([...order].sort()).toEqual([...names].sort());

  const target = order[1];
  await deleteByHand(page, target);
  await expect(cards(page)).toHaveCount(2);

  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(cards(page)).toHaveCount(3);
  await expect.poll(() => cardNames(page)).toEqual(order);

  await page.reload();
  await expect(cards(page)).toHaveCount(3);
  expect(await cardNames(page)).toEqual(order);
  expect((await storedAccounts(page)).map((account) => account.name)).toEqual(order);
});

test('a list of otpauth:// links goes in straight from the first-run guide', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');

  await page.getByRole('button', { name: 'In another app or a backup file' }).click();
  // The branch ends in the paste box itself, not in a pointer to Settings.
  await page.getByRole('button', { name: 'Paste links', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Paste otpauth:// links' });
  await dialog.getByRole('textbox').fill(
    [
      `otpauth://totp/GitHub:one@example.com?secret=${otherSecret(11)}&issuer=GitHub`,
      `otpauth://totp/Proton:two@example.com?secret=${otherSecret(12)}&issuer=Proton`,
    ].join('\n')
  );
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();

  await expect(cards(page)).toHaveCount(2);
  expect((await storedAccounts(page)).map((account) => account.secret).sort()).toEqual([otherSecret(11), otherSecret(12)].sort());
});

// The tab is only captured when asked, and here nothing grants the capture
// (no toolbar click), so what is checked is that the button is the scan itself
// and that a miss leaves the dialog open on its hint and its other ways in.
test('the first-run guide scans the page at once, and a miss stays in the add dialog', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');

  await page.getByRole('button', { name: 'Scan the QR code on this page' }).click();

  const dialog = page.getByRole('dialog', { name: 'Add Account' });
  // Opened as a tab here, with no click on the icon: no activeTab, and the
  // message says how to get it rather than blaming the page.
  await expect(dialog.getByRole('alert')).toHaveText(/click the extension's icon there/);
  await expect(dialog.getByRole('button', { name: 'Choose Image' })).toBeVisible();

  // Every answer to "where is your code?" goes somewhere.
  await expect(dialog.getByText('Where is your QR code?')).toBeVisible();
  await dialog.getByRole('button', { name: 'On a website on this computer' }).click();
  await expect(dialog.getByText(/so the whole QR code is visible/)).toBeVisible();
  await dialog.getByRole('button', { name: "I don't have one yet" }).click();
  await expect(dialog.getByText(/when you turn on 2FA in its security settings/)).toBeVisible();
  await dialog.getByRole('button', { name: 'I have a key — type it in' }).click();
  await expect(dialog.getByRole('button', { name: 'Manual', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('a tab that cannot be scanned offers no scan, only where to go instead', async ({ context, extensionId }) => {
  // What a real popup reads on the welcome page: in no tab, and no address.
  await context.addInitScript(() => {
    chrome.tabs.getCurrent = ((callback: (tab?: unknown) => void) => callback(undefined)) as typeof chrome.tabs.getCurrent;
    chrome.tabs.query = ((_query: unknown, callback: (tabs: unknown[]) => void) => callback([])) as typeof chrome.tabs.query;
  });
  const page = await openPage(context, extensionId, 'popup.html');

  await expect(page.getByRole('button', { name: 'Scan the QR code on this page' })).toHaveCount(0);

  // The branch's own button, which still led to the refusal.
  await page.getByRole('button', { name: "I'm turning on 2FA for a site" }).click();
  await expect(page.getByRole('button', { name: 'Scan QR from screen', exact: true })).toHaveCount(0);
  await expect(page.getByText(/open that page and click the extension's icon there/)).toBeVisible();

  // And the add dialog's.
  await page.getByRole('button', { name: 'No QR code? Type the key instead' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Account' });
  await dialog.getByRole('button', { name: 'QR Code', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Scan QR from screen', exact: true })).toHaveCount(0);
  await expect(dialog.getByText(/open that page and click the extension's icon there/)).toBeVisible();
});

test('no camera asks where the code is, and "I have a key" reaches the form', async ({ context, extensionId }) => {
  // No device: what a desktop PC without a webcam answers.
  await context.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('none', 'NotFoundError'));
  });
  const page = await openPage(context, extensionId, 'scan.html');

  await expect(page.getByRole('heading', { name: 'No camera found' })).toBeVisible();
  await page.getByRole('button', { name: 'On a website on this computer' }).click();
  await expect(page.getByText(/so the whole QR code is visible/)).toBeVisible();
  await page.getByRole('button', { name: 'On my phone' }).click();
  await expect(page.getByText(/Take a photo of it with another device/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Choose Image' })).toBeVisible();

  await page.getByRole('button', { name: 'I have a key — type it in' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Account' });
  await expect(dialog.getByRole('button', { name: 'Manual', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

// Microsoft's setup page shows a QR only its own app reads (phonefactor://)
// and keeps the ordinary one behind a link. "Not an authenticator setup code"
// sent people back to scan the same picture; this one names the link.
test("Microsoft's own QR is refused with the way to the other one", async ({ context, extensionId }) => {
  await context.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('none', 'NotFoundError'));
  });
  const page = await openPage(context, extensionId, 'scan.html?mode=image');
  const qr = qrcode(0, 'M');
  qr.addData('phonefactor://activate_account?code=123456789&url=https%3A%2F%2Fexample.invalid%2Fpad%2F1');
  qr.make();
  const gif = Buffer.from(qr.createDataURL(6, 12).split(',')[1], 'base64');
  await page.locator('input[type="file"]').setInputFiles({ name: 'microsoft.gif', mimeType: 'image/gif', buffer: gif });

  await expect(page.getByText(/only works with the Microsoft Authenticator app/)).toBeVisible();
  await expect(page.getByText(/I want to use a different authenticator app/)).toBeVisible();
  if (process.env.E2E_SHOT) await page.screenshot({ path: process.env.E2E_SHOT });
});

// A QR that is a web address says which site it opens, so the person sees it
// is not the code they meant (2.6 tries each on the same one, 11–18 Dec).
test('a picture of a QR with a web address names the site it opens', async ({ context, extensionId }) => {
  await context.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('none', 'NotFoundError'));
  });
  const page = await openPage(context, extensionId, 'scan.html?mode=image');
  const qr = qrcode(0, 'M');
  qr.addData('https://www.example.org/login/qr?session=123');
  qr.make();
  const gif = Buffer.from(qr.createDataURL(6, 12).split(',')[1], 'base64');
  await page.locator('input[type="file"]').setInputFiles({ name: 'login.gif', mimeType: 'image/gif', buffer: gif });

  await expect(page.getByText(/This QR code opens the website .?example\.org.? — it doesn’t set up 2FA/)).toBeVisible();
  await expect(page.getByText(/session=123/)).toHaveCount(0);
});

test('"turning on 2FA" ends in the scan, with the key form beside it', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');

  await page.getByRole('button', { name: "I'm turning on 2FA for a site" }).click();
  await expect(page.getByRole('button', { name: 'Scan QR from screen', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'No QR code? Type the key instead' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Account' });
  await expect(dialog.getByRole('button', { name: 'Manual', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

// Its steps send people to the site, and a click there closes the popup: on
// opening it again within the hour they find the steps, not the question.
test('the picked branch is still open when the popup opens again, for an hour, until left or an account is in', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  const chooser = page.getByRole('button', { name: "I'm turning on 2FA for a site" });
  const scan = page.getByRole('button', { name: 'Scan QR from screen', exact: true });

  await chooser.click();
  await expect(scan).toBeVisible();
  await page.reload();
  await expect(scan).toBeVisible();
  await expect(chooser).toHaveCount(0);

  // Back is the end of it: the question again, also after reopening.
  await page.getByText('Back', { exact: true }).click();
  await expect(chooser).toBeVisible();
  await page.reload();
  await expect(chooser).toBeVisible();

  // An hour on, the question again.
  await chooser.click();
  await expect(scan).toBeVisible();
  await page.evaluate(() => {
    const kept = JSON.parse(localStorage.getItem('onboardingPath') ?? '{}');
    localStorage.setItem('onboardingPath', JSON.stringify({ ...kept, at: Date.now() - 61 * 60 * 1000 }));
  });
  await page.reload();
  await expect(chooser).toBeVisible();

  // An account in: forgotten, so a list emptied later starts from the question.
  await chooser.click();
  await expect(scan).toBeVisible();
  await page.getByRole('button', { name: 'No QR code? Type the key instead' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Account' });
  await dialog.getByLabel('Account Name').fill('kept@example.com');
  await dialog.getByLabel('Secret Key').fill(SECRET);
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(cards(page)).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('onboardingPath'))).toBeNull();
});

test('a site asking for a code nobody set up has its own way in', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');

  await page.getByRole('button', { name: "A site asks for a code, but I don't have one" }).click();
  await expect(page.getByText(/backup codes the site gave you/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan QR from screen', exact: true })).toBeVisible();

  // Back lands on the chooser again.
  await page.getByText('Back', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Scan the QR code on this page' })).toBeVisible();
});

test('the phone branch offers a picture of the code beside the camera', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');

  await page.getByRole('button', { name: 'In Google Authenticator on my phone' }).click();
  await expect(page.getByRole('button', { name: 'Scan QR with camera' })).toBeVisible();

  await page.getByRole('button', { name: 'No camera? Use a picture of the QR code' }).click();
  // Not the next page to open: the install's welcome tab may be that.
  await expect.poll(() => context.pages().some(tab => tab.url().includes('scan.html?mode=image'))).toBe(true);
});

test('"I have a secret key" opens the form where a key is typed', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');

  await page.getByRole('button', { name: 'I have a secret key' }).click();

  // No steps in between, and not the QR tab the form otherwise opens on.
  const dialog = page.getByRole('dialog', { name: 'Add Account' });
  await expect(dialog.getByRole('button', { name: 'Manual', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByLabel('Account Name').fill('key@example.com');
  await dialog.getByLabel('Secret Key').fill(SECRET);
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();

  await expect(cards(page)).toHaveCount(1);
  expect((await storedAccounts(page))[0]).toMatchObject({ name: 'key@example.com', secret: SECRET });
});

// A week of 1.16.3: 168 installs moving from Google Authenticator pressed "Scan
// with camera" on a computer that has none, and 43 % of them got an account in.
// The browser lists its cameras without being asked for one.
test.describe('moving from Google Authenticator on a computer with no camera', () => {
  test.use({ browserArgs: ['--use-fake-device-for-media-stream=device-count=0'] });

  test('the picture leads: its step replaces the camera step, and the camera button stays', async ({ context, extensionId }) => {
    const page = await openPage(context, extensionId, 'popup.html');
    // What the guide goes by, on the extension's own page.
    expect(await page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').length)).toBe(0);

    await page.getByRole('button', { name: /In Google Authenticator on my phone/ }).click();

    await expect(page.getByText(/Photograph the QR with another phone/)).toBeVisible();
    await expect(page.getByText(/point your computer's camera/)).toHaveCount(0);
    // The fold keeps what is left of it: the way with no second device.
    await page.getByRole('button', { name: 'No camera on this computer?' }).click();
    await expect(page.getByText(/No second device either/)).toBeVisible();

    const picture = page.getByRole('button', { name: 'No camera? Use a picture of the QR code' });
    const camera = page.getByRole('button', { name: 'Scan QR with camera' });
    await expect(picture).toHaveClass(/bg-accent-600/);
    await expect(camera).toBeVisible();
    await expect(camera).not.toHaveClass(/bg-accent-600/);

    await picture.click();
    await expect.poll(() => context.pages().some((tab) => tab.url().includes('scan.html?mode=image'))).toBe(true);
  });
});

test.describe('moving from Google Authenticator on a computer with a camera', () => {
  test.use({ browserArgs: ['--use-fake-device-for-media-stream=device-count=1'] });

  test('the camera leads, as it did, and the picture is the second button', async ({ context, extensionId }) => {
    const page = await openPage(context, extensionId, 'popup.html');
    await page.getByRole('button', { name: /In Google Authenticator on my phone/ }).click();

    await expect(page.getByText(/point your computer's camera/)).toBeVisible();
    await expect(page.getByText(/Photograph the QR with another phone/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Scan QR with camera' })).toHaveClass(/bg-accent-600/);
    await expect(page.getByRole('button', { name: 'No camera? Use a picture of the QR code' })).not.toHaveClass(/bg-accent-600/);
  });
});

// 17–24 Nov 2026: 89 installs put a link in the key field and were told "only
// letters A–Z and digits 2–7". The field read a link only when the link was
// all there was in it.
test('a link pasted into the key field with its quotes and comma still fills the form', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');

  await page.getByRole('button', { name: 'I have a secret key' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Account' });
  await dialog.getByLabel('Secret Key').fill(`"uri": "otpauth://totp/Acme:quoted@example.com?secret=${SECRET}&issuer=Acme",`);

  await expect(dialog.getByLabel('Secret Key')).toHaveValue(SECRET);
  await expect(dialog.getByLabel('Account Name')).toHaveValue('quoted@example.com');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();

  await expect(cards(page)).toHaveCount(1);
  expect((await storedAccounts(page))[0]).toMatchObject({ name: 'quoted@example.com', issuer: 'Acme', secret: SECRET });
});

test('two links pasted into the key field are sent to the paste box, not refused as a bad key', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');

  await page.getByRole('button', { name: 'I have a secret key' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Account' });
  await dialog
    .getByLabel('Secret Key')
    .fill(`otpauth://totp/a@example.com?secret=${SECRET} otpauth://totp/b@example.com?secret=${otherSecret(1)}`);

  await expect(dialog.getByRole('alert')).toContainText('Paste links');
});

// 1.16.7's first five days: 72 people put a web address in the key field and
// were told which letters a key may have.
test('a web address in the key field is named as one, with where the key is', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');

  await page.getByRole('button', { name: 'I have a secret key' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Account' });
  await expect(dialog.getByText('Secret Key (not the 6-digit code)')).toBeVisible();
  await dialog.getByLabel('Account Name').fill('me@example.com');
  await dialog.getByLabel('Secret Key').fill('https://github.com/settings/security');
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();

  await expect(dialog.getByRole('alert')).toContainText("That's a website address, not a key.");
  await expect(cards(page)).toHaveCount(0);
});

test("a group's chip renames or deletes the group from its right-click menu, and the accounts stay", async ({
  context,
  extensionId,
}) => {
  const page = await openPage(context, extensionId, 'popup.html');
  await addAccountByHand(page, 'work1@example.com', otherSecret(1));
  await addAccountByHand(page, 'work2@example.com', otherSecret(2));
  await addAccountByHand(page, 'home@example.com', otherSecret(3));
  // Grouped in storage rather than through the form: what is under test is the
  // menu, and the popup follows a direct write as it follows any other.
  await page.evaluate(async () => {
    const { authenticator_accounts: stored } = await chrome.storage.local.get('authenticator_accounts');
    for (const account of stored) if (String(account.name).startsWith('work')) account.group = 'Work';
    await chrome.storage.local.set({ authenticator_accounts: stored });
  });

  const strip = page.locator('[data-ui="toolbar"]');
  const chip = (name: string) => strip.getByRole('button', { name: new RegExp(`^${name}\\s*\\d+$`) });
  await expect(chip('Work')).toBeVisible();

  // "All" and "No group" are not groups: nothing to rename, nothing to delete.
  await chip('All').click({ button: 'right' });
  await expect(page.getByRole('menu')).toHaveCount(0);

  await chip('Work').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename group' }).click();
  const prompt = page.getByRole('dialog', { name: 'Rename group' });
  await expect(prompt.getByRole('textbox')).toHaveValue('Work');
  await prompt.getByRole('textbox').fill('Job');
  await prompt.getByRole('button', { name: 'Rename', exact: true }).click();
  await expect(chip('Job')).toHaveText(/2$/);
  await expect(chip('Work')).toHaveCount(0);

  await chip('Job').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete group' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete group' });
  await expect(confirm).toContainText('The accounts and their codes stay');
  await confirm.getByRole('button', { name: 'Delete group' }).click();

  // The last group gone, the strip goes with it, and every account is still here.
  await expect(strip).toHaveCount(0);
  await expect(cards(page)).toHaveCount(3);
  const stored = await storedAccounts(page);
  expect(stored).toHaveLength(3);
  expect(stored.every((account) => !('group' in account))).toBe(true);
});

test('a strip with more groups than fit scrolls with the mouse wheel and with its arrows', async ({
  context,
  extensionId,
}) => {
  const page = await openPage(context, extensionId, 'popup.html');
  await page.setViewportSize({ width: 360, height: 600 });
  for (let index = 1; index <= 6; index++) await addAccountByHand(page, `user${index}@example.com`, otherSecret(index));
  await page.evaluate(async () => {
    const { authenticator_accounts: stored } = await chrome.storage.local.get('authenticator_accounts');
    stored.forEach((account: { group?: string }, index: number) => (account.group = `Group number ${index + 1}`));
    await chrome.storage.local.set({ authenticator_accounts: stored });
  });

  const scroller = page.locator('[data-ui="toolbar"] > div').first();
  const position = () => scroller.evaluate((element) => element.scrollLeft);
  await expect(page.locator('[data-ui="toolbar"]').getByRole('button', { name: /^Group number 6/ })).toBeAttached();
  expect(await position()).toBe(0);

  // A plain vertical wheel over the strip moves it sideways.
  await scroller.hover();
  await page.mouse.wheel(0, 200);
  await expect.poll(position).toBeGreaterThan(0);

  // Back to the start by the arrow, which then goes, its work done.
  const back = page.locator('[data-ui="toolbar"] > button').first();
  for (let i = 0; i < 5 && (await position()) > 0; i++) {
    await back.click();
    await page.waitForTimeout(400);
  }
  expect(await position()).toBe(0);
  await expect(page.locator('[data-ui="toolbar"] > button')).toHaveCount(1);
});

/** Put the named accounts into groups straight in storage — the popup follows the write. */
async function groupInStorage(page: import('@playwright/test').Page, groups: Record<string, string>) {
  await page.evaluate(async (byName) => {
    const { authenticator_accounts: stored } = await chrome.storage.local.get('authenticator_accounts');
    for (const account of stored) if (byName[account.name]) account.group = byName[account.name];
    await chrome.storage.local.set({ authenticator_accounts: stored });
  }, groups);
}

const chipIn = (page: import('@playwright/test').Page, name: string) =>
  page.locator('[data-ui="toolbar"]').getByRole('button', { name: new RegExp(`^${name}\\s*\\d+$`) });

test("an account's right-click menu moves it into a new group, and Undo takes it back", async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  await addAccountByHand(page, 'one@example.com', otherSecret(1));
  await addAccountByHand(page, 'two@example.com', otherSecret(2));

  await cards(page).filter({ hasText: 'one@example.com' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to group' }).click();
  await page.getByRole('menuitem', { name: 'New group…' }).click();
  const prompt = page.getByRole('dialog', { name: 'New group' });
  await prompt.getByRole('textbox').fill('Work');
  await prompt.getByRole('button', { name: 'Create' }).click();

  await expect(chipIn(page, 'Work')).toHaveText(/1$/);
  expect((await storedAccounts(page)).find((a) => a.name === 'one@example.com')?.group).toBe('Work');

  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(chipIn(page, 'Work')).toHaveCount(0);
  expect((await storedAccounts(page)).every((a) => !('group' in a))).toBe(true);
});

test('"+" on the strip names a group and then picks its accounts', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  for (const [i, name] of ['a@example.com', 'b@example.com', 'c@example.com'].entries()) {
    await addAccountByHand(page, name, otherSecret(i + 1));
  }
  await groupInStorage(page, { 'a@example.com': 'Old' });
  await chipIn(page, 'Old').click();

  await page.getByRole('button', { name: 'New group' }).click();
  const prompt = page.getByRole('dialog', { name: 'New group' });
  await prompt.getByRole('textbox').fill('Banks');
  await prompt.getByRole('button', { name: 'Choose accounts' }).click();

  // The whole list, not the filter that was on.
  await expect(cards(page)).toHaveCount(3);
  const bar = page.locator('[data-ui="selection-bar"]');
  await expect(bar).toContainText('Choose accounts for “Banks”');
  await page.getByRole('checkbox', { name: 'b@example.com' }).click();
  await page.getByRole('checkbox', { name: 'c@example.com' }).click();
  await expect(bar).toContainText('Selected: 2');
  await bar.getByRole('button', { name: 'Move to “Banks”' }).click();

  await expect(bar).toHaveCount(0);
  await expect(chipIn(page, 'Banks')).toHaveText(/2$/);
  const stored = await storedAccounts(page);
  expect(stored.filter((a) => a.group === 'Banks').map((a) => a.name).sort()).toEqual(['b@example.com', 'c@example.com']);
});

test('a pinned account stays on top, and the order of the group chips is the one dragged', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  for (const [i, name] of ['first@example.com', 'second@example.com', 'third@example.com'].entries()) {
    await addAccountByHand(page, name, otherSecret(i + 1));
  }
  const before = await cardNames(page);
  const last = before[before.length - 1];
  await cards(page).filter({ hasText: last }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Pin to top' }).click();
  await expect.poll(async () => (await cardNames(page))[0]).toBe(last);
  await page.reload();
  await expect(cards(page)).toHaveCount(3);
  expect((await cardNames(page))[0]).toBe(last);

  await groupInStorage(page, { 'first@example.com': 'Alpha', 'second@example.com': 'Beta', 'third@example.com': 'Gamma' });
  await expect(chipIn(page, 'Gamma')).toBeVisible();
  await chipIn(page, 'Gamma').dragTo(chipIn(page, 'Alpha'));
  const order = () =>
    page.locator('[data-ui="toolbar"] [draggable="true"]').evaluateAll((chips) => chips.map((c) => c.textContent?.replace(/\d+$/, '').trim()));
  await expect.poll(order).toEqual(['Gamma', 'Alpha', 'Beta']);
  await page.reload();
  await expect.poll(order).toEqual(['Gamma', 'Alpha', 'Beta']);
});

test('the compact view reorders by dragging too, and the order survives a reload', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  for (const [i, name] of ['first@example.com', 'second@example.com', 'third@example.com'].entries()) {
    await addAccountByHand(page, name, otherSecret(i + 1));
  }
  await page.evaluate(() => chrome.storage.local.set({ viewMode: 'compact' }));
  await page.reload();
  await expect(cards(page)).toHaveCount(3);
  const before = await cardNames(page);
  const height = (await cards(page).first().boundingBox())!.height;
  // One line per account: the mode is really on, not the default one.
  expect(height).toBeLessThan(45);

  await cards(page).nth(2).dragTo(cards(page).nth(0));
  const moved = [before[2], before[0], before[1]];
  await expect.poll(() => cardNames(page)).toEqual(moved);
  await page.reload();
  await expect(cards(page)).toHaveCount(3);
  expect(await cardNames(page)).toEqual(moved);
});

test('the keyboard walks the list from the search box, and Enter there copies the first match', async ({ context, extensionId }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await openPage(context, extensionId, 'popup.html');
  await addAccountByHand(page, 'alpha@example.com', otherSecret(1));
  await addAccountByHand(page, 'beta@example.com', otherSecret(2));

  const search = page.getByRole('textbox', { name: /search/i });
  await search.fill('beta');
  await search.press('Enter');
  await expect(cards(page).filter({ hasText: 'beta@example.com' })).toContainText('Copied');

  await search.fill('');
  await search.press('ArrowDown');
  const focusedRow = () => page.evaluate(() => document.activeElement?.closest('[data-account-id]')?.getAttribute('data-account-id'));
  const ids = await cards(page).evaluateAll((rows) => rows.map((r) => r.getAttribute('data-account-id')));
  expect(await focusedRow()).toBe(ids[0]);
  await page.keyboard.press('ArrowDown');
  expect(await focusedRow()).toBe(ids[1]);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(search).toBeFocused();
});

test("an account's menu opens from the keyboard, under the row in focus", async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  await addAccountByHand(page, 'keys@example.com', otherSecret(1));
  const search = page.getByRole('textbox', { name: /search/i });
  await search.focus();
  await search.press('ArrowDown');
  await page.keyboard.press('Shift+F10');
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Pin to top' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('several selected accounts are deleted after a confirmation that counts them, and Undo brings all back in place', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  for (const [i, name] of ['one@example.com', 'two@example.com', 'three@example.com'].entries()) {
    await addAccountByHand(page, name, otherSecret(i + 1));
  }
  const order = await cardNames(page);

  await cards(page).filter({ hasText: 'one@example.com' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Select' }).click();
  await page.getByRole('checkbox', { name: 'three@example.com' }).click();
  await page.locator('[data-ui="selection-bar"]').getByRole('button', { name: 'Delete selected' }).click();

  const confirm = page.getByRole('alertdialog', { name: 'Delete the selected accounts?' });
  await expect(confirm).toContainText('one@example.com');
  await expect(confirm).toContainText('three@example.com');
  await confirm.getByRole('button', { name: 'Delete (2)' }).click();

  await expect(cards(page)).toHaveCount(1);
  expect((await storedAccounts(page)).map((a) => a.name)).toEqual(['two@example.com']);

  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(cards(page)).toHaveCount(3);
  await expect.poll(() => cardNames(page)).toEqual(order);
});

// The account's own QR code (AccountQrModal): what a camera reads off the
// screen is decoded here, because a code that draws and says the wrong thing
// is the failure nobody would see.
test("an account's own QR code is its otpauth:// link, from the menu and from Edit", async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  const secret = otherSecret(3);
  await addAccountByHand(page, 'one@example.com', secret);

  await cards(page).filter({ hasText: 'one@example.com' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Show QR code' }).click();
  const sheet = page.getByRole('dialog', { name: 'Account QR code' });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('one@example.com')).toBeVisible();
  // An ordinary account: nothing another app could get wrong, so no note.
  await expect(sheet.getByTestId('account-qr-note')).toHaveCount(0);

  const shot = await sheet.getByTestId('account-qr-code').screenshot();
  const { data, info } = await sharp(shot).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const read = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  expect(read?.data.startsWith('otpauth://totp/')).toBe(true);
  const link = new URL(read!.data);
  expect(decodeURIComponent(link.pathname)).toContain('one@example.com');
  expect(link.searchParams.get('secret')).toBe(secret);
  expect(link.searchParams.get('period')).toBe('30');
  expect(link.searchParams.get('digits')).toBe('6');

  // Escape leaves the code and nothing else.
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(cards(page)).toHaveCount(1);

  // From Edit, beside the key: the code lies over Edit and goes back to it.
  const row = cards(page).filter({ hasText: 'one@example.com' });
  await row.hover();
  await row.getByRole('button', { name: 'Edit Account' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit Account' });
  await edit.getByRole('button', { name: 'Show QR code' }).click();
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(edit).toBeVisible();
});

// 11 Dec 2026, owner's ask: the + asks "QR code or by hand?" first, and the
// form opens on the tab picked, instead of always on the QR one.
test('the + button asks QR code or manual (or a file, or links), and the form opens on that tab', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  const fab = page.getByRole('button', { name: 'Add Account', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Add Account' });

  // The first-run chooser has the + too, with every way in: the form's two
  // tabs, then a file and a list of links.
  await expect(page.getByRole('button', { name: 'I have a secret key' })).toBeVisible();
  if (process.env.E2E_SHOT) {
    // A popup is as tall as its page: shoot it at that height, where a fixed
    // button would meet the footer.
    const height = await page.evaluate(() => document.getElementById('root')!.getBoundingClientRect().height);
    await page.setViewportSize({ width: 400, height: Math.ceil(height) });
  }
  await fab.click();
  await expect(page.getByRole('menuitem')).toHaveText(['QR Code', 'Manual', 'Import a file', 'Paste otpauth:// links']);
  if (process.env.E2E_SHOT) {
    await page.waitForTimeout(400);
    await page.screenshot({ path: process.env.E2E_SHOT });
  }
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toBeHidden();

  await addAccountByHand(page, 'first@example.com');

  await fab.click();
  await expect(fab).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('menu')).toBeVisible();
  // Opened by the mouse, nothing in it is lit up: the focus on the first item
  // is for the arrow keys, and only a keyboard user is shown it.
  const qrItem = page.getByRole('menuitem', { name: 'QR Code', exact: true });
  await expect(qrItem).toBeFocused();
  await expect(qrItem).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.getByRole('menuitem', { name: 'Manual', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Manual', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByLabel('Secret Key')).toBeVisible();
  await dialog.getByRole('button', { name: 'Back' }).click();
  await expect(dialog).toBeHidden();

  await fab.click();
  await page.getByRole('menuitem', { name: 'QR Code', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'QR Code', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByLabel('Secret Key')).toHaveCount(0);

  // Escape closes the menu without opening the form, and focus goes back to the +.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await fab.click();
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toBeHidden();
  await expect(dialog).toBeHidden();
  await expect(fab).toBeFocused();

  // Opened from the keyboard, the item the arrows are on is shown.
  await page.keyboard.press('Enter');
  await expect(qrItem).toBeFocused();
  await expect(qrItem).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});
