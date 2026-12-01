// The free limit in a real browser: a policy signed by the (test) billing
// key arrives, the add screen opens as always and says nothing of a limit,
// Add meets the paywall once the account is typed, and a license key turns
// Pro on and lets that same account through.
//
// The billing server is played by route handlers answering on the address the
// e2e build is pointed at (package.json build:e2e), signing with the test key
// under test/fixtures — so the extension verifies real signatures, exactly as
// it does against the production server. Everything else stays cut off, as
// in the rest of the suite; the other specs, which never see a policy, are
// the proof that no server means no limit.

import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import type { BrowserContext, Page, Route, Worker } from '@playwright/test';
import { addAccountByHand, cards, deleteByHand, expect, openPage, openSettings, otherSecret, settingsTab, test } from './fixtures';

const API = 'http://127.0.0.1:3199';
/** A banner over the accounts takes no click in its first second (ServerBanner's CLICK_GUARD_MS). */
const pastClickGuard = (page: Page) => page.waitForTimeout(1_100);
const KEY = JSON.parse(readFileSync(new URL('../test/fixtures/billing-test-key.json', import.meta.url), 'utf8'));
const GOOD_KEY = '2FA-ABCDE-FGHJK-MNPQR-STVWX';

const b64url = (data: Uint8Array | string) =>
  Buffer.from(typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

let signingKey: webcrypto.CryptoKey | null = null;
async function sign(payload: Record<string, unknown>): Promise<string> {
  signingKey ??= await webcrypto.subtle.importKey('jwk', KEY.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const h = b64url(JSON.stringify({ alg: 'ES256', kid: KEY.kid, typ: 'JWT' }));
  const p = b64url(JSON.stringify(payload));
  const s = new Uint8Array(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64url(s)}`;
}

/** The English words the server sends with every policy (server lib/policy/paywall.ts); the extension ships none. */
const PAYWALL_CONTENT_EN = {
  lang: 'en',
  limit: {
    title: 'Protect every account you sign in to',
    body: 'Work, email, banking, games — keep every 2FA code in one place, on all your browsers.',
    points: [
      { icon: 'infinity', text: 'As many accounts as you need' },
      { icon: 'lock', text: "We can't see your keys" },
      { icon: 'cloud', text: 'Encrypted backup in the cloud' },
    ],
  },
  backup: {
    title: 'Keep your codes, even if you lose this computer',
    body: 'Pro keeps an encrypted copy of your accounts in the cloud, updated whenever they change. Only you can open it: the key is never sent to us.',
    points: [
      { icon: 'refresh', text: 'Updates itself when accounts change' },
      { icon: 'laptop', text: 'Restore it on a new computer' },
      { icon: 'lock', text: "We can't see your keys" },
    ],
  },
  legal: 'Secure payment by Stripe · Cancel anytime',
};

interface MockState {
  freeLimit: number | null;
  /** Prices in dollars that Checkout converts (no exact local price for the install's country). */
  approx?: boolean;
  licensed: Set<string>;
  syncs: Array<Record<string, unknown>>;
  /** Addresses a lost key was asked for, in order. */
  recovers?: string[];
  /** The yearly price the policy shows, in cents (14.99 by default). */
  yearAmount?: number;
  /** Checkouts asked for, in order. */
  checkouts?: Array<{ plan: string; trigger: unknown; banner?: unknown }>;
  /** The next checkout is refused: the price moved to this many cents since the last policy. */
  priceMovesTo?: number;
  /** No plans in the policy: a country where no one can pay. */
  noPlans?: boolean;
  /** Cloud backup copies the server holds, oldest first (one license for every install here). */
  backups?: Array<{ id: string; iid: string; kid: string; data: string; at: number }>;
  /** The license's current backup code, as the server keeps it (kid and auth); null = off. */
  backupKey?: { kid: string; auth: string } | null;
  /** policy.paywall.content.social: the rating line under the paywall title; left out = no line. */
  social?: string;
  /** policy.banner as the server issues it; left out = a policy from before banners were the server's. */
  banner?: unknown;
  /** policy.notices as the server issues them; left out = none. */
  notices?: unknown;
}

async function mockBilling(context: BrowserContext, state: MockState): Promise<void> {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
  const now = () => Math.floor(Date.now() / 1000);
  const entitlement = (iid: string) =>
    sign({ typ: 'ent', v: 1, lid: 'lic_e2e', kind: 'life', features: ['unlimited_accounts', 'cloud_backup'], until: null, key_hint: 'VWX', sub: iid, iat: now(), exp: now() + 86_400 });

  // Registered after the fixture's catch-all abort, so it is consulted first.
  await context.route(`${API}/**`, async (route: Route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const path = new URL(request.url()).pathname;
    const body = request.postDataJSON() as Record<string, unknown>;
    const json = (status: number, data: unknown) =>
      route.fulfill({ status, headers: { ...cors, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

    if (path === '/v1/sync') {
      state.syncs.push(body);
      const iid = String(body.iid);
      const policy = await sign({
        typ: 'policy',
        v: 1,
        pid: `pol_e2e_${state.freeLimit}`,
        sub: iid,
        iat: now(),
        free_limit: state.freeLimit,
        warn_at: state.freeLimit === null ? null : Math.max(0, state.freeLimit - 1),
        paywall: { copy: 'default', plans: state.noPlans ? [] : ['pro_year', 'pro_life'], default_plan: 'pro_year', trial_days: 0, promo_codes: false, content: { ...PAYWALL_CONTENT_EN, ...(state.social ? { social: state.social } : {}) } },
        prices: state.noPlans
          ? {}
          : {
              pro_year: { kind: 'sub', interval: 'year', pass_days: null, amount: state.yearAmount ?? 1499, currency: 'usd', exp: 2, approx: !!state.approx },
              pro_life: { kind: 'life', interval: null, pass_days: null, amount: 2999, currency: 'usd', exp: 2, approx: !!state.approx },
            },
        ui: { pro_in_settings: false, import_partial: true },
        ...(state.banner !== undefined ? { banner: state.banner } : {}),
        ...(state.notices !== undefined ? { notices: state.notices } : {}),
        exps: [],
      });
      const events = Array.isArray(body.events) ? (body.events as Array<{ id: string }>) : [];
      return json(200, {
        policy,
        entitlement: state.licensed.has(iid) ? await entitlement(iid) : null,
        revoke: null,
        ack: events.map((e) => e.id),
        next_sync_s: 86_400,
        server_time: Date.now(),
      });
    }
    if (path === '/v1/license/activate') {
      const iid = String(body.iid);
      const key = String(body.key).toUpperCase().replace(/[\s-]/g, '');
      if (key !== GOOD_KEY.replace(/-/g, '')) return json(404, { error: 'invalid_key' });
      state.licensed.add(iid);
      return json(200, { entitlement: await entitlement(iid) });
    }
    if (path === '/v1/license/recover') {
      (state.recovers ??= []).push(String(body.email));
      return json(200, { ok: true });
    }
    if (path === '/v1/checkout') {
      const checkouts = (state.checkouts ??= []);
      checkouts.push({ plan: String(body.plan), trigger: body.trigger, banner: body.banner });
      if (state.priceMovesTo !== undefined) {
        state.yearAmount = state.priceMovesTo;
        state.priceMovesTo = undefined;
        return json(409, { error: 'price_changed' });
      }
      return json(200, { url: `${API}/checkout/cs_test_${checkouts.length}`, checkout_id: `co_${checkouts.length}` });
    }
    if (path.startsWith('/v1/backup/')) {
      const backups = (state.backups ??= []);
      const iid = String(body.iid);
      // The license key finds the license's copies from an install that holds none (a new profile).
      const byKey = typeof body.key === 'string' && body.key.toUpperCase().replace(/[\s-]/g, '') === GOOD_KEY.replace(/-/g, '');
      if (!state.licensed.has(iid) && !byKey) return json(404, { error: 'no_license' });
      if (path === '/v1/backup/upload') {
        const kid = String(body.kid);
        const auth = String(body.auth);
        if (!state.backupKey) {
          if (!body.claim) return json(409, { error: 'backup_off' });
          state.backupKey = { kid, auth };
        } else if (state.backupKey.kid !== kid || state.backupKey.auth !== auth) {
          return json(409, { error: 'backup_wrong_code' });
        }
        const copy = { id: `bkp_${backups.length + 1}`, iid, kid, data: String(body.data), at: Date.now() };
        backups.push(copy);
        return json(200, { id: copy.id, created_at: copy.at });
      }
      if (path === '/v1/backup/list') {
        return json(200, {
          kid: state.backupKey?.kid ?? null,
          backups: [...backups].reverse().map((b) => ({ id: b.id, created_at: b.at, bytes: b.data.length, kid: b.kid, this_device: b.iid === iid })),
        });
      }
      if (path === '/v1/backup/get') {
        if (!state.backupKey) return json(404, { error: 'backup_not_found' });
        if (state.backupKey.auth !== String(body.auth)) return json(409, { error: 'backup_wrong_code' });
        const copy = backups.find((b) => b.id === body.id);
        return copy ? json(200, { id: copy.id, created_at: copy.at, kid: copy.kid, data: copy.data }) : json(404, { error: 'backup_not_found' });
      }
      if (path === '/v1/backup/delete') {
        if (state.backupKey && state.backupKey.auth !== String(body.auth)) return json(409, { error: 'backup_wrong_code' });
        const deleted = backups.length;
        backups.length = 0;
        state.backupKey = null;
        return json(200, { deleted });
      }
    }
    // The Checkout page itself: anything will do.
    if (path.startsWith('/checkout/')) return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Checkout</title>' });
    return json(404, { error: 'bad_request' });
  });
}

/** Makes the popup check in now, as it would on its first open of the day. */
async function syncNow(page: Page): Promise<void> {
  // The service worker checks in at startup too, and Playwright's routes do not
  // reach it: its request fails, and it can record that failure (and a 15-minute
  // back-off) just after this cleared the record. So clear and reload until the
  // page's own check-in has landed.
  await expect
    .poll(
      async () => {
        const has = await page.evaluate(async () => !!(await chrome.storage.local.get('billingPolicy')).billingPolicy);
        if (!has) {
          await page.evaluate(() => chrome.storage.local.remove('billingLastSync'));
          await page.reload();
        }
        return has;
      },
      { timeout: 20_000, intervals: [250, 1000, 2000] },
    )
    .toBe(true);
}

/**
 * Types an account into the add screen and presses Add, with no room left.
 * Nothing on the way mentions the limit; the paywall opens over the form.
 */
/**
 * What the action popup does as Checkout opens: the browser closes it the
 * moment the new tab takes focus. A popup.html opened in a tab would live on,
 * so here the tab is opened and the page removed, and nothing that would have
 * run after the tab opened ever does.
 */
async function closeWhenCheckoutOpens(page: Page): Promise<void> {
  await page.evaluate(() => {
    const create = chrome.tabs.create.bind(chrome.tabs);
    Object.defineProperty(chrome.tabs, 'create', {
      configurable: true,
      writable: true,
      value: (properties: chrome.tabs.CreateProperties) => {
        void create(properties);
        void chrome.tabs.getCurrent().then((tab) => {
          if (tab?.id !== undefined) void chrome.tabs.remove(tab.id);
        });
        return new Promise(() => {});
      },
    });
  });
}

/** The install id, as the extension minted it. */
async function installId(page: Page): Promise<string> {
  return page.evaluate(async () => ((await chrome.storage.local.get('billingInstall')).billingInstall as { id: string }).id);
}

/**
 * Opens the popup again and checks in until `done` holds. The service worker's
 * own check-in, which Playwright's routes cannot answer, may just have used up
 * the spacing between forced syncs; the popup's next one goes through.
 */
async function reopenUntil(context: BrowserContext, extensionId: string, done: (page: Page) => Promise<boolean>): Promise<Page> {
  const page = await openPage(context, extensionId, 'popup.html');
  await expect
    .poll(
      async () => {
        if (await done(page)) return true;
        await page.evaluate(() => chrome.storage.local.remove('billingLastSync'));
        await page.reload();
        return false;
      },
      { timeout: 20_000, intervals: [500, 1000, 2000] },
    )
    .toBe(true);
  return page;
}

/** Every billing event this install has recorded: still queued, or already received by the server. */
async function eventsSeen(worker: Worker, state: MockState): Promise<string[]> {
  const queued = (await worker.evaluate(async () => (await chrome.storage.local.get('billingEvents')).billingEvents ?? [])) as Array<{ n: string; p?: { result?: string } }>;
  const sent = state.syncs.flatMap((s) => (Array.isArray(s.events) ? (s.events as Array<{ n: string; p?: { result?: string } }>) : []));
  return [...queued, ...sent].map((e) => (e.p?.result ? `${e.n}:${e.p.result}` : e.n));
}

async function addOverLimit(page: Page, name: string, secret: string) {
  await page.getByRole('button', { name: 'Add Account', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Account' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/free account/)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Manual', exact: true }).click();
  await dialog.getByLabel('Account Name').fill(name);
  await dialog.getByLabel('Secret Key').fill(secret);
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  const paywall = page.getByRole('dialog', { name: 'Protect every account you sign in to' });
  await expect(paywall).toBeVisible();
  return { dialog, paywall };
}

test.afterEach(({ pageErrors }) => {
  expect(pageErrors, 'uncaught exceptions on extension pages').toEqual([]);
});

test('at the limit, Add opens the paywall; a license key turns Pro on and the typed account goes in', async ({ context, extensionId }) => {
  const state: MockState = { freeLimit: 1, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);

  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);

  // What left the machine: the count, never the accounts.
  const lastSync = state.syncs[state.syncs.length - 1]!;
  expect(Object.keys(lastSync).sort()).toEqual(
    ['accounts', 'browser_lang', 'dark', 'events', 'groups', 'has_key', 'iid', 'installed_at', 'key_hint', 'legacy', 'legacy_src', 'lid', 'open_mode', 'opens', 'os', 'pid', 'style', 'sync', 'ui_lang', 'vault', 'ver', 'view_mode'].sort()
  );

  await addAccountByHand(page, 'first@example.com', otherSecret(1));

  const { dialog, paywall } = await addOverLimit(page, 'second@example.com', otherSecret(2));
  // A single blocked add is not counted at the person: no "holds 1, you have 1".
  await expect(paywall.getByText(/free plan holds/)).toHaveCount(0);
  // What Pro gives, as the buyer gains it. No seat count, and no trust line under the button (both gone 2026-10-08).
  for (const benefit of ['As many accounts as you need', "We can't see your keys", 'Encrypted backup in the cloud']) await expect(paywall.getByText(benefit)).toBeVisible();
  await expect(paywall.getByText(/up to 5 browsers|never leave your browser/)).toHaveCount(0);
  await expect(paywall.getByRole('radio', { name: /Yearly/ })).toHaveAttribute('aria-checked', 'true');
  await expect(paywall.getByRole('radio', { name: /Yearly/ })).toContainText('$14.99 / year');
  // The button that pays names what it charges: in a short window it is on
  // screen while the plans are not.
  await expect(paywall.getByRole('button', { name: /^Continue/ })).toContainText('$14.99 / year');

  // The existing account is still there, untouched, behind the paywall.
  expect(await cards(page).count()).toBe(1);

  await paywall.getByRole('button', { name: 'I have a license key' }).click();
  const keyField = paywall.getByRole('textbox', { name: 'I have a license key' });
  await keyField.fill('2FA-WRONG-WRONG-WRONG-WRONG');
  await paywall.getByRole('button', { name: 'Activate' }).click();
  await expect(paywall.getByRole('alert')).toHaveText('That key was not recognised. Check it and try again.');

  await keyField.fill(GOOD_KEY.toLowerCase());
  await paywall.getByRole('button', { name: 'Activate' }).click();
  await expect(paywall).toBeHidden();

  // Pro is on: the account typed before the paywall goes in without typing it again.
  await expect(dialog).toBeHidden();
  await expect(cards(page)).toHaveCount(2);
  await expect(page.getByText('second@example.com')).toBeVisible();

  // And it holds after a reload, from the signed token alone.
  await page.reload();
  await expect(cards(page)).toHaveCount(2);
  await addAccountByHand(page, 'third@example.com', otherSecret(3));
});

test('closing the paywall adds nothing and leaves every account working', async ({ context, extensionId }) => {
  const state: MockState = { freeLimit: 1, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  await addAccountByHand(page, 'only@example.com', otherSecret(4));

  // Counted from before the paywall opens: the check-in its opening may start
  // reaches the mock before or after the paywall is on screen, and counting
  // from there lost limit_blocked and paywall_view about one run in three.
  // paywall_close still has to come from a check-in made by the close.
  const syncsBefore = state.syncs.length;
  const { dialog, paywall } = await addOverLimit(page, 'more@example.com', otherSecret(6));
  // The check-in on open has just run; the one the close makes is a day later here.
  await page.evaluate(() => chrome.storage.local.remove('billingLastSync'));
  await paywall.getByRole('button', { name: 'Close' }).click();
  await expect(paywall).toBeHidden();
  // Back on the add screen with what was typed, nothing saved.
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Account Name')).toHaveValue('more@example.com');
  await dialog.getByRole('button', { name: 'Back' }).click();
  await expect(dialog).toBeHidden();
  await expect(cards(page)).toHaveCount(1);
  await expect(page.getByTestId('account-code')).toHaveText(/^\d{3} \d{3}$/);

  // The events of that visit reach the server as the paywall closes, not with tomorrow's check-in.
  await expect
    .poll(() => state.syncs.slice(syncsBefore).flatMap((s) => (s.events as Array<{ n: string; p?: { result?: string } }>) ?? []).map((e) => (e.p?.result ? `${e.n}:${e.p.result}` : e.n)))
    .toEqual(expect.arrayContaining(['limit_blocked', 'paywall_view', 'paywall_close:closed']));
  // And nothing was kept for later: closing is not buying.
  expect(await page.evaluate(async () => Object.keys(await chrome.storage.session.get('billingHeldAdd')))).toEqual([]);
});

test('in the popup Checkout closes the page; the account typed before it goes in by itself once Pro is on', async ({ context, extensionId, serviceWorker }) => {
  const state: MockState = { freeLimit: 1, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  await addAccountByHand(page, 'first@example.com', otherSecret(30));
  const iid = await installId(page);

  const { paywall } = await addOverLimit(page, 'second@example.com', otherSecret(31));
  await closeWhenCheckoutOpens(page);
  const gone = page.waitForEvent('close');
  await paywall.getByRole('button', { name: /^Continue/ }).click();
  await gone;
  expect(state.checkouts).toEqual([{ plan: 'pro_year', trigger: 'form' }]);

  // Written before the tab opened, the only time a popup can: the close says how it closed.
  await expect
    .poll(() => eventsSeen(serviceWorker, state))
    .toEqual(expect.arrayContaining(['limit_blocked', 'paywall_view', 'plan_select', 'checkout_open', 'paywall_close:checkout']));

  // Paid. The next time the popup opens, the purchase is found and the account is there, untyped.
  state.licensed.add(iid);
  const popup = await reopenUntil(context, extensionId, async (p) => (await cards(p).count()) === 2);
  await expect(popup.getByText('second@example.com', { exact: true })).toBeVisible();
  // The "has been added" toast shows in whichever window finished the add —
  // with Pro arriving through the worker that can be one reopenUntil already
  // closed — so what is checked is the outcome: added, and nothing still held.
  expect(await popup.evaluate(async () => Object.keys(await chrome.storage.session.get('billingHeldAdd')))).toEqual([]);

  // Once.
  await popup.reload();
  await expect(cards(popup)).toHaveCount(2);
  await expect(popup.getByText(/has been added/)).toHaveCount(0);
});

test('a kept account waits for Pro, says so once, and can be let go', async ({ context, extensionId }) => {
  const state: MockState = { freeLimit: 1, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  await addAccountByHand(page, 'first@example.com', otherSecret(32));
  const iid = await installId(page);
  const { paywall } = await addOverLimit(page, 'second@example.com', otherSecret(33));
  await closeWhenCheckoutOpens(page);
  const gone = page.waitForEvent('close');
  await paywall.getByRole('button', { name: /^Continue/ }).click();
  await gone;

  // Back without paying.
  const popup = await openPage(context, extensionId, 'popup.html');
  await expect(popup.getByText('second@example.com will be added as soon as Pro is on.')).toBeVisible();
  await popup.getByRole('button', { name: "Don't add" }).click();
  await popup.reload();
  await expect(cards(popup)).toHaveCount(1);
  await expect(popup.getByText(/will be added as soon as Pro is on/)).toHaveCount(0);

  // Pro comes later after all: what was let go stays gone.
  state.licensed.add(iid);
  const after = await reopenUntil(context, extensionId, async (p) =>
    p.evaluate(async () => !!(await chrome.storage.local.get('billingEntitlement')).billingEntitlement)
  );
  await after.waitForTimeout(500);
  await expect(cards(after)).toHaveCount(1);
});

test('a price that changed since the paywall opened is shown, never charged in silence', async ({ context, extensionId }) => {
  const state: MockState = { freeLimit: 1, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  await addAccountByHand(page, 'first@example.com', otherSecret(34));
  const { paywall } = await addOverLimit(page, 'second@example.com', otherSecret(35));
  const continueButton = paywall.getByRole('button', { name: /^Continue/ });
  await expect(continueButton).toContainText('$14.99 / year');

  state.priceMovesTo = 1999;
  await continueButton.click();
  await expect(paywall.getByRole('alert')).toHaveText('The price has been updated. Check it and press Continue again.');
  // The new price, from a fresh policy, on the plan and on the button.
  await expect(paywall.getByRole('radio', { name: /Yearly/ })).toContainText('$19.99 / year');
  await expect(continueButton).toContainText('$19.99 / year');
  expect(state.checkouts).toHaveLength(1);
  expect(context.pages().some((p) => p.url().includes('/checkout/'))).toBe(false);

  // Pressed again, at the price on screen: Checkout opens. (Its tab, made by
  // the extension, starts loading before the routes reach it, so what it shows
  // is not the point; that it was asked for and the paywall made way is.)
  const tab = context.waitForEvent('page');
  await continueButton.click();
  await tab;
  await expect(paywall).toBeHidden();
  await expect(page.getByText('Checkout is open in a new tab.', { exact: false })).toBeVisible();
  expect(state.checkouts).toHaveLength(2);
});

test('asking for a lost key by email is answered where the form was, with nothing left to press again', async ({ context, extensionId }) => {
  const state: MockState = { freeLimit: 1, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  // The popup's own size: the form opens below everything else on the screen.
  await page.setViewportSize({ width: 400, height: 600 });
  await syncNow(page);
  await addAccountByHand(page, 'only@example.com', otherSecret(5));

  const { paywall } = await addOverLimit(page, 'more@example.com', otherSecret(6));
  await paywall.getByRole('button', { name: 'Restore a purchase' }).click();
  await paywall.getByRole('textbox', { name: 'Restore a purchase' }).fill('buyer@example.com');
  await paywall.getByRole('button', { name: 'Send' }).click();

  // It used to be printed above the form, off screen in a popup, and the
  // button stayed: it looked as if nothing had happened, so it was pressed again.
  const sent = paywall.getByRole('status');
  await expect(sent).toContainText('If that email bought Pro, the key is on its way.');
  await expect(sent).toContainText('buyer@example.com');
  await expect(sent).toBeInViewport({ ratio: 0.95 });
  await expect(paywall.getByRole('button', { name: 'Send' })).toHaveCount(0);
  expect(state.recovers).toEqual(['buyer@example.com']);
});

test('dollar prices that Checkout will convert carry no note, like exact ones (owner, 2026-10-04)', async ({ context, extensionId }) => {
  for (const approx of [true, false]) {
    const state: MockState = { freeLimit: 1, approx, licensed: new Set(), syncs: [] };
    await context.unrouteAll({ behavior: 'ignoreErrors' });
    await context.route(/^https?:\/\//, (route) => route.abort());
    await mockBilling(context, state);
    const page = await openPage(context, extensionId, 'popup.html');
    await page.evaluate(() => chrome.storage.local.remove(['billingPolicy', 'billingLastSync']));
    await syncNow(page);
    if ((await cards(page).count()) === 0) await addAccountByHand(page, 'only@example.com', otherSecret(20));
    const { paywall } = await addOverLimit(page, `more-${approx}@example.com`, otherSecret(approx ? 21 : 22));
    await expect(paywall.getByRole('radio', { name: /Yearly/ })).toContainText('$14.99');
    await expect(paywall.getByText(/US dollars|your own currency/)).toHaveCount(0);
    await page.close();
  }
});

test('with no limit in the policy, there is no paywall at all', async ({ context, extensionId }) => {
  const state: MockState = { freeLimit: null, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  for (let i = 1; i <= 4; i++) await addAccountByHand(page, `u${i}@example.com`, otherSecret(10 + i));
  await expect(cards(page)).toHaveCount(4);
});

test('cloud backup: turning it on asks for the code back, sends a copy we cannot read, and restores it', async ({ context, extensionId }) => {
  const state: MockState = { freeLimit: null, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);

  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  const iid = await page.evaluate(async () => ((await chrome.storage.local.get('billingInstall')).billingInstall as { id: string }).id);
  state.licensed.add(iid);
  await page.evaluate(() => chrome.storage.local.remove('billingLastSync'));
  await page.reload();
  await expect.poll(() => page.evaluate(async () => !!(await chrome.storage.local.get('billingEntitlement')).billingEntitlement)).toBe(true);

  await addAccountByHand(page, 'backed-up@example.com', otherSecret(4));
  await openSettings(page, 'Backup');

  const row = page.getByText('Cloud backup', { exact: true });
  await expect(row).toBeVisible();
  await page.getByRole('button', { name: 'Turn on cloud backup' }).click();

  const dialog = page.getByRole('dialog', { name: 'Your backup recovery code' });
  await expect(dialog).toBeVisible();
  // The code is read from storage after the window opens: wait for it, not just for the window.
  await expect(dialog.locator('code')).toHaveText(/^\s*[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}\s*$/);
  const code = (await dialog.locator('code').innerText()).trim();

  // Typed wrong, nothing is turned on and nothing is sent.
  await dialog.getByRole('textbox').fill('AAAAA-AAAAA-AAAAA-AAAAA');
  await dialog.getByRole('button', { name: 'Turn on cloud backup' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('That does not match the code above.');
  expect(state.backups ?? []).toHaveLength(0);

  await dialog.getByRole('textbox').fill(code.toLowerCase());
  await dialog.getByRole('button', { name: 'Turn on cloud backup' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('On · synced today')).toBeVisible();
  await expect(page.getByText(/^Today, .+ · this browser$/)).toBeVisible();

  // The server got one copy, and nothing in it it could read.
  expect(state.backups).toHaveLength(1);
  const sent = JSON.stringify(state.backups);
  expect(sent).not.toContain('backed-up@example.com');
  expect(sent).not.toContain(otherSecret(4));
  expect(sent).not.toContain(code.replace(/-/g, ''));

  // Lose the account here, then put it back from the cloud.
  await page.getByRole('button', { name: 'Settings' }).click();
  await deleteByHand(page, 'backed-up@example.com');
  await expect(cards(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByText(/^Today, .+ · this browser$/).locator('xpath=ancestor::li').getByRole('button', { name: 'Restore' }).click();
  await page.getByRole('button', { name: 'Restore' }).last().click();
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByText('backed-up@example.com')).toBeVisible();
});

test('cloud backup without Pro: every install sees "Turn on", and it opens the paywall about the backup — not where nothing can be bought', async ({ context, extensionId }) => {
  const state: MockState = { freeLimit: null, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);

  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  await page.getByRole('button', { name: 'Settings' }).click();
  // No limit and Pro not offered in Settings — an install from before the paywall, say.
  await expect(page.getByRole('region', { name: 'Pro' })).toHaveCount(0);
  await settingsTab(page, 'Backup');
  await page.getByRole('button', { name: 'Turn on cloud backup' }).click();

  const paywall = page.getByRole('dialog', { name: 'Keep your codes, even if you lose this computer' });
  await expect(paywall).toBeVisible();
  await expect(paywall.getByText('Pro keeps an encrypted copy of your accounts in the cloud', { exact: false })).toBeVisible();
  await expect(paywall.getByText(/account limit/)).toHaveCount(0);

  // Where no one can pay, the server offers no plans, and there is no row to press.
  state.noPlans = true;
  await page.keyboard.press('Escape');
  await page.evaluate(() => chrome.storage.local.remove(['billingLastSync', 'billingPolicy']));
  await syncNow(page);
  await openSettings(page, 'Backup');
  await expect(page.getByText('Backup & Restore')).toBeVisible();
  // Restoring with a license key stays: getting copies back never depends on buying.
  await expect(page.getByRole('button', { name: 'Restore from cloud backup with your license key' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Turn on cloud backup' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Cloud backup' })).toHaveCount(0);
});

test('the cloud backup banner over Settings counts its views, opens the backup paywall, and once closed stays closed', async ({ context, extensionId, serviceWorker }) => {
  const state: MockState = { freeLimit: null, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);

  const page = await openPage(context, extensionId, 'popup.html');
  // Offered only to someone with accounts to back up (ServerBanner's hasAccounts).
  await addAccountByHand(page, 'first@example.com', otherSecret(1));
  await syncNow(page);
  await page.getByRole('button', { name: 'Settings' }).click();
  const banner = page.getByRole('region', { name: 'Cloud backup' });
  await expect(banner).toBeVisible();
  await banner.getByRole('button', { name: /Keep your codes, even if you lose this computer/ }).click();

  const paywall = page.getByRole('dialog', { name: 'Keep your codes, even if you lose this computer' });
  await expect(paywall).toBeVisible();
  await expect(paywall.getByText(/account limit/)).toHaveCount(0);
  await page.keyboard.press('Escape');

  const seen = async () => {
    const queued = (await serviceWorker.evaluate(async () => (await chrome.storage.local.get('billingEvents')).billingEvents ?? [])) as Array<{ n: string; p?: Record<string, unknown> }>;
    const sent = state.syncs.flatMap((s) => (Array.isArray(s.events) ? (s.events as Array<{ n: string; p?: Record<string, unknown> }>) : []));
    return [...queued, ...sent];
  };
  await expect.poll(async () => (await seen()).filter((e) => e.n === 'banner_view' && e.p?.id === 'backup').length).toBe(1);
  await expect.poll(async () => (await seen()).some((e) => e.n === 'paywall_view' && e.p?.trigger === 'backup_banner')).toBe(true);

  // Every Settings opening it shows in is a view of its own.
  await page.reload();
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(banner).toBeVisible();
  await expect.poll(async () => (await seen()).filter((e) => e.n === 'banner_view' && e.p?.id === 'backup').length).toBe(2);

  await banner.getByRole('button', { name: 'Close' }).click();
  await expect(banner).toHaveCount(0);
  await expect.poll(async () => (await seen()).some((e) => e.n === 'banner_close' && e.p?.id === 'backup')).toBe(true);
  await page.reload();
  await openSettings(page, 'Backup');
  await expect(page.getByText('Backup & Restore')).toBeVisible();
  await expect(banner).toHaveCount(0);
  // The row's own "Turn on" stays.
  await expect(page.getByRole('button', { name: 'Turn on cloud backup' })).toBeVisible();
});

test('the backup banner with its own paywall words, and the rating line the server sends under the title', async ({ context, extensionId }) => {
  const state: MockState = {
    freeLimit: null,
    licensed: new Set(),
    syncs: [],
    social: '4.8 · 200,000+ users',
    banner: {
      id: 'backup',
      action: 'backup',
      place: 'settings',
      text: {
        lang: 'en',
        eyebrow: 'Cloud backup',
        title: 'Keep your codes, even if you lose this computer',
        cta: 'Turn on',
        paywall_title: "Don't lose access to your accounts",
        paywall_body: "If this computer breaks, gets lost or Chrome is reinstalled, your codes go with it. We'll keep a copy for you and put them back on any new computer. Only you can open it.",
      },
    },
  };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await addAccountByHand(page, 'first@example.com', otherSecret(1));
  await syncNow(page);
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('region', { name: 'Cloud backup' }).getByRole('button', { name: /Keep your codes/ }).click();

  const paywall = page.getByRole('dialog', { name: "Don't lose access to your accounts" });
  await expect(paywall).toBeVisible();
  await expect(paywall.getByText('4.8')).toBeVisible();
  await expect(paywall.getByText('200,000+ users')).toBeVisible();
  await expect(paywall.getByText('Secure payment by Stripe · Cancel anytime')).toBeVisible();
  if (process.env.PAYWALL_SHOTS) {
    await page.screenshot({ path: `${process.env.PAYWALL_SHOTS}/backup-plain-en.png` });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({ path: `${process.env.PAYWALL_SHOTS}/backup-plain-en-dark.png` });
    await page.emulateMedia({ colorScheme: 'light' });
  }

});

test('a server banner over the accounts: in its place, its own paywall, its id through to Checkout; closing it leaves the next one', async ({ context, extensionId, serviceWorker }) => {
  const state: MockState = {
    freeLimit: 5,
    licensed: new Set(),
    syncs: [],
    banner: {
      id: 'pro-1',
      action: 'paywall',
      place: 'accounts',
      text: { lang: 'en', eyebrow: 'Pro', title: 'Every account you protect, with no limit', cta: 'See plans', paywall_title: 'Unlimited accounts', paywall_body: 'Pro removes the account limit and keeps an encrypted copy in the cloud.' },
    },
  };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  for (let i = 1; i <= 2; i++) await addAccountByHand(page, `u${i}@example.com`, otherSecret(20 + i));
  // The password offer goes first (one ask at a time over the codes).
  await page.getByRole('button', { name: 'Not now' }).click();

  const banner = page.getByRole('region', { name: 'Pro' }).filter({ hasText: 'Every account you protect' });
  await expect(banner).toBeVisible();
  // Over the list: above the first account, inside the list's own column.
  const [bannerBox, cardBox] = [await banner.boundingBox(), await cards(page).first().boundingBox()];
  expect(bannerBox && cardBox && bannerBox.y + bannerBox.height <= cardBox.y).toBe(true);
  if (process.env.BANNER_SHOTS) {
    await page.screenshot({ path: `${process.env.BANNER_SHOTS}/accounts-light.png` });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({ path: `${process.env.BANNER_SHOTS}/accounts-dark.png` });
    await page.emulateMedia({ colorScheme: 'light' });
  }

  // Not in Settings: it names the accounts, and it replaces the backup banner there.
  await openSettings(page, 'Backup');
  await expect(page.getByText('Backup & Restore')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Pro' }).filter({ hasText: 'Every account you protect' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Cloud backup' })).toHaveCount(0);
  await page.reload();

  const seen = async () => {
    const queued = (await serviceWorker.evaluate(async () => (await chrome.storage.local.get('billingEvents')).billingEvents ?? [])) as Array<{ n: string; p?: Record<string, unknown> }>;
    const sent = state.syncs.flatMap((s) => (Array.isArray(s.events) ? (s.events as Array<{ n: string; p?: Record<string, unknown> }>) : []));
    return [...queued, ...sent];
  };
  await expect(page.getByRole('region', { name: 'Pro' }).filter({ hasText: 'Every account you protect' })).toBeVisible();
  await pastClickGuard(page);
  await page.getByRole('region', { name: 'Pro' }).filter({ hasText: 'Every account you protect' }).getByRole('button', { name: /Every account you protect/ }).click();
  const paywall = page.getByRole('dialog', { name: 'Unlimited accounts' });
  await expect(paywall).toBeVisible();
  await expect.poll(async () => (await seen()).some((e) => e.n === 'banner_view' && e.p?.id === 'pro-1' && e.p?.place === 'accounts')).toBe(true);
  await expect.poll(async () => (await seen()).some((e) => e.n === 'banner_click' && e.p?.id === 'pro-1')).toBe(true);
  await expect.poll(async () => (await seen()).some((e) => e.n === 'paywall_view' && e.p?.trigger === 'banner' && e.p?.banner === 'pro-1')).toBe(true);
  await paywall.getByRole('button', { name: 'Continue' }).click();
  await expect.poll(() => state.checkouts?.[0]).toMatchObject({ trigger: 'banner', banner: 'pro-1' });

  // While that purchase is pending, nothing is sold again.
  const again = await openPage(context, extensionId, 'popup.html');
  await expect(cards(again)).toHaveCount(2);
  await expect(again.getByRole('region', { name: 'Pro' }).filter({ hasText: 'Every account you protect' })).toHaveCount(0);
  // Abandoned: closed, that id is gone for good, and the next banner the server sets still shows.
  await again.evaluate(() => chrome.storage.local.remove('billingPendingCheckout'));
  await again.reload();
  await expect(again.getByRole('region', { name: 'Pro' }).filter({ hasText: 'Every account you protect' })).toBeVisible();
  await pastClickGuard(again);
  await again.getByRole('region', { name: 'Pro' }).filter({ hasText: 'Every account you protect' }).getByRole('button', { name: 'Close' }).click();
  await expect(again.getByRole('region', { name: 'Pro' }).filter({ hasText: 'Every account you protect' })).toHaveCount(0);
  await again.reload();
  await expect(cards(again)).toHaveCount(2);
  await expect(again.getByRole('region', { name: 'Pro' }).filter({ hasText: 'Every account you protect' })).toHaveCount(0);

  state.banner = { id: 'pm-1', action: 'url', place: 'settings', url: 'https://www.authenticator.sh/password-manager', text: { lang: 'en', title: 'Passwords too, in the same place', cta: 'Have a look' } };
  await again.evaluate(() => chrome.storage.local.remove('billingLastSync'));
  await again.reload();
  await again.getByRole('button', { name: 'Settings' }).click();
  const next = again.getByRole('region', { name: 'Passwords too, in the same place' });
  await expect(next).toBeVisible({ timeout: 20_000 });
  if (process.env.BANNER_SHOTS) await again.screenshot({ path: `${process.env.BANNER_SHOTS}/settings-url.png` });
});

test('the iPhone banner: over the accounts and, after backup, in Settings; opens Add to phone; gone once the accounts are moved', async ({ context, extensionId, serviceWorker }) => {
  const iphone = { lang: 'en', eyebrow: 'New: iPhone app', title: 'If you lose this computer, your codes stay on your iPhone', cta: 'Put them on iPhone' };
  const state: MockState = {
    freeLimit: 5,
    licensed: new Set(),
    syncs: [],
    banner: [
      { id: 'backup', action: 'backup', place: 'settings', text: null },
      { id: 'iphone', action: 'phone', place: 'accounts', text: iphone },
      { id: 'iphone', action: 'phone', place: 'settings', text: iphone },
    ],
  };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  // Nothing to move yet, nothing to ask.
  await expect(page.getByRole('region', { name: 'New: iPhone app' })).toHaveCount(0);
  for (let i = 1; i <= 2; i++) await addAccountByHand(page, `u${i}@example.com`, otherSecret(40 + i));

  // One ask at a time over the codes: the password offer first, the banner once it is put off.
  const banner = page.getByRole('region', { name: 'New: iPhone app' });
  await expect(page.getByRole('button', { name: 'Set a password' })).toBeVisible();
  await expect(banner).toHaveCount(0);
  await page.getByRole('button', { name: 'Not now' }).click();
  await expect(banner).toBeVisible();
  const [bannerBox, cardBox] = [await banner.boundingBox(), await cards(page).first().boundingBox()];
  expect(bannerBox && cardBox && bannerBox.y + bannerBox.height <= cardBox.y).toBe(true);
  if (process.env.BANNER_SHOTS) {
    await page.screenshot({ path: `${process.env.BANNER_SHOTS}/iphone-accounts-light.png` });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({ path: `${process.env.BANNER_SHOTS}/iphone-accounts-dark.png` });
    await page.emulateMedia({ colorScheme: 'light' });
  }

  // In Settings the backup banner comes first, so that is the one there.
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByRole('region', { name: 'Cloud backup' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'New: iPhone app' })).toHaveCount(0);
  // Backup closed: the iPhone banner takes its place.
  await page.getByRole('region', { name: 'Cloud backup' }).getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('region', { name: 'New: iPhone app' })).toBeVisible();
  if (process.env.BANNER_SHOTS) await page.screenshot({ path: `${process.env.BANNER_SHOTS}/iphone-settings.png` });
  // Whether the banner was already there when the first code appeared.
  await page.addInitScript(() => {
    const seen = new MutationObserver(() => {
      if (!document.querySelector('[data-testid="account-card"]')) return;
      (window as unknown as { bannerWithList?: boolean }).bannerWithList = !!document.querySelector('section[aria-label="New: iPhone app"]');
      seen.disconnect();
    });
    seen.observe(document, { childList: true, subtree: true });
  });
  await page.reload();

  const seen = async () => {
    const queued = (await serviceWorker.evaluate(async () => (await chrome.storage.local.get('billingEvents')).billingEvents ?? [])) as Array<{ n: string; p?: Record<string, unknown> }>;
    const sent = state.syncs.flatMap((s) => (Array.isArray(s.events) ? (s.events as Array<{ n: string; p?: Record<string, unknown> }>) : []));
    return [...queued, ...sent];
  };
  // In the same frame as the first code, not a moment later pushing the codes down.
  await expect(cards(page)).toHaveCount(2);
  expect(await page.evaluate(() => (window as unknown as { bannerWithList?: boolean }).bannerWithList)).toBe(true);
  // A click in its first second was meant for the list: nothing opens, nothing counts.
  await page.getByRole('region', { name: 'New: iPhone app' }).getByRole('button', { name: /your codes stay on your iPhone/ }).click();
  const transfer = page.getByRole('dialog', { name: 'Add to phone' });
  await expect(transfer).toHaveCount(0);
  expect((await seen()).some((e) => e.n === 'banner_click' && e.p?.id === 'iphone')).toBe(false);
  await pastClickGuard(page);
  await page.getByRole('region', { name: 'New: iPhone app' }).getByRole('button', { name: /your codes stay on your iPhone/ }).click();
  await expect(transfer).toBeVisible();
  await expect.poll(async () => (await seen()).some((e) => e.n === 'banner_click' && e.p?.id === 'iphone' && e.p?.action === 'phone' && e.p?.place === 'accounts')).toBe(true);
  if (process.env.BANNER_SHOTS) await page.screenshot({ path: `${process.env.BANNER_SHOTS}/iphone-transfer.png` });
  // Looked, went back: it still asks.
  await transfer.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('region', { name: 'New: iPhone app' })).toBeVisible();

  // Moved: it asks no more, here or in Settings.
  await page.getByRole('region', { name: 'New: iPhone app' }).getByRole('button', { name: /your codes stay on your iPhone/ }).click();
  await page.getByRole('dialog', { name: 'Add to phone' }).getByRole('button', { name: 'Show QR codes' }).click();
  await page.getByRole('dialog', { name: 'Add to phone' }).getByRole('button', { name: 'Done' }).click();
  await page.getByRole('dialog', { name: 'Add to phone' }).getByRole('button', { name: 'Close' }).last().click();
  await expect(page.getByRole('region', { name: 'New: iPhone app' })).toHaveCount(0);
  await page.reload();
  await expect(cards(page)).toHaveCount(2);
  await expect(page.getByRole('region', { name: 'New: iPhone app' })).toHaveCount(0);
  await openSettings(page, 'Backup');
  await expect(page.getByText('Backup & Restore')).toBeVisible();
  await expect(page.getByRole('region', { name: 'New: iPhone app' })).toHaveCount(0);
});

test('the bell: what the server sends, a red dot while unread, read once opened, each row its own action, closed for good', async ({ context, extensionId, serviceWorker }) => {
  const state: MockState = {
    freeLimit: 5,
    licensed: new Set(),
    syncs: [],
    banner: null,
    notices: [
      { id: 'news-1', action: 'none', text: { lang: 'en', title: 'Groups are here', body: 'Sort your accounts into groups: work, personal, games.' } },
      { id: 'vault-n', action: 'vault' },
      {
        id: 'pro-n',
        action: 'paywall',
        text: { lang: 'en', title: 'No limit on accounts', body: 'Pro removes the free limit and backs your codes up.', cta: 'See plans', paywall_title: 'Unlimited accounts', paywall_body: 'Pro removes the account limit.' },
      },
    ],
  };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  // Whoever the server sends them to, a new install too.
  const bell = page.getByRole('button', { name: /^Notifications/ });
  await expect(bell).toHaveAccessibleName('Notifications (New: 3)');
  await addAccountByHand(page, 'bell@example.com', otherSecret(40));
  await expect(bell).toHaveAccessibleName('Notifications (New: 3)');
  if (process.env.BANNER_SHOTS) {
    await page.setViewportSize({ width: 400, height: 600 });
    await page.screenshot({ path: `${process.env.BANNER_SHOTS}/bell-dot.png`, clip: { x: 0, y: 0, width: 400, height: 140 } });
  }
  const seen = async () => {
    const queued = (await serviceWorker.evaluate(async () => (await chrome.storage.local.get('billingEvents')).billingEvents ?? [])) as Array<{ n: string; p?: Record<string, unknown> }>;
    const sent = state.syncs.flatMap((s) => (Array.isArray(s.events) ? (s.events as Array<{ n: string; p?: Record<string, unknown> }>) : []));
    return [...queued, ...sent];
  };

  await bell.click();
  const panel = page.getByRole('region', { name: 'Notifications' });
  await expect(panel.getByRole('listitem')).toHaveCount(3);
  await expect(panel.getByRole('listitem').nth(1)).toContainText('Protect your codes with a password');
  await expect(panel.getByRole('img', { name: 'New' })).toHaveCount(3);
  // The dot on the bell is out as soon as it opens; the rows keep theirs until it closes.
  await expect(bell).toHaveAccessibleName('Notifications');
  await expect.poll(async () => (await seen()).some((e) => e.n === 'bell_open' && e.p?.unread === 3 && e.p?.total === 3)).toBe(true);
  await expect.poll(async () => (await seen()).filter((e) => e.n === 'banner_view' && e.p?.place === 'bell').length).toBe(3);
  if (process.env.BANNER_SHOTS) {
    await page.screenshot({ path: `${process.env.BANNER_SHOTS}/bell-light.png` });
    for (const lang of ['en', 'ru', 'tr']) {
      await page.evaluate(async (l) => {
        localStorage.setItem('popupSize', 'small');
        await chrome.storage.local.set({ popupSize: 'small', language: l });
      }, lang);
      await page.reload();
      await page.getByRole('button', { name: /^Notifications|^Уведомления|^Bildirimler/ }).click();
      await page.screenshot({ path: `${process.env.BANNER_SHOTS}/bell-320-${lang}.png`, clip: { x: 0, y: 0, width: 400, height: 500 } });
    }
    await page.evaluate(async () => {
      localStorage.setItem('popupSize', 'medium');
      await chrome.storage.local.set({ popupSize: 'medium', language: 'en' });
    });
    await page.reload();
    await bell.click();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await bell.click();
    await page.screenshot({ path: `${process.env.BANNER_SHOTS}/bell-dark.png` });
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await bell.click();
  }
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(bell).toBeFocused();

  // Read on this browser for good: another popup has no dot either.
  await page.reload();
  await expect(cards(page)).toHaveCount(1);
  await expect(page.getByRole('button', { name: /^Notifications/ })).toHaveAccessibleName('Notifications');
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('img', { name: 'New' })).toHaveCount(0);

  // A row's button: the paywall with its own words and its id, as a banner's.
  await page.getByRole('region', { name: 'Notifications' }).getByRole('button', { name: 'See plans' }).click();
  const paywall = page.getByRole('dialog', { name: 'Unlimited accounts' });
  await expect(paywall).toBeVisible();
  await expect.poll(async () => (await seen()).some((e) => e.n === 'banner_click' && e.p?.id === 'pro-n' && e.p?.place === 'bell')).toBe(true);
  await expect.poll(async () => (await seen()).some((e) => e.n === 'paywall_view' && e.p?.trigger === 'banner' && e.p?.banner === 'pro-n')).toBe(true);
  await page.keyboard.press('Escape');
  await expect(paywall).toHaveCount(0);

  // Closed: gone, and stays gone.
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await page.getByRole('region', { name: 'Notifications' }).getByRole('listitem').filter({ hasText: 'Groups are here' }).getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('listitem')).toHaveCount(2);
  await expect.poll(async () => (await seen()).some((e) => e.n === 'banner_close' && e.p?.id === 'news-1' && e.p?.place === 'bell')).toBe(true);

  // A notification with a new id lights the dot again.
  state.notices = [{ id: 'news-2', action: 'none', text: { lang: 'en', title: 'Faster scanning', body: 'QR codes are read sooner now.' } }, ...(state.notices as unknown[])];
  await page.evaluate(() => chrome.storage.local.remove('billingLastSync'));
  await page.reload();
  await expect(page.getByRole('button', { name: /^Notifications/ })).toHaveAccessibleName('Notifications (New: 1)', { timeout: 20_000 });
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('listitem')).toHaveCount(3);
  await expect(page.getByRole('region', { name: 'Notifications' }).getByRole('listitem').first()).toContainText('Faster scanning');
});

test('a new profile restored with the license key gets the accounts, and Pro with them', async ({ context, extensionId }) => {
  const state: MockState = { freeLimit: null, licensed: new Set(), syncs: [] };
  await mockBilling(context, state);

  // The first browser: Pro, one account, cloud backup on.
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  const iid = await page.evaluate(async () => ((await chrome.storage.local.get('billingInstall')).billingInstall as { id: string }).id);
  state.licensed.add(iid);
  await page.evaluate(() => chrome.storage.local.remove('billingLastSync'));
  await page.reload();
  await expect.poll(() => page.evaluate(async () => !!(await chrome.storage.local.get('billingEntitlement')).billingEntitlement)).toBe(true);
  await addAccountByHand(page, 'carried@example.com', otherSecret(6));
  await openSettings(page, 'Backup');
  await page.getByRole('button', { name: 'Turn on cloud backup' }).click();
  const dialog = page.getByRole('dialog', { name: 'Your backup recovery code' });
  await expect(dialog.locator('code')).toHaveText(/^[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  const code = (await dialog.locator('code').innerText()).trim();
  await dialog.getByRole('textbox').fill(code);
  await dialog.getByRole('button', { name: 'Turn on cloud backup' }).click();
  await expect(dialog).toBeHidden();
  expect(state.backups).toHaveLength(1);

  // A new profile: nothing of the first one is here — no install, no license, no accounts, no code.
  await page.evaluate(async () => {
    await chrome.storage.local.clear();
    await chrome.storage.sync.clear();
  });
  await page.reload();
  await syncNow(page);
  await expect(cards(page)).toHaveCount(0);
  expect(await page.evaluate(async () => !!(await chrome.storage.local.get('billingEntitlement')).billingEntitlement)).toBe(false);

  await openSettings(page, 'Backup');
  await page.getByRole('button', { name: 'Restore from cloud backup with your license key' }).click();
  await page.getByRole('textbox', { name: 'I have a license key' }).fill(GOOD_KEY);
  await page.getByRole('textbox', { name: 'Backup recovery code' }).fill(code);
  await page.getByRole('button', { name: 'Find copies' }).click();
  await page.getByText(/^Today, .+ · another browser$/).locator('xpath=ancestor::li').getByRole('button', { name: 'Restore' }).click();
  await page.getByRole('button', { name: 'Restore' }).last().click();

  // The accounts, and the license typed to find them: Pro is on here too, and this browser keeps the code.
  await expect.poll(() => page.evaluate(async () => !!(await chrome.storage.local.get('billingEntitlement')).billingEntitlement)).toBe(true);
  await expect.poll(() => page.evaluate(async () => !!(await chrome.storage.local.get('cloudBackupCode')).cloudBackupCode)).toBe(true);
  await page.getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByText('carried@example.com')).toBeVisible();
});

// Audit 2026-11-25. The list went up with the banner over it, and the backup
// reminder — decided a few milliseconds later — took the banner down again:
// a flash, the codes jumping twice, and a banner_view nobody could have seen.
test('the banner over the accounts never flashes up under a backup reminder that is due', async ({ context, extensionId }) => {
  const iphone = { lang: 'en', eyebrow: 'New: iPhone app', title: 'If you lose this computer, your codes stay on your iPhone', cta: 'Put them on iPhone' };
  const state: MockState = { freeLimit: 5, licensed: new Set(), syncs: [], banner: [{ id: 'iphone', action: 'phone', place: 'accounts', text: iphone }] };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  for (let i = 1; i <= 2; i++) await addAccountByHand(page, `u${i}@example.com`, otherSecret(40 + i));
  await page.getByRole('button', { name: 'Not now' }).click();
  await addAccountByHand(page, 'u3@example.com', otherSecret(43));
  await expect(page.getByText('Back up your accounts')).toBeVisible();

  await page.addInitScript(() => {
    const w = window as unknown as { bannerEverShown?: boolean; log?: string[] };
    w.bannerEverShown = false;
    w.log = [];
    const t0 = performance.now();
    new MutationObserver(() => {
      const b = !!document.querySelector('section[aria-label="New: iPhone app"]');
      const r = !!document.evaluate("//*[contains(text(),'Back up your accounts')]", document, null, 9, null).singleNodeValue;
      const c = document.querySelectorAll('[data-testid="account-card"]').length;
      const line = `banner=${b} reminder=${r} cards=${c}`;
      if (w.log![w.log!.length - 1]?.split(' @')[0] !== line) w.log!.push(`${line} @${Math.round(performance.now() - t0)}`);
      if (b) w.bannerEverShown = true;
    }).observe(document, { childList: true, subtree: true });
  });
  const views = async () =>
    ((await page.evaluate(async () => (await chrome.storage.local.get('billingEvents')).billingEvents ?? [])) as Array<{ n: string }>).filter(
      (e) => e.n === 'banner_view'
    ).length;
  for (let run = 0; run < 4; run++) {
    const before = await views();
    await page.reload();
    await expect(cards(page)).toHaveCount(3);
    await expect(page.getByText('Back up your accounts')).toBeVisible();
    await page.waitForTimeout(300);
    const log = await page.evaluate(() => (window as unknown as { log?: string[] }).log ?? []);
    expect(await page.evaluate(() => (window as unknown as { bannerEverShown?: boolean }).bannerEverShown), log.join(' | ')).toBe(false);
    expect(await views()).toBe(before);
  }
});

// Audit 2026-11-25: "Add to phone" opened from the banner was not counted as an
// overlay, so keys typed in it went to the hidden search box behind it.
test('keys typed in Add to phone from the banner stay in the dialog', async ({ context, extensionId }) => {
  const iphone = { lang: 'en', eyebrow: 'New: iPhone app', title: 'If you lose this computer, your codes stay on your iPhone', cta: 'Put them on iPhone' };
  const state: MockState = { freeLimit: 5, licensed: new Set(), syncs: [], banner: [{ id: 'iphone', action: 'phone', place: 'accounts', text: iphone }] };
  await mockBilling(context, state);
  const page = await openPage(context, extensionId, 'popup.html');
  await syncNow(page);
  for (let i = 1; i <= 2; i++) await addAccountByHand(page, `u${i}@example.com`, otherSecret(40 + i));
  await page.getByRole('button', { name: 'Not now' }).click();
  const banner = page.getByRole('region', { name: 'New: iPhone app' });
  await expect(banner).toBeVisible();
  await pastClickGuard(page);
  await banner.getByRole('button', { name: /your codes stay on your iPhone/ }).click();
  const transfer = page.getByRole('dialog', { name: 'Add to phone' });
  await expect(transfer).toBeVisible();
  await transfer.getByRole('button', { name: 'Back' }).focus();
  await page.keyboard.type('gm');
  await transfer.getByRole('button', { name: 'Back' }).click();
  await expect(transfer).toHaveCount(0);
  await expect(cards(page)).toHaveCount(2);
});
