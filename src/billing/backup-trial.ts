// The free trial of cloud backup (owner, 2026-12-07).
//
// An install the server offers one (policy.backup_trial, days; an experiment's
// arm) is shown, on the first open an hour or more after it adds an account
// (not over the code just added: ASK_AFTER_ADD_MS), a full screen that says
// what a cloud copy is for and turns it on with one button — free, for those days.
// No recovery code to write down on the way (owner's call): the code is made
// here and kept in this browser and, through Chrome sync, in the person's
// Google account, as every cloud backup code is; the screen offers to show it
// once the copy is up, and Settings shows it any time.
//
// The trial is a license of its own on the server (server lib/backup-trial.ts):
// its entitlement says kind `trial` and grants `cloud_backup` alone — the
// account limit stays (gate.ts reads `unlimited_accounts`), and nothing that
// asks "is this Pro" says yes (state.ts isPro). Its key, never shown, is kept
// apart from bought keys and put in Chrome sync only where sync holds no key,
// so the trial follows the person to their other profiles without ever
// replacing a bought key there.
//
// When the days are over the license stops answering, the copy stops updating
// and stays on the server, restorable, for the months a lapsed purchase's
// does. What is left here is the record of the trial (state.ts), and from it
// the paywall says "off since <date>" and names the accounts added since — on
// the first open after the end, and once more on the first open an hour after
// an add — and the header's cloud says the same; a line over the list names what the
// copy lacks while it lacks something. Buying moves the backup to the license bought,
// under the same code, and it carries on by itself.
//
// Screens are spaced (SHOW_GAP_MS) and counted (MAX_OFFERS, MAX_LAPSED): an
// offer answered "Not now" is asked again only after another account and a
// few days, and not forever.

import { getAccounts } from '@/utils/storage';
import type { Account } from '@/types';
import { BillingApiError, post } from './api';
import { isBackupOfferOpen, isPaywallOpen, openBackupOffer, openPaywall, type BackupOfferFrom, type BackupOfferResult } from './bridge';
import { enableCloudBackup, pendingBackupCode, readCode, readUploadState } from './cloud-backup';
import { verifyToken } from './jws';
import {
  BILLING_KEYS,
  ensureInstall,
  isPro,
  readEntitlement,
  readEntitlementPayload,
  readInstall,
  readPolicy,
  readSyncedLicenseKey,
  readTrialRecord,
  keepTrialKey,
  rememberTrial,
  storeTokens,
} from './state';
import { hasPendingCheckout, syncBilling } from './sync';
import type { Entitlement, Policy, TrialContent } from './types';

const DAY = 86_400_000;
/** Between two of the trial's full screens: an account added in the meantime is not reason enough. */
export const SHOW_GAP_MS = 3 * DAY;
/** "Not now" this many times is an answer. */
export const MAX_OFFERS = 3;
/**
 * The end of the trial said in full this many times in all — on the first open
 * after it, and once after an add (owner 2026-12-08: no more). The line over
 * the list, the header's cloud and Settings keep saying it.
 */
export const MAX_LAPSED = 2;
/**
 * How long after the offer was shown the server's banners stay off the screen
 * (owner 2026-12-09): "your codes stay on your iPhone" right under "keep your
 * codes in the cloud" answers the same fear twice, the second against the
 * first. While the trial is on they stay off too (BackupTrialBits).
 */
export const OFFER_QUIET_MS = 3 * DAY;
/** The server's banners keep off (OFFER_QUIET_MS): the trial on, or the offer shown lately. */
export function bannersQuiet(phase: TrialPhase, offerAt: number | null, now = Date.now()): boolean {
  return phase.kind === 'on' || (offerAt !== null && now - offerAt < OFFER_QUIET_MS);
}
/** The line over the accounts shows in the trial's last days. */
export const ENDING_WITHIN_MS = 3 * DAY;

/**
 * How long after an add its full screen waits — for the next open past it.
 * Right after an add the person is on the site that waits for the six digits,
 * and a full screen then is closed unread (owner 2026-12-08). An hour on, the
 * account is set up, and worth keeping.
 */
