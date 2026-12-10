import { useEffect, useRef, useState } from 'react';
import { Check, Cloud, KeyRound, Laptop, Loader2, Lock, RefreshCw, X, type LucideIcon } from 'lucide-react';
import { useEscapeLayer, useReturnFocus } from '@/hooks/useLayer';
import { createT, type Language } from '@/utils/i18n';
import { accountLabel } from '@/utils/account-label';
import { getAccounts } from '@/utils/storage';
import { VaultLockedError } from '@/utils/vault';
import { dismissToast, getState as getToastState } from '@/utils/ui-feedback';
import type { Account } from '@/types';
import { BillingApiError } from '@/billing/api';
import type { BackupOfferRequest, BackupOfferResult } from '@/billing/bridge';
import { failureReason, startBackupTrial, trialWords, withDate } from '@/billing/backup-trial';
import { readCode } from '@/billing/cloud-backup';
import { track } from '@/billing/events';
import { billingErrorMessage } from '@/billing/messages';
import { readInstall, readPolicy } from '@/billing/state';
import { syncBilling, syncFromWorker } from '@/billing/sync';
import type { PaywallIcon, TrialContent } from '@/billing/types';

/**
 * The free trial of cloud backup, offered on the whole screen on the first
 * open an hour after an account is added (billing/backup-trial.ts decides when).
 *
 * Built for one decision by someone who has never thought about backups: what
 * happens without a copy, said plainly (the server's words), the accounts it
 * would hold — theirs, by name, so it is about them — and one button. The price
 * is not on this screen; that the trial is free and needs no card is, right
 * under the button, and so is that Pro comes after it only if they want.
 *
 * Then the same screen says it is done and until when it is free, and offers
 * the recovery code, which nothing asks them to write down (owner's call): it
 * is kept in this browser and in their Google account.
 *
 * The look is the paywall's (Paywall.tsx): one surface, neutral greys, blue
 * only where something is done.
 */

const ICONS: Record<PaywallIcon, LucideIcon> = {
  infinity: Cloud,
  lock: Lock,
  cloud: Cloud,
  refresh: RefreshCw,
  laptop: Laptop,
};

/** Accounts named on the screen; the rest are counted. */
const NAMED = 4;

/** `final`: nothing to try again — the server will not give this install a trial. */
type Stage = { at: 'offer' } | { at: 'busy' } | { at: 'failed'; text: string; final: boolean } | { at: 'done'; until: number };

