// Settings as four tabs (components/SettingsTabs.tsx).
//
// What a unit test cannot say: that a section really is out of sight on the
// wrong tab and in sight on the right one, that the arrows move the way the
// script reads, and that the ways into Settings that are about one thing land
// on its tab.

import { addAccountByHand, expect, openPage, openSettings, otherSecret, settingsTab, test } from './fixtures';

test('Settings opens on General, and each of the four tabs shows its own sections and nobody else\'s', async ({ context, extensionId, pageErrors }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  await openSettings(page);

  const tabs = page.getByRole('tablist', { name: 'Settings' }).getByRole('tab');
  await expect(tabs).toHaveText(['General', 'Security', 'Backup', 'Sites']);
  await expect(page.getByRole('tab', { name: 'General', exact: true })).toHaveAttribute('aria-selected', 'true');

  const text = (label: string) => page.getByText(label, { exact: true });
  const heading = (name: string) => page.getByRole('heading', { name, exact: true });
  // One thing from every card, by the tab it belongs to.
  const places = {
    General: [page.getByRole('combobox', { name: 'Language' }), text('Style'), heading('Account list'), text('Open as'), text('Popup size'), text('Device clock')],
    Security: [text('Password protection'), page.getByRole('switch', { name: 'Warn about look-alike sites' })],
    Backup: [
      page.getByRole('button', { name: 'Export', exact: true }),
      text('Automatic copies'),
      heading('Other devices'),
      page.getByRole('button', { name: 'Add to phone' }),
      text('Sync across devices'),
    ],
    Sites: [text('Suggest account for this site'), text('Right-click to insert a code')],
  };
  for (const tab of ['General', 'Security', 'Backup', 'Sites'] as const) {
    await settingsTab(page, tab);
    await expect(page.getByRole('tabpanel', { name: tab })).toBeVisible();
    // Under every tab, not at the end of one: what support asks for first.
    await expect(page.getByText(/^Version \d+\.\d+\.\d+/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Rate us' })).toBeVisible();
    for (const [where, things] of Object.entries(places)) {
      for (const thing of things) {
        if (where === tab) await expect(thing).toBeVisible();
        else await expect(thing).toBeHidden();
      }
    }
  }

  // A section called what its tab is called: its title is still a heading for
  // a screen reader, and not the same word a second time for the eye.
  // (By element, not by role: three of the four panels are hidden, and a
  // hidden heading has no role to be found by.)
  const title = (name: string) => page.locator('h2', { hasText: new RegExp(`^${name}$`) });
  await expect(title('Security')).toHaveClass(/sr-only/);
  await expect(title('Sites')).toHaveClass(/sr-only/);
  // The help pages send people to "Backup & Restore" by that name.
  await expect(title('Backup & Restore')).not.toHaveClass(/sr-only/);

  // A look at the list and back: the tab you were on. A new popup: General.
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('tablist', { name: 'Settings' })).toHaveCount(0);
  await openSettings(page);
  await expect(page.getByRole('tab', { name: 'Sites', exact: true })).toHaveAttribute('aria-selected', 'true');
  await page.reload();
  await openSettings(page);
  await expect(page.getByRole('tab', { name: 'General', exact: true })).toHaveAttribute('aria-selected', 'true');

  expect(pageErrors).toEqual([]);
});

test('the arrow keys walk the tabs and choose as they go, the other way round in a right-to-left language', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  await openSettings(page);

  const tab = (id: string) => page.locator(`[role="tab"][data-settings-tab="${id}"]`);
  const chosen = async (id: string) => {
    await expect(tab(id)).toHaveAttribute('aria-selected', 'true');
    await expect(tab(id)).toBeFocused();
    await expect(page.locator(`[data-settings-panel="${id}"]`)).toBeVisible();
  };

  await tab('general').focus();
  await page.keyboard.press('ArrowRight');
  await chosen('security');
  await page.keyboard.press('End');
  await chosen('browser');
  // Round the end, back to the first.
  await page.keyboard.press('ArrowRight');
  await chosen('general');
  await page.keyboard.press('ArrowLeft');
  await chosen('browser');
  await page.keyboard.press('Home');
  await chosen('general');
  // One stop for the whole strip: Tab leaves it for the panel, not for the next tab.
  await page.keyboard.press('Tab');
  await expect(page.locator('[role="tab"]:focus')).toHaveCount(0);

  // Arabic: the strip runs from the right, so "next" is the left arrow.
  await page.evaluate(() => chrome.storage.local.set({ language: 'ar' }));
  await page.reload();
  await page.locator('[data-ui="header"] button').last().click();
  await tab('general').focus();
  await page.keyboard.press('ArrowLeft');
  await chosen('security');
  await page.keyboard.press('ArrowRight');
  await chosen('general');
});

test('the other tabs stay in the page, hidden, and every tab starts at its top', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  await openSettings(page);

  // Hidden rather than taken out: what a tab holds (a form half filled, what
  // cloud backup read from the server) is there when you come back to it.
  await expect(page.locator('[data-settings-panel]')).toHaveCount(4);
  await expect(page.locator('[data-settings-panel]:visible')).toHaveCount(1);

  // General is longer than the popup: scrolled to its end, then to another tab.
  const scroller = page.locator('[data-settings-panel="general"]').locator('xpath=..');
  await scroller.evaluate(el => (el.scrollTop = el.scrollHeight));
  expect(await scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await settingsTab(page, 'Security');
  expect(await scroller.evaluate(el => el.scrollTop)).toBe(0);

  // The popup is as tall as its page. A short tab after a long one must not
  // pull its bottom edge up from under the pointer.
  const height = () => page.locator('#root > div').first().evaluate(el => el.getBoundingClientRect().height);
  const heights: number[] = [];
  for (const tab of ['General', 'Security', 'Backup', 'Sites'] as const) {
    await settingsTab(page, tab);
    heights.push(await height());
  }
  expect(new Set(heights).size).toBe(1);
});

test('the language is a setting under General, and the footer does not offer it a second time there', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  // Before any account, the footer has it: someone who cannot read the first
  // screen has to be able to change it from the first screen.
  await expect(page.getByRole('button', { name: /^Language/ })).toBeVisible();

  await openSettings(page);
  await expect(page.getByRole('button', { name: /^Language/ })).toHaveCount(0);
  const select = page.getByRole('combobox', { name: 'Language' });
  await expect(select).toHaveValue('en');
  await expect(select.locator('option')).toHaveCount(21);

  await select.selectOption('de');
  await expect(page.getByRole('tab').first()).toHaveText('Allgemein');
  await expect.poll(() => page.evaluate(async () => (await chrome.storage.local.get('language')).language)).toBe('de');
  // And it is still German in a new popup.
  await page.reload();
  await expect(page.getByRole('button', { name: /^Sprache/ })).toBeVisible();
});

test('the backup reminder opens Settings on the Backup tab, with Export in front', async ({ context, extensionId }) => {
  const page = await openPage(context, extensionId, 'popup.html');
  for (let i = 1; i <= 2; i++) await addAccountByHand(page, `u${i}@example.com`, otherSecret(60 + i));
  await page.getByRole('button', { name: 'Not now' }).click();
  await addAccountByHand(page, 'u3@example.com', otherSecret(63));
  await expect(page.getByText('Back up your accounts')).toBeVisible();

  await page.getByRole('button', { name: 'Export Backup' }).click();
  await expect(page.getByRole('tab', { name: 'Backup', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: 'Backup & Restore' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeVisible();
});