export const ASK_AFTER_ADD_MS = 60 * 60 * 1000;

interface Shown {
  offers: number;
  offerAt: number | null;
  lapsed: number;
  lapsedAt: number | null;
  /** The trial whose ending line was closed. */
  endingClosed: string | null;
  /** The newest account outside the copy when its line was closed (`createdAt`). */
  lapsedLineClosed: number | null;
  /** An add's full screen is due on the first open from this moment (ASK_AFTER_ADD_MS). */
  askAfter: number | null;
}

const NONE_SHOWN: Shown = { offers: 0, offerAt: null, lapsed: 0, lapsedAt: null, endingClosed: null, lapsedLineClosed: null, askAfter: null };

async function readShown(): Promise<Shown> {
  try {
    const v = (await chrome.storage.local.get(BILLING_KEYS.backupTrialShown))[BILLING_KEYS.backupTrialShown] as Partial<Shown> | undefined;
    if (!v || typeof v !== 'object') return { ...NONE_SHOWN };
    const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
    return {
      offers: n(v.offers) ?? 0,
      offerAt: n(v.offerAt),
      lapsed: n(v.lapsed) ?? 0,
      lapsedAt: n(v.lapsedAt),
      endingClosed: typeof v.endingClosed === 'string' ? v.endingClosed : null,
      lapsedLineClosed: n(v.lapsedLineClosed),
      askAfter: n(v.askAfter),
    };
  } catch {
    return { ...NONE_SHOWN };
  }
}

async function writeShown(patch: Partial<Shown>): Promise<void> {
  try {
    await chrome.storage.local.set({ [BILLING_KEYS.backupTrialShown]: { ...(await readShown()), ...patch } });
  } catch {
    // Shown again sooner, at worst.
  }
}

/** Spaced from the last one, on this machine's clock; one moved back counts as "just now". */
function spaced(at: number | null, now: number): boolean {
  return at === null || now - at >= SHOW_GAP_MS;
}

/** The trial's words, when the server sent them in the language on screen's set (or any). */
export function trialWords(policy: Policy | null): TrialContent | null {
  return policy?.paywall.content?.trial ?? null;
}

export type TrialPhase =
  /** No trial to speak of: never had one, or Pro now. */
  | { kind: 'none' }
  /** On, until `until`. */
  | { kind: 'on'; until: number; entitlement: Entitlement }
  /** Over since `since`; `lastCopyAt` is when the cloud last got this device's accounts (null: never from here). */
  | { kind: 'lapsed'; since: number; lastCopyAt: number | null };

/** Where this install is in a cloud backup trial. */
export async function trialPhase(now = Date.now()): Promise<TrialPhase> {
  try {
    const install = await readInstall();
    if (!install) return { kind: 'none' };
    const entitlement = await readEntitlement(install.id, now);
    if (isPro(entitlement)) return { kind: 'none' };
    const record = await readTrialRecord();
    if (entitlement && entitlement.kind === 'trial') {
      return { kind: 'on', until: entitlement.until ?? record?.until ?? now, entitlement };
    }
    if (!record || now < record.until) return { kind: 'none' };
    // Turned off by the person during the trial: no copy to speak of, nothing
    // to bring back — and not their choice to be reminded of.
    const upload = await readUploadState();
    const code = await readCode();
    if (code.kind === 'none' && upload.at === null) return { kind: 'none' };
    return { kind: 'lapsed', since: record.until, lastCopyAt: upload.at };
  } catch {
    return { kind: 'none' };
  }
}

/**
 * Whether the trial can be offered here at all. The server offers it only to
 * an install that never held a license (and here: none held now, no code, no
 * trial had, no purchase on its way), in a policy with the words.
 */