export default function BackupTrialOffer({ language, request }: { language: Language; request: BackupOfferRequest }) {
  const t = createT(language);
  const [words, setWords] = useState<TrialContent | null | 'loading'>('loading');
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [stage, setStage] = useState<Stage>({ at: 'offer' });
  const [code, setCode] = useState<string | null>(null);
  /** After "Got it": has the recovery code been written down (offer.ask). */
  const [asking, setAsking] = useState(false);
  const [copied, setCopied] = useState(false);
  const openedAt = useRef(Date.now());
  const settled = useRef(false);
  const viewed = useRef(false);
  // React state is a render behind a fast second click.
  const starting = useRef(false);
  const primaryRef = useRef<HTMLButtonElement>(null);

  useReturnFocus();

  // "Account added" has been said, and a toast sits right over this screen's
  // button (seen in the browser, 2026-12-07): it goes as the screen comes.
  useEffect(() => {
    for (const shown of getToastState().toasts) if (!shown.action) dismissToast(shown.id);
  }, []);

  useEffect(() => {
    void (async () => {
      const install = await readInstall();
      const policy = install ? await readPolicy(install.id) : null;
      const found = trialWords(policy);
      const list = await getAccounts().catch(() => [] as Account[]);
      setAccounts([...list].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)));
      setWords(found);
      // Nothing to say it with: closed as if never opened (offerDue checked
      // the words, but a check-in may have changed them since).
      if (!found) {
        settled.current = true;
        request.resolve('later');
        return;
      }
      viewed.current = true;
      void track('backup_offer_view', { accounts: list.length, from: request.from }).then(() => syncFromWorker());
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (words && words !== 'loading') primaryRef.current?.focus();
  }, [words, stage.at]);

  const finish = (result: BackupOfferResult, how: 'on' | 'later' | 'away') => {
    if (settled.current) return;
    settled.current = true;
    // Closed before it was drawn (Escape while loading): never seen, not counted.
    if (!viewed.current) {
      request.resolve(result);
      return;
    }
    void track('backup_offer_close', {
      from: request.from,
      result: how,
      secs: Math.round((Date.now() - openedAt.current) / 1000),
    }).finally(() => {
      request.resolve(result);
      void syncBilling({ force: true, urgent: true });
    });
  };

  // A popup closed by clicking away never gets here; the view is already out.
  useEscapeLayer(() => {
    if (stage.at === 'busy') return;
    finish(stage.at === 'done' ? 'on' : 'later', stage.at === 'done' ? 'on' : 'later');
  });

  const turnOn = async () => {
    if (starting.current) return;
    starting.current = true;
    setStage({ at: 'busy' });
    try {
      const { until } = await startBackupTrial();
      void track('backup_trial_on', { accounts: accounts.length, from: request.from });
      setStage({ at: 'done', until });
    } catch (error) {
      console.warn('cloud backup trial: could not turn it on', error);
      void track('backup_trial_fail', { reason: failureReason(error) });
      const final = error instanceof BillingApiError && error.code === 'trial_unavailable';
      const text =
        error instanceof VaultLockedError
          ? t('restore.locked')
          : error instanceof BillingApiError && !final
            ? billingErrorMessage(error, t)
            : t('cloud.failed');
      setStage({ at: 'failed', text, final });
    } finally {
      starting.current = false;
    }
  };

  const showCode = async (): Promise<string | null> => {
    const found = await readCode().catch(() => null);
    if (found?.kind !== 'ready') return null;
    const shown = found.code.match(/.{1,5}/g)!.join('-');
    setCode(shown);
    return shown;
  };

  /** "Got it": once more, with the code in view — has it been written down? */
  const gotIt = async () => {
    if (asking || !words || words === 'loading' || !words.offer.ask) {
      finish('on', 'on');
      return;
    }
    // Nothing to write down where the code cannot be read (the vault locked
    // meanwhile, a failed read): not asked.
    if (code === null && (await showCode()) === null) {
      finish('on', 'on');
      return;
    }
    setAsking(true);
  };

  const copyCode = async () => {
    if (code === null) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      // Selecting it by hand still works: the code is select-all.
    }
  };

  if (words === 'loading' || words === null) {
    return <div className="fixed inset-0 z-[60] bg-white dark:bg-neutral-950" aria-busy="true" />;
  }

  const offer = words.offer;
  const done = stage.at === 'done';
  const named = accounts.slice(0, NAMED);

  return (
    <div
      className="fixed inset-0 z-[60] flex flex-col bg-white dark:bg-neutral-950 anim-sheet"
      role="dialog"
      aria-modal="true"
      aria-labelledby="backup-offer-title"
    >
      {!done && (
        <button
          type="button"
          onClick={() => finish('later', 'later')}
          disabled={stage.at === 'busy'}
          aria-label={t('common.close')}
          title={t('common.close')}
          className="absolute end-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-md text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 disabled:opacity-40 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          <X size={18} aria-hidden />
        </button>
      )}

      {/* In the middle of the room there is: a tall window leaves no empty band under it. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto motion-safe:animate-[toastIn_0.2s_ease-out]">
        <div className="my-auto">
          <div className="relative px-5 pb-3 pt-7 text-center [@media(max-height:520px)]:pb-2 [@media(max-height:520px)]:pt-4">
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle,rgba(0,0,0,0.08)_1px,transparent_1px)] [background-size:14px_14px] [mask-image:linear-gradient(to_bottom,black,transparent_85%)] dark:bg-[radial-gradient(circle,rgba(255,255,255,0.09)_1px,transparent_1px)]"
            />
            <div
              aria-hidden
              className={`relative mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full ring-[6px] [@media(max-height:520px)]:hidden ${
                done && !asking
                  ? 'bg-emerald-600 text-white ring-emerald-500/15 dark:bg-emerald-500 dark:ring-emerald-500/20'
                  : 'bg-accent-600 text-white ring-accent-500/10 dark:bg-accent-500 dark:ring-accent-500/20'
              }`}
            >
              {asking ? <KeyRound size={26} strokeWidth={2} /> : done ? <Check size={28} strokeWidth={2.5} /> : <Cloud size={28} strokeWidth={2} />}
            </div>
            <h2
              id="backup-offer-title"
              className="relative mx-auto max-w-sm text-balance px-6 text-[22px] font-semibold leading-[1.15] tracking-[-0.025em] text-neutral-900 dark:text-neutral-50"
            >
              {asking && offer.ask ? offer.ask.title : done ? offer.done_title : offer.title}
            </h2>
            {/* Said aloud when it turns into "it is on". */}
            <p aria-live="polite" className="relative mx-auto mt-2 max-w-sm text-balance text-sm leading-relaxed text-neutral-500 dark:text-neutral-400">
              {asking && offer.ask ? offer.ask.body : done ? withDate(offer.done_body, stage.until, language) : offer.body}
            </p>

            {/* Their accounts, by name: what the copy would hold — and, once it
              is up, what it holds. */}
            {named.length > 0 && !asking && (
              <ul className="relative mx-auto mt-3 flex max-w-sm flex-wrap justify-center gap-1.5">
                {named.map(account => (
                  <li
                    key={account.id}
                    className={`flex max-w-[10rem] items-center gap-1 truncate rounded-full border px-2.5 py-0.5 text-xs ${
                      done
                        ? 'border-emerald-300/70 bg-emerald-50 text-emerald-900 dark:border-emerald-500/40 dark:bg-emerald-500/10 dark:text-emerald-200'
                        : 'border-neutral-200 bg-white text-neutral-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-300'
                    }`}
                  >
                    {done && <Check size={12} strokeWidth={2.5} className="flex-shrink-0" aria-hidden />}
                    <span className="truncate">{accountLabel(account)}</span>
                  </li>
                ))}
                {accounts.length > NAMED && (
                  <li className="rounded-full border border-neutral-200 px-2.5 py-0.5 text-xs tabular-nums text-neutral-600 dark:border-neutral-800 dark:text-neutral-400">
                    +{accounts.length - NAMED}
                  </li>
                )}
              </ul>
            )}
          </div>

          <div className="mx-auto max-w-md px-4 pb-4">
            {!done && offer.points.length > 0 && (
              <ul className="mx-auto mt-3 max-w-xs space-y-2.5 [@media(max-height:520px)]:mt-1 [@media(max-height:520px)]:space-y-1.5">
                {offer.points.map(({ icon, text }, i) => {
                  const Icon = ICONS[icon];
                  return (
                    <li key={i} className="flex min-w-0 items-center gap-3 text-sm leading-snug text-neutral-700 dark:text-neutral-300">
                      <span
                        className="flex h-8 w-8 flex-shrink-0 [@media(max-height:520px)]:h-6 [@media(max-height:520px)]:w-6 items-center justify-center rounded-full bg-accent-50 text-accent-600 dark:bg-accent-500/15 dark:text-accent-300"
                        aria-hidden
                      >
                        <Icon size={16} strokeWidth={2} />
                      </span>
                      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
                    </li>
                  );
                })}
              </ul>
            )}

            {done && (
              <div className="mt-1 text-center">
                {code === null ? (
                  <button
                    type="button"
                    onClick={() => void showCode()}
                    className="text-sm font-medium text-accent-700 underline-offset-4 hover:underline dark:text-accent-300"
                  >
                    {offer.code}
                  </button>
                ) : (
                  <div className="mx-auto max-w-sm rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
                    <code className="block select-all font-mono text-sm font-semibold tracking-wider text-neutral-900 dark:text-neutral-100">{code}</code>
                    {!asking && <p className="mt-2 text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">{offer.code_hint}</p>}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* The button stays in view however short the window (the small popup is 320x480). */}
      <div className="bg-white px-4 pb-3 pt-3 dark:bg-neutral-950 [@media(max-height:520px)]:border-t [@media(max-height:520px)]:border-neutral-200 dark:[@media(max-height:520px)]:border-neutral-800">
        <div className="mx-auto max-w-md">
          {stage.at === 'failed' && (
            <p role="alert" className="mb-2 text-center text-sm text-red-600 dark:text-red-400">
              {stage.text}
            </p>
          )}
          <button
            ref={primaryRef}
            type="button"
            onClick={() => (done ? void gotIt() : stage.at === 'failed' && stage.final ? finish('later', 'later') : void turnOn())}
            disabled={stage.at === 'busy'}
            aria-busy={stage.at === 'busy'}
            className="flex h-10 w-full items-center justify-center gap-2 rounded-md bg-accent-600 text-sm font-medium text-white transition-colors hover:bg-accent-700 disabled:opacity-70 dark:bg-accent-500 dark:hover:bg-accent-400"
          >
            {stage.at === 'busy' && <Loader2 size={16} className="animate-spin" aria-hidden />}
            {asking && offer.ask ? offer.ask.yes : done ? offer.done_cta : stage.at === 'failed' && stage.final ? t('common.close') : offer.cta}
          </button>
          {asking && offer.ask && code !== null && (
            <button
              type="button"
              onClick={() => void copyCode()}
              className="mt-2 flex h-10 w-full items-center justify-center gap-2 rounded-md border border-neutral-200 text-sm font-medium text-neutral-700 transition-colors hover:bg-neutral-50 dark:border-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-900"
            >
              {copied && <Check size={16} strokeWidth={2.5} className="text-emerald-600 dark:text-emerald-400" aria-hidden />}
              {copied ? offer.ask.copied : offer.ask.copy}
            </button>
          )}
          {!done && (
            <>
              <button
                type="button"
                onClick={() => finish('later', 'later')}
                disabled={stage.at === 'busy'}
                className="mt-2 flex h-10 w-full items-center justify-center rounded-md border border-neutral-200 text-sm font-medium text-neutral-700 transition-colors hover:bg-neutral-50 disabled:opacity-40 dark:border-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-900"
              >
                {offer.later}
              </button>
              <p className="mt-2 text-center text-[11px] leading-snug text-neutral-400 dark:text-neutral-500">{offer.note}</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
