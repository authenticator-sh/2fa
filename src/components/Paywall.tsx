import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Check, Cloud, Infinity as InfinityIcon, KeyRound, Laptop, Loader2, MailCheck, Star, X, Zap } from 'lucide-react';
import { useEscapeLayer, useReturnFocus } from '@/hooks/useLayer';
import { createT, type Language, type TranslationKey } from '@/utils/i18n';
import { toast } from '@/utils/ui-feedback';
import { activateLicenseKey, recoverLicense, startCheckout } from '@/billing/actions';
import { BillingApiError } from '@/billing/api';
import { isBackupTrigger, type PaywallRequest, type PaywallResult, type PaywallTrigger } from '@/billing/bridge';
import { track } from '@/billing/events';
import { formatPrice, yearlySaving } from '@/billing/format';
import { billingErrorMessage } from '@/billing/messages';
import { BILLING_KEYS, isPro, readEntitlement, readInstall, readPolicy } from '@/billing/state';
import { readUnprotected, trialPhase, withDate, type TrialPhase } from '@/billing/backup-trial';
import { accountLabel } from '@/utils/account-label';
import type { Account } from '@/types';
import { syncBilling, syncFromWorker } from '@/billing/sync';
import type { DisplayPrice, PaywallIcon, Policy } from '@/billing/types';
import { serverTextLanguage } from '@/utils/language';
import { detectHost } from '@/utils/open-mode';

/**
 * The paywall. It takes the whole screen, like Add account: in a 400px popup
 * there is no room for a dialog floating over the list, and this is a
 * decision worth the whole screen.
 *
 * Unlike Add account it has no header bar. A bar with a back arrow says "a
 * place in the app", and spent the top of the screen on the word "Pro"; this
 * is an offer, so it opens on the offer and is dismissed with a cross in its
 * corner. What ModalHeader did for the other screens is done here by hand:
 * Escape leaves, focus starts on the way out and returns to what opened it.
 *
 * The button that pays stays in view however little room the window has (the
 * small popup is 320x480): it sticks to the bottom edge until the plans have
 * scrolled past. Right under it is the promise people worry about in a paid
 * authenticator: every account already here keeps working. The limit only
 * ever stops adding.
 */

interface PaywallProps {
  language: Language;
  request: PaywallRequest;
}

/** Longest "Save N%" a year tile's badge holds whole in the 400px popup; longer ones say "−N%". */
const SAVE_MAX_CHARS = 11;

/** The documents a purchase is made under, in the paywall's last line. */
const DOCUMENTS: [TranslationKey, string][] = [
  ['paywall.privacy', 'https://www.authenticator.sh/privacy'],
  ['paywall.terms', 'https://www.authenticator.sh/terms'],
  ['paywall.refund', 'https://www.authenticator.sh/refund-policy'],
];

/** Opened by the free cloud backup trial (billing/backup-trial.ts): its own words, when they came. */
const isTrialTrigger = (trigger: PaywallTrigger): boolean => trigger === 'backup_keep' || trigger === 'backup_lapsed';

/** At most this many of the accounts the copy lacks are named; the rest are counted. */
const UNPROTECTED_SHOWN = 4;

// Every word above the plans, and the payment line, is the server's
// (policy.paywall.content, 2026-11-03: "the paywall comes wholly from the
// server"). What the extension keeps is the controls: plans, prices, buttons,
// errors. The server sends two sets: the limit's, and the backup's — opened
// from the backup, the three points say how the copy works instead of listing
// Pro's other things (four in five closed that paywall within six seconds
// when they did, October 2026). The marks are drawn here, picked by name.
// Since 1.16.7 the lock is drawn as a shield with a lock and the refresh as a
// bolt ("automatic"), filled, as in the owner's mockup (2026-12-11); the names
// stay the server's.
const ICONS: Record<PaywallIcon, (props: { size: number; className: string }) => ReactElement> = {
  infinity: props => <InfinityIcon {...props} strokeWidth={2} aria-hidden />,
  lock: ShieldLockMark,
  cloud: props => <Cloud {...props} strokeWidth={2} aria-hidden />,
  refresh: props => <Zap {...props} fill="currentColor" strokeWidth={1.5} aria-hidden />,
  laptop: props => <Laptop {...props} strokeWidth={2} aria-hidden />,
};

/** A filled shield with a lock cut out of it. */
function ShieldLockMark({ size, className }: { size: number; className: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden className={className}>
      <path d="M12 2 4 5v6.2c0 5 3.4 9.4 8 10.8 4.6-1.4 8-5.8 8-10.8V5l-8-3Z" fill="currentColor" />
      <rect x="9" y="11" width="6" height="5" rx="1" className="fill-white dark:fill-neutral-900" />
      <path d="M10.2 11V9.6a1.8 1.8 0 0 1 3.6 0V11" fill="none" strokeWidth="1.4" className="stroke-white dark:stroke-neutral-900" />
    </svg>
  );
}

type Failure = { at: 'checkout' | 'key' | 'restore'; text: string };

/** The key and email fields. */
const FIELD =
  'h-9 min-w-0 flex-1 rounded-md border border-neutral-200 bg-white px-3 text-sm text-neutral-900 placeholder:text-neutral-400 transition-shadow focus:border-accent-600 focus:outline-none focus:ring-[3px] focus:ring-accent-600/15 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100 dark:focus:border-accent-300 dark:focus:ring-accent-300/20';