export async function trialOfferable(now = Date.now()): Promise<boolean> {
  try {
    const install = await readInstall();
    if (!install) return false;
    const policy = await readPolicy(install.id);
    if (!policy || policy.backup_trial <= 0 || !trialWords(policy) || policy.paywall.plans.length === 0) return false;
    if (await readEntitlement(install.id, now)) return false;
    if (await readTrialRecord()) return false;
    if (await hasPendingCheckout(now)) return false;
    if ((await readCode()).kind !== 'none') return false;
    // A key in Chrome sync is another profile's — bought, or that profile's
    // own trial: this one takes it (sync.ts), and is offered nothing over it.
    // A reinstall finds its old trial's key there too.
    if (await readSyncedLicenseKey()) return false;
    return true;
  } catch {
    return false;
  }
}

/** Whether to offer the trial now, unasked — after an account was added: offerable, spaced and counted. */
export async function offerDue(now = Date.now()): Promise<boolean> {
  try {
    if (!(await trialOfferable(now))) return false;
    const shown = await readShown();
    return shown.offers < MAX_OFFERS && spaced(shown.offerAt, now);
  } catch {
    return false;
  }
}

/**
 * Cloud backup's "Turn on" — in Settings, on the banner, in the bell — where
 * the trial can be offered: its free screen rather than the paid one. The
 * person asked, so it is neither spaced nor counted out; it is counted, so the
 * after-an-add screen keeps its distance. Null where there is no trial to
 * offer: the caller opens the paywall as before.
 *
 * Owner, 2026-12-10: in the first day of the experiment, people in the trial
 * arm who pressed "Turn on" got the price, and two of them turned the trial on
 * hours later when the after-an-add screen came.
 */
export async function offerTrialOnTurnOn(from: BackupOfferFrom, now = Date.now()): Promise<BackupOfferResult | null> {
  if (isBackupOfferOpen() || !(await trialOfferable(now))) return null;
  await markOfferShown(now);
  return openBackupOffer(from);
}

export async function markOfferShown(now = Date.now()): Promise<void> {
  const shown = await readShown();
  await writeShown({ offers: shown.offers + 1, offerAt: now });
}

/**
 * Whether to say the trial is over in full — the paywall — now: once on the
 * first open after it ended, and then only after an account was added (the
 * moment a new account is not in the copy), spaced and counted.
 */
export async function lapsedDue(reason: 'open' | 'added', now = Date.now()): Promise<boolean> {
  try {
    const phase = await trialPhase(now);
    if (phase.kind !== 'lapsed') return false;
    const install = await readInstall();
    const policy = install ? await readPolicy(install.id) : null;
    if (!trialWords(policy) || !policy || policy.paywall.plans.length === 0) return false;
    if (await hasPendingCheckout(now)) return false;
    const shown = await readShown();
    if (shown.lapsed >= MAX_LAPSED) return false;
    if (reason === 'open') return shown.lapsed === 0;
    return spaced(shown.lapsedAt, now);
  } catch {
    return false;
  }
}

export async function markLapsedShown(now = Date.now()): Promise<void> {
  const shown = await readShown();
  await writeShown({ lapsed: shown.lapsed + 1, lapsedAt: now });
}

/** The trial's last days, and its line over the accounts not closed for this trial. */
export async function endingDue(now = Date.now()): Promise<{ until: number; lid: string } | null> {
  const phase = await trialPhase(now);
  if (phase.kind !== 'on' || phase.until - now > ENDING_WITHIN_MS) return null;
  if ((await readShown()).endingClosed === phase.entitlement.lid) return null;
  return { until: phase.until, lid: phase.entitlement.lid };
}

export async function closeEnding(lid: string): Promise<void> {
  await writeShown({ endingClosed: lid });
}

/**
 * The accounts the cloud copy lacks: added after this device's last copy went
 * up. Null `lastCopyAt` (never sent from here) is every account: none of them
 * is known to be there.
 */
export function unprotectedAccounts(accounts: readonly Account[], lastCopyAt: number | null): Account[] {
  if (lastCopyAt === null) return [...accounts];
  return accounts.filter(a => typeof a.createdAt === 'number' && a.createdAt > lastCopyAt);
}

