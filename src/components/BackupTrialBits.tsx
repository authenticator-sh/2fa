import { useEffect, useState } from 'react';
import { Cloud, CloudOff, X } from 'lucide-react';
import { createT, type Language } from '@/utils/i18n';
import { openPaywall } from '@/billing/bridge';
import {
  closeEnding,
  closeLapsedLine,
  ENDING_WITHIN_MS,
  bannersQuiet,
  lapsedLineAccounts,
  readLinesClosed,
  trialPhase,
  trialWords,
  withDate,
  type TrialPhase,
} from '@/billing/backup-trial';
import { track } from '@/billing/events';
import { BILLING_KEYS, readInstall, readPolicy } from '@/billing/state';
import type { TrialContent } from '@/billing/types';
import type { Account } from '@/types';
import { accountLabel } from '@/utils/account-label';

// The free cloud backup trial's small pieces (billing/backup-trial.ts): its
// state as screens read it, and the lines over the accounts — its last days,
// and once it is over, the accounts its frozen copy lacks.

export interface TrialView {
  phase: TrialPhase;
  words: TrialContent | null;
  /** Read at least once: until then the rest is a guess (none). */
  loaded: boolean;
}

const NO_TRIAL: TrialView = { phase: { kind: 'none' }, words: null, loaded: false };

async function readTrialView(): Promise<TrialView> {
  const install = await readInstall();
  const policy = install ? await readPolicy(install.id) : null;
  return { phase: await trialPhase(), words: trialWords(policy), loaded: true };
}

/** The trial's state and words, kept current as billing or the backup changes. */
export function useTrialView(): TrialView {
  const [view, setView] = useState<TrialView>(NO_TRIAL);
  useEffect(() => {
    let alive = true;
    let generation = 0;
    const refresh = () => {
      const mine = ++generation;
      void readTrialView()
        .catch(() => ({ ...NO_TRIAL, loaded: true }))
        .then(next => {
          if (alive && mine === generation) setView(next);
        });
    };
    refresh();
    const onChanged = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && Object.keys(changes).some(k => k.startsWith('billing') || k.startsWith('cloudBackup'))) refresh();
    };
    chrome.storage?.onChanged?.addListener(onChanged);
    // The trial ends at a moment, not on a storage change: a window left open
    // across it learns at the next minute.
    const timer = window.setInterval(refresh, 60_000);
    return () => {
      alive = false;
      chrome.storage?.onChanged?.removeListener(onChanged);
      window.clearInterval(timer);
    };
  }, []);
  return view;
}

export interface TrialLines {
  /** Both lines known — shown or not. The list waits for it, as for its other notices. */
  decided: boolean;
  /** The trial's last days: when it ends. */
  ending: { until: number; lid: string; words: TrialContent } | null;
  /** Once it is over: the accounts the frozen copy lacks, if any. */
  lapsed: { outside: Account[]; words: TrialContent } | null;
  /**
   * The server's banners keep off: the trial is on, or the offer was shown in
   * the last days (OFFER_QUIET_MS) — the same promise made another way would
   * argue with it. Not while undecided: the page waits for `decided` anyway.
   */
  quiet: boolean;
  closeEnding: () => void;
  closeLapsed: () => void;
}

/**
 * The lines over the accounts, decided for the page that shows them: the page
 * keeps its other asks (the password offer, the server's banner) off the list
 * while one stands, and waits for the decision before drawing the list, so
 * nothing over the codes comes and goes (audit 2026-11-25, review 2026-12-08).
 * `accounts` is the list the page shows.
 */
export function useTrialLines(accounts: readonly Account[]): TrialLines {
  const view = useTrialView();
  const [closed, setClosed] = useState<{ ending: string | null; lapsed: number | null; offerAt: number | null } | null>(null);

  useEffect(() => {
    let alive = true;
    const refresh = () =>
      void readLinesClosed()
        .catch(() => ({ ending: null, lapsed: null, offerAt: null }))
        .then(next => {
          if (alive) setClosed(next);
        });
    refresh();
    // Closed in another window too.
    const onChanged = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && BILLING_KEYS.backupTrialShown in changes) refresh();
    };
    chrome.storage?.onChanged?.addListener(onChanged);
    return () => {
      alive = false;
      chrome.storage?.onChanged?.removeListener(onChanged);
    };
  }, []);

  const decided = view.loaded && closed !== null;
  const { phase, words } = view;
  const ending =
    decided && words && phase.kind === 'on' && phase.until - Date.now() <= ENDING_WITHIN_MS && closed!.ending !== phase.entitlement.lid
      ? { until: phase.until, lid: phase.entitlement.lid, words }
      : null;
  const outside = decided && words && phase.kind === 'lapsed' ? lapsedLineAccounts(accounts, phase.lastCopyAt, closed!.lapsed) : [];
  const lapsed = words && outside.length > 0 ? { outside, words } : null;
  const quiet = decided && bannersQuiet(phase, closed!.offerAt);

  return {
    decided,
    ending,
    lapsed,
    quiet,
    closeEnding: () => {
      if (!ending) return;
      void closeEnding(ending.lid);
      void track('backup_ending_close');
      setClosed(c => ({ lapsed: c?.lapsed ?? null, offerAt: c?.offerAt ?? null, ending: ending.lid }));
    },
    closeLapsed: () => {
      const newest = Math.max(0, ...outside.map(a => a.createdAt ?? 0));
      void closeLapsedLine(newest);
      setClosed(c => ({ ending: c?.ending ?? null, offerAt: c?.offerAt ?? null, lapsed: newest }));
    },
  };
}

