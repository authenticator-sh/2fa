// The free trial of cloud backup (billing/backup-trial.ts): offered after an
// account is added to an install the server offers it to, turned on with one
// button, a license that is not Pro, and what is said once it is over.
//
// The server here plays its side of the contract (server lib/backup-trial.ts
// and lib/backup.ts): /v1/backup/trial issues a signed trial entitlement and a
// key, uploads are taken from the install holding it.

import { readFileSync } from 'node:fs';
import { areas, check, resetState, scenario, USER_ADD } from './harness';

const KEY = JSON.parse(readFileSync(new URL('./fixtures/billing-test-key.json', import.meta.url), 'utf8'));
const DAY = 86_400_000;
const TRIAL_KEY = '2FA-TRIAL-ABCDE-FGHJK-MNPQR';

const b64url = (bytes: Uint8Array | string): string =>
  Buffer.from(typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

let privateKey: CryptoKey | null = null;
async function sign(payload: Record<string, unknown>): Promise<string> {
  privateKey ??= await crypto.subtle.importKey('jwk', KEY.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const h = b64url(JSON.stringify({ alg: 'ES256', kid: KEY.kid, typ: 'JWT' }));
  const p = b64url(JSON.stringify(payload));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64url(sig)}`;
}

const now = () => Math.floor(Date.now() / 1000);

const part = (title: string) => ({ title, body: `${title} body until {date}`, points: [{ icon: 'refresh', text: 'Automatic' }] });
const TRIAL_WORDS = {
  offer: {
    ...part('Keep your codes safe in the cloud'),
    cta: 'Turn on for free',
    later: 'Not now',
    note: 'Free for 30 days, no card needed',
    done_title: 'Cloud backup is on',
    done_body: 'Free until {date}',
    done_cta: 'Done',
    code: 'Show recovery code',
    code_hint: 'Kept in this browser',
  },
  keep: part('Keep cloud backup'),
  lapsed: { ...part('Cloud backup is off'), unprotected: 'Not in the copy:' },
  ui: { ending: 'Ends {date}', ending_cta: 'Keep', until: 'free until {date}', keep: 'Keep it', off: 'Off since {date}', again: 'Turn on again' },
};

function policyPayload(iid: string, trialDays: number, words: unknown = TRIAL_WORDS) {
  const backup = part('Back up');
  return {
    typ: 'policy',
    v: 1,
    pid: `pol_trial_${trialDays}`,
    sub: iid,
    iat: now(),
    free_limit: 5,
    warn_at: 4,
    paywall: {
      copy: 'default',
      plans: ['pro_year'],
      default_plan: 'pro_year',
      trial_days: 0,
      promo_codes: false,
      content: { lang: 'en', limit: part('Limit'), backup, social: null, legal: 'Terms', ...(words ? { trial: words } : {}) },
    },
    prices: { pro_year: { kind: 'sub', interval: 'year', pass_days: null, amount: 1499, currency: 'usd', exp: 2, approx: false } },
    ui: { pro_in_settings: false, import_partial: true },
    exps: [],
    ...(trialDays > 0 ? { backup_trial: trialDays } : {}),
  };
}

const entitlement = (iid: string, kind: string, until: number | null, features: string[], expSeconds = now() + 3600) =>
  sign({ typ: 'ent', v: 1, lid: kind === 'trial' ? 'lic_trial' : 'lic_pro', kind, features, until, key_hint: 'MNPQR', sub: iid, iat: now(), exp: expSeconds });

const account = (n: number, createdAt = n) => ({
  id: `acc${n}`,
  name: `person${n}@secret-mail.example`,
  issuer: `Issuer${n}`,
  secret: `JBSWY3DPEHPK3P${'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[n % 32]}${'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[Math.floor(n / 32) % 32]}`,
  algorithm: 'SHA1' as const,
  digits: 6,
  period: 30,
  createdAt,
});

/** The server: one trial per install, uploads from the install holding it. */
function fakeServer(until: number) {
  const holders = new Set<string>();
  const trials: string[] = [];
  const paths: string[] = [];
  let current: { kid: string; auth: string } | null = null;
  let copies = 0;
  let refuse: string | null = null;
  let loseUploadAnswers = 0;
  const handler = (async (url: string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body ?? '{}'));
    paths.push(path);
    const answer = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/v1/backup/trial') {
      if (refuse) return answer({ error: refuse }, 409);
      if (trials.includes(body.iid)) return answer({ error: 'trial_unavailable' }, 409);
      trials.push(body.iid);
      holders.add(body.iid);
      return answer({ entitlement: await entitlement(body.iid, 'trial', until, ['cloud_backup']), key: TRIAL_KEY, until });
    }
    if (!holders.has(body.iid)) return answer({ error: 'no_license' }, 404);
    if (path === '/v1/backup/delete') {
      const deleted = copies;
      copies = 0;
      current = null;
      return answer({ deleted });
    }
    if (path === '/v1/backup/list') return answer({ kid: current?.kid ?? null, backups: [] });
    if (path === '/v1/backup/upload') {
      if (!current) {
        if (!body.claim) return answer({ error: 'backup_off' }, 409);
        current = { kid: body.kid, auth: body.auth };
      }
      copies++;
      if (loseUploadAnswers > 0) {
        loseUploadAnswers--;
        throw new TypeError('Failed to fetch');
      }
      return answer({ id: `bkp_${copies}`, created_at: Date.now() });
    }
    return answer({ error: 'bad_request' }, 400);
  }) as typeof fetch;
  return {
    handler,
    holders,
    trials,
    paths,
    get copies() {
      return copies;
    },
    set refuse(code: string | null) {
      refuse = code;
    },
    /** The next `n` uploads land, and their answers are lost on the way. */
    loseUploadAnswers(n: number) {
      loseUploadAnswers = n;
    },
    get kid() {
      return current?.kid ?? null;
    },
  };
}

export async function run(): Promise<void> {
  const storage = await import('@/utils/storage');
  const state = await import('@/billing/state');
  const cloud = await import('@/billing/cloud-backup');
  const trial = await import('@/billing/backup-trial');
  const bridge = await import('@/billing/bridge');
  const gate = await import('@/billing/gate');
  const realFetch = globalThis.fetch;

  const setUp = async (days = 30) => {
    await resetState();
    const install = await state.ensureInstall({ reason: 'install' });
    const until = Date.now() + days * DAY;
    const server = fakeServer(until);
    globalThis.fetch = server.handler;
    await chrome.storage.local.set({ billingPolicy: await sign(policyPayload(install.id, days)) });
    return { install, server, until };
  };

  try {
    scenario('The words and the days come from the policy, and a trial is not Pro');
    {
      const { install } = await setUp();
      const policy = await state.readPolicy(install.id);
      check('the days', policy?.backup_trial === 30);
      check('the words, all of them', !!policy?.paywall.content?.trial?.offer.cta && policy.paywall.content.trial.lapsed.unprotected === 'Not in the copy:');
      await chrome.storage.local.set({ billingPolicy: await sign(policyPayload(install.id, 30, { ...TRIAL_WORDS, ui: { ...TRIAL_WORDS.ui, again: '' } })) });
      check('words missing one: none at all', (await state.readPolicy(install.id))?.paywall.content?.trial === null);
      // The recovery code question after "Got it": an older server has no
      // words for it, and the rest is shown without it.
      const ask = { ask: 'Written down?', ask_body: 'A new computer may ask', ask_yes: 'Yes', copy: 'Copy', copied: 'Copied' };
      await chrome.storage.local.set({ billingPolicy: await sign(policyPayload(install.id, 30)) });
      check('no question words: offer kept, ask null', (await state.readPolicy(install.id))?.paywall.content?.trial?.offer.ask === null);
      await chrome.storage.local.set({ billingPolicy: await sign(policyPayload(install.id, 30, { ...TRIAL_WORDS, offer: { ...TRIAL_WORDS.offer, ...ask } })) });
      check('with them: asked', (await state.readPolicy(install.id))?.paywall.content?.trial?.offer.ask?.yes === 'Yes');
      await chrome.storage.local.set({ billingPolicy: await sign(policyPayload(install.id, 30, { ...TRIAL_WORDS, offer: { ...TRIAL_WORDS.offer, ...ask, copied: '' } })) });
      check('one of them missing: not asked, offer kept', (await state.readPolicy(install.id))?.paywall.content?.trial?.offer.ask === null);
      await chrome.storage.local.set({ billingPolicy: await sign(policyPayload(install.id, 999)) });
      check('days past 90 are cut to 90', (await state.readPolicy(install.id))?.backup_trial === 90);
      await chrome.storage.local.set({ billingEntitlement: await entitlement(install.id, 'trial', Date.now() + DAY, ['cloud_backup']) });
      const held = await state.readEntitlement(install.id);
      check('a trial entitlement is read', held?.kind === 'trial');
      check('and is not Pro', !state.isPro(held) && state.isPro({ ...held!, kind: 'life' }));
    }

    scenario('An add\'s screen waits for the first open an hour on, and is spent only when shown');
    {
      await setUp();
      const H = trial.ASK_AFTER_ADD_MS;
      const opened: number[] = [];
      const stop = bridge.subscribeBackupOffer(request => {
        if (!request) return;
        opened.push(1);
        request.resolve('later');
      });
      const t0 = Date.now();
      check('no add, nothing due', !(await trial.addAskDue(t0 + 2 * H)));
      await trial.afterAccountsAdded(t0);
      check('not right after the add', !(await trial.addAskDue(t0 + 1000)));
      check('not half an hour on', !(await trial.addAskDue(t0 + H / 2)));
      check('an hour on: due', await trial.addAskDue(t0 + H));
      await trial.onOpenAfterTrial(() => false, t0 + H / 2);
      check('an open before the hour shows nothing', opened.length === 0);
      await trial.onOpenAfterTrial(() => true, t0 + H);
      check('the vault locked at that open: nothing shown, still due', opened.length === 0 && (await trial.addAskDue(t0 + H)));
      await trial.onOpenAfterTrial(() => false, t0 + H + 1000);
      check('the next open (or the unlock): shown once', opened.length === 1);
      check('and then spent', !(await trial.addAskDue(t0 + H + 2000)));
      await trial.afterAccountsAdded(t0 + 2 * H);
      await trial.afterAccountsAdded(t0 + 2 * H + 50 * 60_000);
      check('a later add moves it on', !(await trial.addAskDue(t0 + 3 * H + 1000)));
      await trial.onOpenAfterTrial(() => false, t0 + 4 * H);
      check('not due any more (spaced three days): nothing shown, the ask dropped', opened.length === 1 && !(await trial.addAskDue(t0 + 4 * H)));
      stop();
    }

    scenario('Offered after an add only where the server offers it, spaced and counted');
    {
      const { install } = await setUp();
      const t0 = Date.now();
      check('offered', await trial.offerDue(t0));
      await trial.markOfferShown(t0);
      check('not again the same day', !(await trial.offerDue(t0 + DAY)));
      check('again three days later', await trial.offerDue(t0 + 3 * DAY));
      await trial.markOfferShown(t0 + 3 * DAY);
      await trial.markOfferShown(t0 + 6 * DAY);
      check('never after three "Not now"', !(await trial.offerDue(t0 + 30 * DAY)));

      await setUp(0);
      check('a policy offering no days: no offer', !(await trial.offerDue()));
      const fresh = await setUp();
      await chrome.storage.local.set({ billingPolicy: await sign(policyPayload(fresh.install.id, 30, null)) });
      check('days without words: no offer', !(await trial.offerDue()));
      const pro = await setUp();
      await chrome.storage.local.set({ billingEntitlement: await entitlement(pro.install.id, 'life', null, ['unlimited_accounts', 'cloud_backup']) });
      check('Pro: no offer', !(await trial.offerDue()));
      await setUp();
      await chrome.storage.local.set({ billingPendingCheckout: { at: Date.now() } });
      check('a purchase on its way: no offer', !(await trial.offerDue()));
      void install;
    }

    scenario('"Turn on" pressed where a trial can be had: its free screen, not the price; counted, not spaced');
    {
      await setUp();
      const opened: string[] = [];
      const stop = bridge.subscribeBackupOffer(request => {
        if (!request) return;
        opened.push(request.from);
        request.resolve('later');
      });
      const t0 = Date.now();
      check('offerable', await trial.trialOfferable(t0));
      check('Settings: the free screen opens', (await trial.offerTrialOnTurnOn('settings', t0)) === 'later' && opened[0] === 'settings');
      check('pressed again the same day: shown again — the person asked', (await trial.offerTrialOnTurnOn('banner', t0 + 1000)) === 'later' && opened[1] === 'banner');
      check('but counted: the after-an-add screen keeps its distance', !(await trial.offerDue(t0 + DAY)));
      stop();

      await setUp(0);
      check('no trial in the policy: null, the caller opens the paywall', (await trial.offerTrialOnTurnOn('settings')) === null);
      const pro = await setUp();
      await chrome.storage.local.set({ billingEntitlement: await entitlement(pro.install.id, 'life', null, ['unlimited_accounts', 'cloud_backup']) });
      check('Pro: null', (await trial.offerTrialOnTurnOn('bell')) === null);
    }

    scenario('One button: a trial license, cloud backup on, the first copy up, the limit unchanged');
    {
      const { install, server, until } = await setUp();
      await storage.addMultipleAccounts([account(1), account(2)], USER_ADD);
      const result = await trial.startBackupTrial();
      check('ends when the server says', result.until === until);
      check('asked the server once, then uploaded', server.trials.length === 1 && server.copies === 1);
      const held = await state.readEntitlement(install.id);
      check('a trial is held', held?.kind === 'trial' && held.features.includes('cloud_backup'));
      check('the code is kept here', (await cloud.readCode()).kind === 'ready');
      check('the key is in sync, for the other profiles', JSON.stringify(areas.sync).includes(TRIAL_KEY.replace(/-/g, '').slice(0, 8)) || JSON.stringify(areas.sync).includes(TRIAL_KEY));
      check('the trial is remembered with its end', (await state.readTrialRecord())?.until === until);
      const g = await state.loadGate();
      check('the free limit still stands: a trial lifts no limit', !g.entitled && gate.remainingSlots({ policy: { free_limit: 5, warn_at: 4, import_free: false } as never, entitled: g.entitled }, 5) === 0);
      check('not offered again', !(await trial.offerDue()));
      const phase = await trial.trialPhase();
      check('on, until its end', phase.kind === 'on' && phase.until === until);

      // A second tap after a failure halfway asks the server nothing new.
      await trial.startBackupTrial();
      check('a second start asks for no second trial', server.trials.length === 1);
    }

    scenario('A refusal leaves nothing behind');
    {
      const { server, install } = await setUp();
      server.refuse = 'trial_unavailable';
      let code = '';
      try {
        await trial.startBackupTrial();
      } catch (error) {
        code = trial.failureReason(error);
      }
      check('the reason is the server\'s', code === 'trial_unavailable');
      check('no license, no code, no record', !(await state.readEntitlement(install.id)) && (await cloud.readCode()).kind === 'none' && !(await state.readTrialRecord()));
    }

    scenario('The last days: a line over the accounts, closed for good');
    {
      const { install } = await setUp(2);
      await trial.startBackupTrial();
      const due = await trial.endingDue();
      check('two days left: the line shows', due !== null);
      await trial.closeEnding(due!.lid);
      check('closed, it stays closed', (await trial.endingDue()) === null);
      void install;
      await setUp(20);
      await trial.startBackupTrial();
      check('twenty days left: no line', (await trial.endingDue()) === null);
    }

    scenario('Over: the paywall says so once on opening, then after adds, with what the copy lacks');
    {
      const { install, until } = await setUp();
      await storage.addMultipleAccounts([account(1, 1), account(2, 2)], USER_ADD);
      await trial.startBackupTrial();
      const sentAt = (await cloud.readUploadState()).at!;
      // The license stops answering: the token is gone or out of date.
      await chrome.storage.local.set({ billingEntitlement: await entitlement(install.id, 'trial', until, ['cloud_backup'], now() - 10) });
      const after = until + DAY;
      const phase = await trial.trialPhase(after);
      check('lapsed since its end', phase.kind === 'lapsed' && phase.since === until && phase.lastCopyAt === sentAt);
      check('said on the first open after', await trial.lapsedDue('open', after));
      await trial.markLapsedShown(after);
      check('not on the next open', !(await trial.lapsedDue('open', after + DAY)));
      check('not after an add the same day', !(await trial.lapsedDue('added', after + DAY)));
      check('after an add three days later', await trial.lapsedDue('added', after + 3 * DAY));
      await trial.markLapsedShown(after + 3 * DAY);
      check('twice in all: no third screen, however much later', !(await trial.lapsedDue('added', after + 30 * DAY)));
      check('not before the end', (await trial.trialPhase(until - DAY)).kind !== 'lapsed');
      // The server's banners (the iPhone one) keep off while the trial is on
      // and for a few days after the offer; not for good.
      check('banners: off while on', trial.bannersQuiet({ kind: 'on', until, entitlement: null as never }, null, until - DAY));
      check('banners: off the days after the offer', trial.bannersQuiet({ kind: 'none' }, after, after + 2 * DAY));
      check('banners: back after them', !trial.bannersQuiet({ kind: 'none' }, after, after + trial.OFFER_QUIET_MS));
      check('banners: back once the trial is over', !trial.bannersQuiet(phase, until - 30 * DAY, after));
      check('banners: never offered, never off', !trial.bannersQuiet({ kind: 'none' }, null, after));

      const accounts = [account(1, 1), account(2, 2), account(3, sentAt + 1000)];
      const missing = trial.unprotectedAccounts(accounts as never, sentAt);
      check('the account added since is named, the others not', missing.length === 1 && missing[0]!.id === 'acc3');
      check('never sent from here: all of them', trial.unprotectedAccounts(accounts as never, null).length === 3);
      // The line over the list: only with an account outside the copy, and,
      // closed, back only with a newer one.
      const inCopy = [account(1, 1), account(2, 2)];
      check('line: nothing outside the copy, no line', trial.lapsedLineAccounts(inCopy as never, sentAt, null).length === 0);
      check('line: no copy ever sent from here, no guess', trial.lapsedLineAccounts(accounts as never, null, null).length === 0);
      check('line: one outside, named', trial.lapsedLineAccounts(accounts as never, sentAt, null).length === 1);
      check('line: closed, stays closed', trial.lapsedLineAccounts(accounts as never, sentAt, sentAt + 1000).length === 0);
      const more = [...accounts, account(4, sentAt + 5000)];
      check('line: a newer account brings it back, both named', trial.lapsedLineAccounts(more as never, sentAt, sentAt + 1000).length === 2);
      check('words with the date', trial.withDate('Off since {date}', Date.UTC(2027, 0, 6, 12), 'en') === 'Off since January 6');
    }

    scenario('Turned off during the trial: nothing to remind of');
    {
      const { install, until } = await setUp();
      await storage.addMultipleAccounts([account(1)], USER_ADD);
      await trial.startBackupTrial();
      await cloud.disableCloudBackup();
      await chrome.storage.local.remove('billingEntitlement');
      check('no lapsed state', (await trial.trialPhase(until + DAY)).kind === 'none');
      void install;
    }

    scenario('Pro bought ends the story');
    {
      const { install } = await setUp();
      await trial.startBackupTrial();
      await chrome.storage.local.set({ billingEntitlement: await entitlement(install.id, 'life', null, ['unlimited_accounts', 'cloud_backup']) });
      await state.rememberTrial(await state.readEntitlement(install.id));
      check('the record is gone', (await state.readTrialRecord()) === null);
      check('no trial phase', (await trial.trialPhase()).kind === 'none');
    }

    scenario('The trial key is kept apart, and never put over a key already in sync');
    {
      const { install } = await setUp();
      await trial.startBackupTrial();
      check('kept as the trial key, not as a bought one', (await state.readTrialKey()) === TRIAL_KEY && (await state.readLocalLicenseKey()) === null);
      check('offered in sync, which held none', (await state.readSyncedLicenseKey()) === TRIAL_KEY);
      void install;

      const other = await setUp();
      const bought = '2FA-BOUGH-TKEYA-BCDEF-GHJKM';
      await chrome.storage.sync.set({ billingLicenseKey: bought });
      check('another profile\'s key in sync: no offer', !(await trial.offerDue()));
      await chrome.storage.local.set({ billingPolicy: await sign(policyPayload(other.install.id, 30)) });
      await trial.startBackupTrial();
      check('a trial started anyway leaves the bought key in sync', (await state.readSyncedLicenseKey()) === bought);
      await state.reassertSyncedFacts();
      check('and the daily check-in does too', (await state.readSyncedLicenseKey()) === bought);
    }

    scenario('An answer lost on the way: pressing again claims with the same code, and works');
    {
      const { server } = await setUp();
      await storage.addMultipleAccounts([account(1)], USER_ADD);
      server.loseUploadAnswers(1);
      let failed = false;
      try {
        await trial.startBackupTrial();
      } catch {
        failed = true;
      }
      check('the first press fails, with the claim landed', failed && server.kid !== null && (await cloud.readCode()).kind === 'none');
      await trial.startBackupTrial();
      check('the second takes the same code, and the backup is on', (await cloud.readCode()).kind === 'ready' && server.trials.length === 1);
    }

    scenario('Closed half-way: the next open finishes turning it on');
    {
      const { server } = await setUp();
      await storage.addMultipleAccounts([account(1)], USER_ADD);
      server.loseUploadAnswers(1);
      await trial.startBackupTrial().catch(() => {});
      check('a trial held, the backup not on', (await cloud.readCode()).kind === 'none');
      await trial.resumeStalledTrial();
      check('on after the next open', (await cloud.readCode()).kind === 'ready');
      check('and nothing left to finish', (await chrome.storage.local.get('billingBackupTrialStarting')).billingBackupTrialStarting === undefined);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
}