/**
 * The accounts the line over the list names once the trial is over: those
 * outside the copy, none at all while the copy still holds every account —
 * nothing is at risk then, and a line every open would only nag (owner
 * 2026-12-08). Closed, it stays closed until another account is added.
 */
export function lapsedLineAccounts(accounts: readonly Account[], lastCopyAt: number | null, closedAt: number | null): Account[] {
  // No copy ever sent from this browser (a trial taken through Chrome sync,
  // say): another profile's copy may hold them all, and naming every account
  // here as missing would be a guess said as a fact.
  if (lastCopyAt === null) return [];
  const outside = unprotectedAccounts(accounts, lastCopyAt);
  const newest = Math.max(0, ...outside.map(a => a.createdAt ?? 0));
  return closedAt !== null && newest <= closedAt ? [] : outside;
}

/** What was closed of the lines over the list (TrialLines in BackupTrialBits). */
export async function readLinesClosed(): Promise<{ ending: string | null; lapsed: number | null; offerAt: number | null }> {
  const shown = await readShown();
  return { ending: shown.endingClosed, lapsed: shown.lapsedLineClosed, offerAt: shown.offerAt };
}

/** Closes the line until an account newer than `newest` is added. */
export async function closeLapsedLine(newest: number): Promise<void> {
  await writeShown({ lapsedLineClosed: newest });
}

/** The accounts the copy lacks, read now, for the lapsed paywall; empty when it cannot tell. */
export async function readUnprotected(now = Date.now()): Promise<Account[]> {
  try {
    const phase = await trialPhase(now);
    if (phase.kind !== 'lapsed') return [];
    return unprotectedAccounts(await getAccounts(), phase.lastCopyAt);
  } catch {
    return [];
  }
}

/** Why starting failed, as an event's `reason`. */
export function failureReason(error: unknown): string {
  if (error instanceof BillingApiError) return error.code;
  if (error instanceof Error && error.name) return error.name.slice(0, 40);
  return 'other';
}

/**
 * Starts the trial and turns cloud backup on with a new code, sending the
 * first copy. Safe to call again after a failure halfway: a trial already
 * held here is not asked for twice, and a code already on is not replaced.
 * Returns when the trial ends.
 */
export async function startBackupTrial(): Promise<{ until: number }> {
  const install = await ensureInstall();
  // Until the backup is on: a popup closed half-way finishes on its next open
  // (resumeStalledTrial), rather than leave a trial held and nothing backed up.
  await chrome.storage.local.set({ [BILLING_KEYS.backupTrialStarting]: Date.now() });
  let entitlement = await readEntitlement(install.id);
  if (!entitlement || entitlement.kind !== 'trial') {
    if (entitlement) throw new BillingApiError('trial_unavailable', 409);
    try {
      const answer = await post<{ entitlement: string; key: string; until: number }>('/v1/backup/trial', { iid: install.id });
      const verified = await verifyToken(answer.entitlement, install.id);
      const read = verified ? readEntitlementPayload(verified) : null;
      if (!read || read.kind !== 'trial') throw new BillingApiError('internal', 200);
      await storeTokens({ entitlement: answer.entitlement });
      entitlement = read;
      await rememberTrial(read);
      // Kept apart from bought keys, and offered to the person's other
      // profiles where sync holds none (keepTrialKey). Never shown.
      if (typeof answer.key === 'string' && /^[0-9A-Za-z-]{10,64}$/.test(answer.key)) await keepTrialKey(answer.key);
    } catch (error) {
      // Refused because it was granted already — the answer to an earlier
      // press lost on the way: the check-in brings it, key and all.
      if (!(error instanceof BillingApiError) || error.code !== 'trial_unavailable') throw error;
      await syncBilling({ force: true, urgent: true });
      const held = await readEntitlement(install.id);
      if (held?.kind !== 'trial') throw error;
      entitlement = held;
    }
  }
  // The code being shown is kept until the server takes it (enableCloudBackup
  // lets it go then): a retry after an answer lost on the way claims with the
  // same code, which the server already holds — a new one would be refused.
  if ((await readCode()).kind === 'none') await enableCloudBackup(await pendingBackupCode());
  await chrome.storage.local.remove(BILLING_KEYS.backupTrialStarting);
  return { until: entitlement.until ?? Date.now() };
}