/** Trials whose line was counted as seen in this page: a filter cleared remounts it. */
const endingSeen = new Set<string>();

/**
 * Over the accounts, in the trial's last days: when it ends, and the way to
 * keep it. Closed, it stays closed for this trial; Pro bought, it goes.
 */
export function TrialEndingLine({ language, due, onClose }: { language: Language; due: NonNullable<TrialLines['ending']>; onClose: () => void }) {
  const t = createT(language);
  useEffect(() => {
    if (endingSeen.has(due.lid)) return;
    endingSeen.add(due.lid);
    void track('backup_ending_view');
  }, [due.lid]);

  return (
    <div className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-amber-300/70 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-100">
      <Cloud size={16} className="flex-shrink-0" aria-hidden />
      <p className="min-w-0 flex-1 text-xs font-medium leading-snug">{withDate(due.words.ui.ending, due.until, language)}</p>
      <button
        type="button"
        onClick={() => void openPaywall({ trigger: 'backup_keep' })}
        className="flex-shrink-0 rounded-md bg-amber-600 px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-amber-700 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
      >
        {due.words.ui.ending_cta}
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label={t('common.close')}
        title={t('common.close')}
        className="flex-shrink-0 rounded p-0.5 opacity-70 transition-opacity hover:opacity-100"
      >
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}

/**
 * The header's cloud once a trial is over: crossed out, in amber — the copy
 * stopped — and a click is the way to turn it on again.
 */
export function LapsedCloud({ language, view }: { language: Language; view: TrialView }) {
  if (view.phase.kind !== 'lapsed' || !view.words) return null;
  const label = withDate(view.words.ui.off, view.phase.since, language);
  return (
    <button
      type="button"
      onClick={() => void openPaywall({ trigger: 'backup_lapsed' })}
      className="p-1.5 rounded-lg transition-colors hover:bg-gray-100 dark:hover:bg-dark-700"
      title={label}
      aria-label={label}
      data-sync-state="lapsed"
    >
      <svg
        width={18}
        height={18}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-amber-500 dark:text-amber-400"
        aria-hidden="true"
      >
        {/* Lucide's cloud-off. */}
        <path d="m2 2 20 20" />
        <path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193" />
        <path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07" />
      </svg>
    </button>
  );
}

/** Accounts named in the line; the rest as "+N". */
const LINE_NAMED = 2;

/** Names as a list in the language on screen ("A, B" / "A、B" / "A، B"). */
function listOf(names: string[], language: string): string {
  try {
    return new Intl.ListFormat(language, { style: 'narrow', type: 'unit' }).format(names);
  } catch {
    return names.join(', ');
  }
}

/**
 * Over the accounts once the trial is over — only while some account is
 * outside the frozen copy (lapsedLineAccounts): which ones, and the way to
 * turn the copy back on. Closed, it stays closed until another is added.
 */
export function LapsedLine({ language, lapsed, onClose }: { language: Language; lapsed: NonNullable<TrialLines['lapsed']>; onClose: () => void }) {
  const t = createT(language);
  const { outside, words } = lapsed;
  const newest = [...outside].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const names = listOf(newest.slice(0, LINE_NAMED).map(accountLabel), language);
  const more = outside.length > LINE_NAMED ? ` +${outside.length - LINE_NAMED}` : '';
  return (
    <div className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-amber-300/70 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-100">
      <CloudOff size={16} className="flex-shrink-0" aria-hidden />
      <p className="min-w-0 flex-1 text-xs leading-snug">
        <span className="font-medium">{words.lapsed.unprotected}</span>{' '}
        <span className="break-words">
          {names}
          {more}
        </span>
      </p>
      <button
        type="button"
        onClick={() => void openPaywall({ trigger: 'backup_lapsed' })}
        className="flex-shrink-0 rounded-md bg-amber-600 px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-amber-700 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
      >
        {words.ui.again}
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label={t('common.close')}
        title={t('common.close')}
        className="flex-shrink-0 rounded p-0.5 opacity-70 transition-opacity hover:opacity-100"
      >
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}