/** Month, year, lifetime, pass: the order the plans stand in, left to right. */
function planOrder(price: DisplayPrice): number {
  if (price.kind === 'sub') return price.interval === 'month' ? 0 : 1;
  return price.kind === 'life' ? 2 : 3;
}

/**
 * The paywall's picture: a glossy shield with a lock, in a soft halo with two
 * faint rings and a few sparkles — what is bought here is that the codes are
 * safe. Drawn, not an image: it follows the theme's blue and costs nothing to
 * load. One paywall is open at a time, so the ids cannot clash.
 */
function ShieldHero() {
  // A four-pointed sparkle centred on (x, y), r from the centre to a tip.
  const sparkle = (x: number, y: number, r: number) => {
    const k = r * 0.28;
    return `M${x} ${y - r} C${x + k * 0.4} ${y - k} ${x + k} ${y - k * 0.4} ${x + r} ${y} C${x + k} ${y + k * 0.4} ${x + k * 0.4} ${y + k} ${x} ${y + r} C${x - k * 0.4} ${y + k} ${x - k} ${y + k * 0.4} ${x - r} ${y} C${x - k} ${y - k * 0.4} ${x - k * 0.4} ${y - k} ${x} ${y - r} Z`;
  };
  const shield = 'M80 12 C91 19 102 21.5 110 21.5 V48 C110 67 98 80.5 80 88 C62 80.5 50 67 50 48 V21.5 C58 21.5 69 19 80 12 Z';
  return (
    <svg viewBox="0 0 160 100" aria-hidden className="mx-auto block h-[100px] w-[160px] overflow-visible [@media(max-height:620px)]:h-[68px] [@media(max-height:620px)]:w-[109px]">
      <defs>
        <radialGradient id="pw-halo" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" className="[stop-color:#4C8DF6] [stop-opacity:0.28] dark:[stop-color:#8AB4F8] dark:[stop-opacity:0.22]" />
          <stop offset="1" className="[stop-color:#4C8DF6] [stop-opacity:0] dark:[stop-color:#8AB4F8]" />
        </radialGradient>
        <linearGradient id="pw-shield" x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0" className="[stop-color:#6AA6FF] dark:[stop-color:#8AB4F8]" />
          <stop offset="0.55" className="[stop-color:#2F7BF0] dark:[stop-color:#4C8DF6]" />
          <stop offset="1" className="[stop-color:#1556C2] dark:[stop-color:#1F63D6]" />
        </linearGradient>
        <linearGradient id="pw-sheen" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.45" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="pw-lock" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff" />
          <stop offset="1" stopColor="#DCE8FD" />
        </linearGradient>
        <filter id="pw-shadow" x="-40%" y="-30%" width="180%" height="180%">
          <feDropShadow dx="0" dy="6" stdDeviation="6" floodColor="#1A5FD0" floodOpacity="0.35" />
        </filter>
        <clipPath id="pw-clip">
          <path d={shield} />
        </clipPath>
      </defs>

      {/* Halo, and rings that spread from the shield one after another
          (globals.css pw-ripple); standing still, one faint ring. */}
      <circle cx="80" cy="50" r="50" fill="url(#pw-halo)" />
      {[0, 1.2, 2.4].map((delay, i) => (
        <circle
          key={i}
          cx="80"
          cy="50"
          r={38}
          fill="none"
          strokeWidth="1.25"
          vectorEffect="non-scaling-stroke"
          className={`pw-ripple stroke-accent-500/50 dark:stroke-accent-300/60 ${i > 0 ? 'motion-reduce:hidden' : ''}`}
          style={{ animationDelay: `${delay}s` }}
        />
      ))}

      {/* The shield: gradient body, light from the top left, a fine inner edge. */}
      <path d={shield} fill="url(#pw-shield)" filter="url(#pw-shadow)" />
      <g clipPath="url(#pw-clip)">
        <path d="M44 6 H80 V96 H44 Z" fill="url(#pw-sheen)" />
      </g>
      <path
        d="M80 16.5 C90 22.5 99.5 25 106 25.3 V48 C106 64.8 95.6 76.8 80 83.6 C64.4 76.8 54 64.8 54 48 V25.3 C60.5 25 70 22.5 80 16.5 Z"
        fill="none"
        stroke="#fff"
        strokeOpacity="0.28"
        strokeWidth="1"
      />

      {/* The lock. */}
      <path d="M72.5 46 V40.5 a7.5 7.5 0 0 1 15 0 V46" fill="none" stroke="#fff" strokeWidth="3.6" strokeLinecap="round" />
      <rect x="68" y="45" width="24" height="19" rx="4.5" fill="url(#pw-lock)" />
      <circle cx="80" cy="53" r="2.6" className="fill-accent-700" />
      <rect x="78.9" y="54" width="2.2" height="5" rx="1.1" className="fill-accent-700" />

      {/* Sparkles, each twinkling to its own beat (globals.css pw-twinkle). */}
      <path d={sparkle(124, 20, 6)} className="pw-twinkle fill-accent-500 dark:fill-accent-300" />
      <path d={sparkle(134, 34, 3)} className="pw-twinkle fill-accent-500/60 dark:fill-accent-300/60" style={{ animationDelay: '0.9s', animationDuration: '2.1s' }} />
      <path d={sparkle(36, 70, 4)} className="pw-twinkle fill-accent-500/70 dark:fill-accent-300/70" style={{ animationDelay: '1.6s', animationDuration: '3s' }} />
    </svg>
  );
}

function planLabel(price: DisplayPrice): TranslationKey {
  if (price.kind === 'life') return 'paywall.planLife';
  if (price.kind === 'pass') return 'paywall.planPass';
  return price.interval === 'month' ? 'paywall.planMonth' : 'paywall.planYear';
}

export default function Paywall({ language, request }: PaywallProps) {
  const t = createT(language);
  const locale = language;
  const [policy, setPolicy] = useState<Policy | null | 'loading'>('loading');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState<'checkout' | 'key' | 'restore' | null>(null);
  // Shown where it happened: a refused key under the key field, not under a
  // pay button that may be a screen away from it.
  const [error, setError] = useState<Failure | null>(null);
  const [panel, setPanel] = useState<'none' | 'key' | 'restore'>('none');
  const [key, setKey] = useState('');
  const [email, setEmail] = useState('');
  // The address a key was just mailed to; while set, it stands where the form was.
  const [sentTo, setSentTo] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const openedAt = useRef(Date.now());
  const viewed = useRef(false);
  const settled = useRef(false);
  const closeRecorded = useRef(false);
  // The free trial's state, for the words of the two paywalls it opens; and
  // after it ended, the accounts the copy lacks.
  const [phase, setPhase] = useState<TrialPhase | null>(null);
  const [unprotected, setUnprotected] = useState<Account[]>([]);
  useEffect(() => {
    if (!isTrialTrigger(request.trigger)) return;
    void trialPhase().then(setPhase);
    if (request.trigger === 'backup_lapsed') void readUnprotected().then(setUnprotected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const load = async (allowSync: boolean) => {
    setPolicy('loading');
    const install = await readInstall();
    let current = install ? await readPolicy(install.id) : null;
    // No words, or words in a language switched away from since the last
    // check-in (each check-in tells the server the language on screen): ask
    // once. If the language still differs, the server's words are shown as
    // they are — there are no others.
    if ((!current || current.paywall.plans.length === 0 || !current.paywall.content || current.paywall.content.lang !== serverTextLanguage(language)) && allowSync) {
      // Urgent: a forced sync is skipped within 20 s of the last one, and the
      // last one is often seconds old — the popup's own open, or the language
      // just switched. Skipped, it left the server's words in the old
      // language under the new one's buttons (owner, 2026-12-11: English
      // title and points over Russian plans). Asked only when the words are
      // missing or in another language, so not on every open.
      await syncBilling({ force: true, urgent: true });
      const again = await readInstall();
      current = again ? await readPolicy(again.id) : null;
    }
    setPolicy(current && current.paywall.content && current.paywall.plans.some(id => current!.prices[id]) ? current : null);
  };

  useEffect(() => {
    void load(true);
    // Read by the review prompt: nobody is asked for a rating right after a paywall.
    void chrome.storage.local.set({ [BILLING_KEYS.paywallSeenAt]: Date.now() }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const plans = useMemo(
    () => (policy && policy !== 'loading' ? policy.paywall.plans.filter(id => policy.prices[id]) : []),
    [policy],
  );
  // Drawn month, year, lifetime whatever order the server lists them in; the
  // one chosen first is still the server's default_plan.
  const orderedPlans = useMemo(
    () => (policy && policy !== 'loading' ? [...plans].sort((a, b) => planOrder(policy.prices[a]!) - planOrder(policy.prices[b]!)) : []),
    [policy, plans],
  );

  useEffect(() => {
    if (!policy || policy === 'loading') return;
    if (!selected || !plans.includes(selected)) {
      setSelected(plans.includes(policy.paywall.default_plan) ? policy.paywall.default_plan : plans[0] ?? '');
    }
    if (!viewed.current) {
      viewed.current = true;
      // Handed to the worker at once, with the limit_blocked before it: a popup
      // closed by clicking away never gets to its close (nothing after that
      // runs), and those who leave right after the wall are the ones the
      // experiments' uninstall check is about.
      void track('paywall_view', {
        trigger: request.trigger,
        copy: bannerPaywallText(policy)
          ? 'banner'
          : isTrialTrigger(request.trigger) && policy.paywall.content?.trial
            ? request.trigger === 'backup_keep'
              ? 'trial_keep'
              : 'trial_lapsed'
            : isBackupTrigger(request.trigger)
              ? 'backup'
              : policy.paywall.text?.lang === serverTextLanguage(language)
                ? 'custom'
                : policy.paywall.copy,
        plans: plans.join(','),
        ...(request.banner ? { banner: request.banner } : {}),
      }).then(() => syncFromWorker());
    }
  }, [policy, plans, selected, request.trigger]);

  /**
   * The close, recorded once. For Checkout that happens before its tab opens
   * (see checkout below): in the popup nothing after that moment runs.
   */
  const recordClose = (result: PaywallResult): Promise<void> => {
    if (closeRecorded.current) return Promise.resolve();
    closeRecorded.current = true;
    return track('paywall_close', {
      trigger: request.trigger,
      result,
      seconds_open: Math.round((Date.now() - openedAt.current) / 1000),
    });
  };

  const finish = (result: PaywallResult) => {
    if (settled.current) return;
    settled.current = true;
    // Left without Pro (closed, or off to a Checkout not yet paid): the iPhone
    // banner keeps away for a day (BILLING_KEYS.backupPaywallLeftAt).
    if (isBackupTrigger(request.trigger) && result !== 'activated') {
      void chrome.storage.local.set({ [BILLING_KEYS.backupPaywallLeftAt]: Date.now() }).catch(() => {});
    }
    // Closed only once the event is on disk: a popup shut right after would
    // otherwise take it along, and the funnel would show a paywall nobody left.
    // track() never throws, so this always resolves — a few milliseconds late.
    void recordClose(result).finally(() => {
      request.resolve(result);
      // This visit's events go out now, not with tomorrow's check-in. Spaced
      // and locked like any forced sync, and silent when it fails. After
      // Checkout the service worker was asked already: a popup does not live
      // to hear the answer.
      // Urgent: the open already checked in seconds ago (the view and the block), and the close must not wait a day.
      if (result !== 'checkout') void syncBilling({ force: true, urgent: true });
    });
  };

  /**
   * Privacy, Terms, Refunds: a tab of the site. In the popup the browser shuts
   * the popup as it opens, so first what finish() would leave behind — the
   * close on disk, the iPhone banner's day, the worker asked to send — or the
   * funnel shows a paywall nobody left. A button, not a link: the Mac and
   * iPhone apps open a web page only through chrome.tabs.create.
   */
  const openDocument = async (url: string) => {
    if (detectHost() === 'popup' && !settled.current) {
      if (isBackupTrigger(request.trigger)) await chrome.storage.local.set({ [BILLING_KEYS.backupPaywallLeftAt]: Date.now() }).catch(() => {});
      await recordClose('closed');
      await syncFromWorker().catch(() => {});
    }
    void chrome.tabs.create({ url });
  };

  /** Pro reached this install while the paywall stood open: nothing is left to buy. */
  const proOn = () => {
    if (settled.current) return;
    toast('success', t('billing.activated'));
    finish('activated');
  };

  /** The paywall words of the banner or notification that opened this paywall, in the language on screen. */
  function bannerPaywallText(current: Policy): { title: string; body: string } | null {
    const banner = current.banners.find(b => b.id === request.banner) ?? current.notices.find(n => n.id === request.banner);
    if (!banner || banner.text?.lang !== serverTextLanguage(language)) return null;
    return banner.text.paywall_title && banner.text.paywall_body ? { title: banner.text.paywall_title, body: banner.text.paywall_body } : null;
  }

  const holdsPro = async () => {
    const install = await readInstall();
    // Pro, not a cloud backup trial: the trial is what this paywall is often opened to end.
    return !!install && isPro(await readEntitlement(install.id));
  };

  // A license can land while the paywall is open — a key typed on another of
  // the person's browsers comes through Chrome sync, a purchase finishes in
  // another tab. Left open, the paywall sold Pro to someone who had it
  // (2026-10-08: a checkout 42 s after the license arrived).
  useEffect(() => {
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local' || !changes[BILLING_KEYS.entitlement]?.newValue) return;
      void holdsPro().then(on => {
        if (on) proOn();
      });
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const fromBackup = isBackupTrigger(request.trigger);
  const content = policy && policy !== 'loading' ? policy.paywall.content : null;
  // The trial's own words when it opened this, with its date: "ends on 6
  // January", "off since 6 January". Without them (an older policy, a trial
  // the server no longer speaks of) the backup paywall's.
  const trialPart = (() => {
    const words = content?.trial;
    if (!words || !phase) return null;
    if (request.trigger === 'backup_keep' && phase.kind === 'on') return { ...words.keep, body: withDate(words.keep.body, phase.until, language) };
    if (request.trigger === 'backup_lapsed' && phase.kind === 'lapsed') return { ...words.lapsed, body: withDate(words.lapsed.body, phase.since, language) };
    return null;
  })();
  const part = content ? (trialPart ?? (fromBackup ? content.backup : content.limit)) : null;
  const unprotectedLine = request.trigger === 'backup_lapsed' && trialPart && unprotected.length > 0 ? content?.trial?.lapsed.unprotected : null;
  // Words the banner that opened this paywall brought with it: they win over
  // the paywall's own, being about the very thing the person clicked.
  const fromBanner = policy && policy !== 'loading' ? bannerPaywallText(policy) : null;
  const title = fromBanner?.title ?? part?.title ?? '';
  const body = fromBanner?.body ?? part?.body ?? '';
  const prices = policy && policy !== 'loading' ? policy.prices : {};
  const monthly = Object.values(prices).find(p => p.kind === 'sub' && p.interval === 'month');
  const selectedPrice = prices[selected];

  // What the header bar does on the other full-screen flows (see ModalHeader).
  // In the popup an unhandled Escape closes the whole window.
  useEscapeLayer(() => finish('closed'));
  useReturnFocus();
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // The key and email forms open below the fold of a short window; without
  // this the link that opened one appeared to do nothing.
  useEffect(() => {
    if (panel !== 'none' && error?.at !== 'checkout') panelRef.current?.scrollIntoView({ block: 'nearest' });
  }, [panel, sentTo, error]);

  // An opened form takes the focus: it stands above the button that opened it,
  // and the key link that opens the other one goes away when clicked.
  useEffect(() => {
    if (panel !== 'none') panelRef.current?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true });
  }, [panel]);

  const showPanel = (next: 'key' | 'restore') => {
    setPanel(panel === next ? 'none' : next);
    setError(null);
    setSentTo(null);
  };

  const checkout = async () => {
    if (!selected || busy) return;
    setBusy('checkout');
    setError(null);
    void track('plan_select', { plan: selected, trigger: request.trigger });
    try {
      await startCheckout(selected, request.trigger, {
        shown: selectedPrice ? { amount: selectedPrice.amount, currency: selectedPrice.currency, approx: selectedPrice.approx } : undefined,
        banner: request.banner,
        // The last moment a popup is alive: the close goes on disk, the
        // blocked account is kept for when Pro arrives, and the worker —
        // which outlives the popup — sends this visit's events.
        beforeOpen: async () => {
          await recordClose('checkout');
          await request.beforeCheckout?.();
          await syncFromWorker();
        },
      });
      // A popup is closed by the browser as the tab opens; in the side panel
      // or the floating window this is what the person sees.
      toast('info', t('paywall.checkoutOpened'));
      finish('checkout');
    } catch (e) {
      if (e instanceof BillingApiError && e.code === 'price_changed') {
        // What Checkout would charge is not what is on screen. Never charged
        // silently, never retried behind the person's back: the new prices
        // come from a fresh policy, and they decide again.
        await syncBilling({ force: true, urgent: true });
        await load(false);
        setError({ at: 'checkout', text: t('paywall.priceChanged') });
      } else if (e instanceof BillingApiError && e.code === 'already_pro') {
        // The server knows of a license here that this install has not heard
        // of yet: fetch it, and the paywall has nothing more to do.
        await syncBilling({ force: true, urgent: true });
        if (await holdsPro()) {
          proOn();
          return;
        }
        setError({ at: 'checkout', text: billingErrorMessage(e, t) });
      } else {
        setError({ at: 'checkout', text: billingErrorMessage(e, t) });
      }
      setBusy(null);
    }
  };

  const activate = async () => {
    if (!key.trim() || busy) return;
    setBusy('key');
    setError(null);
    try {
      await activateLicenseKey(key);
      proOn();
    } catch (e) {
      setError({ at: 'key', text: billingErrorMessage(e, t) });
      setBusy(null);
    }
  };

  const restore = async () => {
    // The same test the browser applies to the field (which stops the form on
    // anything worse, with its own message); the server has the last word.
    if (!/^[^\s@]+@[^\s@]+$/.test(email.trim()) || busy) return;
    setBusy('restore');
    setError(null);
    try {
      await recoverLicense(email.trim());
      // The answer takes the form's place. Printed elsewhere on the screen it
      // went unseen, the button looked as if it had done nothing, and it was
      // pressed again — into the server's limit of three letters an hour.
      setSentTo(email.trim());
    } catch (e) {
      setError({ at: 'restore', text: billingErrorMessage(e, t) });
    } finally {
      setBusy(null);
    }
  };

  // Only for an import, where it explains the "add N free" button. A single
  // blocked add gets no line: "the free plan holds 6, and you have 7" only
  // counted at the person (owner, 2026-10-04).
  const limitLine = (() => {
    const l = request.limit;
    if (!l) return null;
    if (l.wouldAdd > 1 || request.trigger === 'file' || request.trigger === 'migration' || request.trigger === 'uri') {
      return l.remaining > 0 ? t('paywall.importOver', l.wouldAdd, l.remaining) : t('paywall.importNoRoom', l.wouldAdd);
    }
    return null;
  })();

  const priceLine = (price: DisplayPrice): string => {
    const amount = formatPrice(price, locale);
    if (price.kind === 'sub') return t(price.interval === 'month' ? 'paywall.perMonth' : 'paywall.perYear', amount);
    return t('paywall.once', amount);
  };

  /** The price on a plan's tile: by the month or the year, or the amount once. */
  const tilePrice = (price: DisplayPrice): string => (price.kind === 'sub' ? priceLine(price) : formatPrice(price, locale));


  const trialDays = policy && policy !== 'loading' ? policy.paywall.trial_days : 0;

  const failure = (at: Failure['at']) =>
    error?.at === at && (
      <p role="alert" className="mt-2 text-center text-sm text-red-600 dark:text-red-400">
        {error.text}
      </p>
    );

  // The Vercel look in the app's own blue: one surface, neutral greys, hairline
  // borders, and blue only where something is chosen or done — the selected
  // plan, the button that pays, the marks. No other colour but red for errors.
  return (
    <div className="fixed inset-0 z-[60] flex flex-col bg-white dark:bg-neutral-950 anim-sheet" role="dialog" aria-modal="true" aria-labelledby="paywall-title">
      <button
        ref={closeRef}
        type="button"
        onClick={() => finish('closed')}
        aria-label={t('common.close')}
        title={t('common.close')}
        className="absolute end-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-md text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
      >
        <X size={18} aria-hidden />
      </button>

      <div className="min-h-0 flex-1 overflow-y-auto motion-safe:animate-[toastIn_0.2s_ease-out]">
        {/* Centred top to bottom when it all fits; scrolled from the top when not. */}
        <div className="flex min-h-full flex-col justify-center">
        <div className="relative px-5 pb-3 pt-6 text-center [@media(max-height:520px)]:pb-2 [@media(max-height:520px)]:pt-4">
          {/* A dot grid that fades out under the title: texture, not colour. */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle,rgba(0,0,0,0.08)_1px,transparent_1px)] [background-size:14px_14px] [mask-image:linear-gradient(to_bottom,black,transparent_85%)] dark:bg-[radial-gradient(circle,rgba(255,255,255,0.09)_1px,transparent_1px)]"
          />
          {/* The small popup is 480px tall: there the picture gives its place to the plans; up to 620px it is drawn smaller. */}
          {/* The disc alone: on white the logo's white tile only drew an outline of nothing. */}
          <div className="relative mb-2 [@media(max-height:480px)]:hidden">
            <ShieldHero />
          </div>
          {/* Room for the cross: a long title must wrap before it reaches the corner. */}
          <h2
            id="paywall-title"
            className="relative mx-auto max-w-sm text-balance px-6 [word-break:auto-phrase] text-[28px] font-bold leading-[1.1] tracking-[-0.03em] text-neutral-900 dark:text-neutral-50 [@media(max-height:520px)]:text-[22px]"
          >
            {title}
          </h2>
          {/* Under the title, small: the store rating and how many use it
              (server policy social_proof; the numbers and words are its). */}
          <p className="relative mx-auto mt-2.5 max-w-sm text-balance [word-break:auto-phrase] text-[15px] leading-relaxed text-neutral-500 dark:text-neutral-400 [@media(max-height:520px)]:text-[13px] [@media(max-height:520px)]:leading-snug">
            {body}
          </p>
          {/* The store rating and how many use it, as a badge under the words
              (server policy social_proof; the numbers and words are its). */}
          {content?.social && (
            <p className="relative mx-auto mt-3 inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-[13px] font-medium tabular-nums text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
              <Star size={15} fill="currentColor" strokeWidth={0} className="flex-shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
              {content.social}
            </p>
          )}
          {/* The accounts the copy lacks: what the end of the trial costs, by name. */}
          {unprotectedLine && (
            <div className="relative mx-auto mt-3 max-w-sm">
              <p className="text-xs font-medium text-neutral-700 dark:text-neutral-300">{unprotectedLine}</p>
              <ul className="mt-1.5 flex flex-wrap justify-center gap-1.5">
                {unprotected.slice(0, UNPROTECTED_SHOWN).map(account => (
                  <li
                    key={account.id}
                    className="max-w-[10rem] truncate rounded-full border border-amber-300/70 bg-amber-50 px-2.5 py-0.5 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200"
                  >
                    {accountLabel(account)}
                  </li>
                ))}
                {unprotected.length > UNPROTECTED_SHOWN && (
                  <li className="rounded-full border border-neutral-200 px-2.5 py-0.5 text-xs tabular-nums text-neutral-600 dark:border-neutral-800 dark:text-neutral-400">
                    +{unprotected.length - UNPROTECTED_SHOWN}
                  </li>
                )}
              </ul>
            </div>
          )}
          {limitLine && (
            <p className="relative mx-auto mt-2.5 inline-flex max-w-sm items-center gap-2 rounded-full border border-neutral-200 bg-white px-3 py-1 text-xs leading-snug text-neutral-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-300">
              <span aria-hidden className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-accent-600 dark:bg-accent-300" />
              <span>{limitLine}</span>
            </p>
          )}
        </div>

        {/* A column, not the width of the window: the scan page is a whole tab,
            and the side panel can be dragged as wide as one. */}
        <div className="mx-auto max-w-md px-4 pb-4">
          {/* Three across in one tinted card, hairlines between: a mark and a
              short title each (owner's mockup, 2026-12-11). The title is the
              server's point title; a point without one (words an admin wrote)
              shows its line instead. The columns are 88px in the small popup,
              and one word can be wider than that, so long words are
              hyphenated, or broken where no dictionary has the language. */}
          {part && part.points.length > 0 && (
            <ul
              className={`mb-5 mt-1 grid divide-x divide-neutral-200 rounded-2xl bg-accent-50/70 py-4 rtl:divide-x-reverse dark:divide-neutral-800 dark:bg-neutral-900 [@media(max-height:520px)]:mb-3 [@media(max-height:520px)]:py-2.5 ${
                part.points.length === 1 ? 'grid-cols-1' : part.points.length === 2 ? 'grid-cols-2' : 'grid-cols-3'
              }`}
            >
              {part.points.map(({ icon, text, title: heading }, i) => {
                const Icon = ICONS[icon];
                return (
                  <li key={i} className="flex min-w-0 flex-col items-center gap-1.5 px-2 text-center">
                    <Icon size={24} className="flex-shrink-0 text-accent-600 dark:text-accent-300" />
                    <span
                      lang={content?.lang}
                      className="max-w-full hyphens-auto text-balance [word-break:auto-phrase] text-sm font-semibold leading-tight text-neutral-900 [hyphenate-limit-chars:7_3_3] [overflow-wrap:anywhere] dark:text-neutral-100 [@media(max-width:359px)]:text-xs"
                    >
                      {heading ?? text}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}

          {/* No "How cloud backup works" link here (owner, 2026-12-11): a tab
              opened from the popup closes it, the paywall with it, and the
              link sat above the plans as the easiest way out. It is in
              Settings → Backup and on the screen after backup is turned on. */}

          {policy === 'loading' && (
            <div className="flex justify-center py-6 text-neutral-400" aria-busy="true">
              <Loader2 size={20} className="animate-spin" />
            </div>
          )}

          {policy === null && (
            <div className="rounded-lg border border-neutral-200 p-3 text-center text-sm text-neutral-600 dark:border-neutral-800 dark:text-neutral-300">
              <p>{t('paywall.unavailable')}</p>
              <button
                type="button"
                onClick={() => void load(true)}
                className="mt-2 text-sm font-medium text-accent-700 underline-offset-4 hover:underline dark:text-accent-300"
              >
                {t('paywall.retry')}
              </button>
            </div>
          )}

          {/* The plans side by side — month, year, lifetime — the chosen one in
              blue, the year's saving over its tile. What the chosen plan means
              ("billed yearly", "pay once") is the one line under them. */}
          {policy && policy !== 'loading' && (
            <>
              <div
                role="radiogroup"
                aria-labelledby="paywall-title"
                className={`grid gap-2 pt-2.5 ${orderedPlans.length === 1 ? 'grid-cols-1' : orderedPlans.length === 2 || orderedPlans.length === 4 ? 'grid-cols-2' : 'grid-cols-3'}`}
              >
                {orderedPlans.map(id => {
                  const price = prices[id]!;
                  const active = id === selected;
                  const saving = price.kind === 'sub' && price.interval === 'year' ? yearlySaving(price, monthly) : null;
                  return (
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      aria-label={[t(planLabel(price)), priceLine(price), saving !== null ? t('paywall.save', saving) : ''].filter(Boolean).join(', ')}
                      onClick={() => setSelected(id)}
                      className={`relative flex min-w-0 flex-col items-center justify-center rounded-xl border px-1.5 pb-2.5 pt-3 text-center [@media(max-width:359px)]:px-0.5 transition-[border-color,box-shadow,background-color] ${
                        active
                          ? 'border-accent-600 bg-accent-50 shadow-[0_0_0_1px_#1a73e8] dark:border-accent-300 dark:bg-accent-500/15 dark:shadow-[0_0_0_1px_#8AB4F8]'
                          : 'border-neutral-200 bg-white hover:border-neutral-400 dark:border-neutral-800 dark:bg-neutral-950 dark:hover:border-neutral-600'
                      }`}
                    >
                      {/* The chosen one also carries a tick: outlined, not filled, it
                          must not be taken for the blue button under it. */}
                      {active && (
                        <span aria-hidden className="absolute end-1.5 top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-accent-600 text-white dark:bg-accent-300 dark:text-neutral-950">
                          <Check size={11} strokeWidth={3.2} />
                        </span>
                      )}
                      {saving !== null && (
                        <span className="absolute -top-2.5 left-1/2 max-w-[calc(100%-8px)] -translate-x-1/2 truncate whitespace-nowrap rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white ring-2 ring-white dark:bg-emerald-600 dark:ring-neutral-950">
                          {/* "ВЫГОДА 58%" is wider than a tile of the small popup: there the number alone.
                              So everywhere for the long ones — "ÉCONOMISEZ 58 %", "RISPARMI IL 58%"
                              lost the number to the ellipsis in the 400px popup. */}
                          {t('paywall.save', saving).length > SAVE_MAX_CHARS ? (
                            <span className="tabular-nums">−{saving}%</span>
                          ) : (
                            <>
                              <span className="[@media(max-width:359px)]:hidden">{t('paywall.save', saving)}</span>
                              <span className="hidden tabular-nums [@media(max-width:359px)]:inline">−{saving}%</span>
                            </>
                          )}
                        </span>
                      )}
                      <span className={`max-w-full truncate text-[15px] font-semibold [@media(max-width:359px)]:text-[12.5px] [@media(max-width:359px)]:tracking-tight ${active ? 'text-accent-700 dark:text-accent-300' : 'text-neutral-900 dark:text-neutral-100'}`}>
                        {t(planLabel(price))}
                      </span>
                      {/* In the small popup a tile is 88px: "$2.99 / month" broke in
                          two, so there the amount alone — the plan's name says per what. */}
                      <span className={`mt-0.5 max-w-full truncate text-xs tabular-nums [@media(max-width:359px)]:hidden ${active ? 'text-accent-700/80 dark:text-accent-300/80' : 'text-neutral-500 dark:text-neutral-400'}`}>
                        {tilePrice(price)}
                      </span>
                      <span className={`mt-0.5 hidden max-w-full whitespace-nowrap text-[13px] font-medium tabular-nums [@media(max-width:359px)]:block ${active ? 'text-accent-700 dark:text-accent-300' : 'text-neutral-600 dark:text-neutral-300'}`}>
                        {formatPrice(price, locale)}
                      </span>
                    </button>
                  );
                })}
              </div>
              {/* Only a free trial gets a line under the plans; "$1.25 a month,
                  billed yearly" went (owner, 2026-12-11). */}
              {selectedPrice && selectedPrice.kind === 'sub' && trialDays > 0 && (
                <p className="mt-2 text-center text-xs text-neutral-500 dark:text-neutral-400">{t('paywall.trial', trialDays, priceLine(selectedPrice))}</p>
              )}
            </>
          )}

          <div className="sticky bottom-0 -mx-4 bg-gradient-to-t from-white from-85% to-white/0 px-4 pb-3 pt-3.5 dark:from-neutral-950 dark:to-neutral-950/0">
            {policy && policy !== 'loading' && (
              <button
                type="button"
                onClick={() => void checkout()}
                disabled={!selected || busy !== null}
                className="flex min-h-[48px] w-full flex-wrap items-center justify-center gap-x-2 rounded-full bg-accent-600 px-4 py-2.5 text-[15px] font-medium text-white transition-colors hover:bg-accent-700 disabled:opacity-60"
              >
                {busy === 'checkout' && <Loader2 size={16} className="animate-spin" aria-hidden />}
                {busy === 'checkout' ? t('paywall.opening') : t('pro.get')}
                {/* The button can be on screen while the plans are not, so it names
                    what it charges. Not with a trial: nothing is charged today, and
                    the plan row is where that is spelled out. */}
                {busy !== 'checkout' && selectedPrice && !(selectedPrice.kind === 'sub' && trialDays > 0) && (
                  <span className="font-normal tabular-nums text-white/75">
                    <span aria-hidden>· </span>
                    {priceLine(selectedPrice)}
                  </span>
                )}
              </button>
            )}

            {request.allowPartial && request.limit && request.limit.remaining > 0 && (
              <button
                type="button"
                onClick={() => finish('partial')}
                disabled={busy !== null}
                className="mt-2 min-h-[40px] w-full rounded-lg border border-neutral-200 bg-white px-4 py-2 text-sm font-medium text-neutral-900 transition-colors hover:bg-neutral-50 disabled:opacity-60 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100 dark:hover:bg-neutral-900"
              >
                {t('paywall.addFree', request.limit.remaining)}
              </button>
            )}

            {failure('checkout')}

          </div>

          <div ref={panelRef}>
            {panel === 'key' && (
              <>
                <form
                  className="mt-3 flex gap-2"
                  onSubmit={e => {
                    e.preventDefault();
                    void activate();
                  }}
                >
                  <input
                    value={key}
                    onChange={e => setKey(e.target.value)}
                    placeholder={t('paywall.keyPlaceholder')}
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={t('paywall.haveKey')}
                    className={`${FIELD} font-mono uppercase placeholder:font-sans placeholder:normal-case`}
                  />
                  <button
                    type="submit"
                    disabled={!key.trim() || busy !== null}
                    className="h-9 flex-shrink-0 rounded-md bg-accent-600 px-3 text-sm font-medium text-white transition-colors hover:bg-accent-700 disabled:opacity-60"
                  >
                    {busy === 'key' ? <Loader2 size={16} className="animate-spin" aria-hidden /> : t('paywall.activate')}
                  </button>
                </form>
                {failure('key')}
              </>
            )}

            {panel === 'restore' && sentTo && (
              <div
                role="status"
                className="mt-3 flex items-start gap-2 rounded-lg border border-neutral-200 px-3 py-2.5 text-sm leading-snug text-neutral-700 dark:border-neutral-800 dark:text-neutral-300"
              >
                <MailCheck size={16} className="mt-0.5 flex-shrink-0 text-accent-600 dark:text-accent-300" aria-hidden />
                <span className="min-w-0">
                  {t('paywall.restoreSent')}
                  <span className="mt-0.5 block break-all font-medium text-neutral-900 dark:text-neutral-100" dir="ltr">
                    {sentTo}
                  </span>
                </span>
              </div>
            )}

            {panel === 'restore' && !sentTo && (
              <form
                className="mt-3"
                onSubmit={e => {
                  e.preventDefault();
                  void restore();
                }}
              >
                <p className="mb-2 text-xs text-neutral-500 dark:text-neutral-400">{t('paywall.restoreHint')}</p>
                <div className="flex gap-2">
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    placeholder={t('paywall.emailPlaceholder')}
                    aria-label={t('paywall.restore')}
                    className={FIELD}
                  />
                  <button
                    type="submit"
                    disabled={busy !== null}
                    className="h-9 flex-shrink-0 rounded-md border border-neutral-200 bg-white px-3 text-sm font-medium text-neutral-900 transition-colors hover:bg-neutral-50 disabled:opacity-60 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100 dark:hover:bg-neutral-900"
                  >
                    {busy === 'restore' ? <Loader2 size={16} className="animate-spin" aria-hidden /> : t('paywall.send')}
                  </button>
                </div>
                {failure('restore')}
                {/* The other way back to a purchase: the key from the letter. */}
                <button
                  type="button"
                  onClick={() => showPanel('key')}
                  className="mt-2.5 flex items-center gap-1.5 text-xs text-neutral-500 transition-colors hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
                >
                  <KeyRound size={13} aria-hidden />
                  {t('paywall.haveKey')}
                </button>
              </form>
            )}
          </div>

          {/* No payment line under the links since 1.16.7 (owner, 2026-12-11):
              the server still sends content.legal for older builds. In its
              place the documents a purchase is made under, small. */}
          {/* "Restore a purchase" stands with them (owner, 2026-12-11): it
              opens the email form, and the license key is one link inside it. */}
          <p className="mt-4 flex flex-wrap justify-center gap-x-4 gap-y-1 text-xs text-neutral-500 dark:text-neutral-400">
            <button
              type="button"
              onClick={() => showPanel('restore')}
              aria-expanded={panel === 'restore' || panel === 'key'}
              className="underline-offset-2 hover:text-neutral-800 hover:underline dark:hover:text-neutral-200"
            >
              {t('paywall.restore')}
            </button>
            {DOCUMENTS.map(([key, url]) => (
              <button
                key={key}
                type="button"
                onClick={() => void openDocument(url)}
                className="underline-offset-2 hover:text-neutral-800 hover:underline dark:hover:text-neutral-200"
              >
                {t(key)}
              </button>
            ))}
          </p>
        </div>
        </div>
      </div>
    </div>
  );
}