/**
 * "Turn on for free" pressed, the trial granted, the backup not on: the popup
 * was closed half-way, the upload failed, the vault locked. Finished quietly
 * on the next open; on failure, tried again on the one after.
 */
export async function resumeStalledTrial(): Promise<void> {
  try {
    const started = (await chrome.storage.local.get(BILLING_KEYS.backupTrialStarting))[BILLING_KEYS.backupTrialStarting];
    if (typeof started !== 'number') return;
    const install = await readInstall();
    const held = install ? await readEntitlement(install.id) : null;
    if (held?.kind !== 'trial') {
      // Never granted (the request failed), or Pro since: nothing to finish.
      if (!held || isPro(held)) await chrome.storage.local.remove(BILLING_KEYS.backupTrialStarting);
      return;
    }
    if ((await readCode()).kind === 'none') await enableCloudBackup(await pendingBackupCode());
    await chrome.storage.local.remove(BILLING_KEYS.backupTrialStarting);
  } catch (error) {
    console.warn('cloud backup trial: could not finish turning it on', error);
  }
}

/** The trial's words with `{date}` filled in, as a date in `language`. */
export function withDate(text: string, at: number, language: string): string {
  let date: string;
  try {
    date = new Intl.DateTimeFormat(language, { day: 'numeric', month: 'long' }).format(new Date(at));
  } catch {
    date = new Date(at).toLocaleDateString();
  }
  return text.replace('{date}', date);
}

/**
 * After accounts were added (one typed or scanned, an import): the moment the
 * free trial is offered, or — once it is over — the copy's lack is said in
 * full. Not now: on the first open an hour on (ASK_AFTER_ADD_MS). A later add
 * moves the moment on. Right after the add, the line over the list says what
 * the copy lacks (LapsedLine).
 */
export async function afterAccountsAdded(now = Date.now()): Promise<void> {
  await writeShown({ askAfter: now + ASK_AFTER_ADD_MS });
}

/** Whether an add's full screen is due on this open (left pending until it is shown or found not due). */
export async function addAskDue(now = Date.now()): Promise<boolean> {
  const { askAfter } = await readShown();
  return askAfter !== null && now >= askAfter;
}

async function clearAddAsk(): Promise<void> {
  await writeShown({ askAfter: null });
}

/**
 * On opening, once the list is up and billing checked in: the end of the
 * trial, said once; and an add's full screen once its hour has passed — the
 * trial offered, or once it is over, what the copy lacks. Never over another
 * full screen: `busy` is the page's own (a dialog, the vault locked).
 */
export async function onOpenAfterTrial(busy: () => boolean, now = Date.now()): Promise<void> {
  await resumeStalledTrial();
  const free = () => !busy() && !isPaywallOpen() && !isBackupOfferOpen();
  if (!free()) return;
  if (await lapsedDue('open', now)) {
    if (!free()) return;
    await markLapsedShown(now);
    await openPaywall({ trigger: 'backup_lapsed' });
    return;
  }
  if (!(await addAskDue(now))) return;
  // Spent only as its screen opens: something else on screen now (a dialog,
  // the vault locked) leaves it for the next open or the unlock.
  if (await offerDue(now)) {
    if (!free()) return;
    await clearAddAsk();
    await markOfferShown(now);
    await openBackupOffer('add');
    return;
  }
  if (await lapsedDue('added', now)) {
    if (!free()) return;
    await clearAddAsk();
    await markLapsedShown(now);
    await openPaywall({ trigger: 'backup_lapsed' });
    return;
  }
  // Nothing to ask (spaced, counted out, a license since): the add is done with.
  await clearAddAsk();
}
