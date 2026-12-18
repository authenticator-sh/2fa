// The shapes the billing server sends. This is the extension's copy of
// server/src/contract.ts — the server is a separate, private repository —
// and must stay in step with it; unknown fields are ignored, missing ones are
// read as absent.

export type PlanKind = 'sub' | 'life' | 'pass';

export interface DisplayPrice {
  kind: PlanKind;
  interval: 'month' | 'year' | null;
  pass_days: number | null;
  /** Minor units of `currency`; divide by 10^exp. */
  amount: number;
  currency: string;
  exp: 0 | 2 | 3;
  /** USD shown where checkout will convert to the local currency. */
  approx: boolean;
}

/** The marks a paywall point may stand under; drawn by Paywall.tsx. */
export type PaywallIcon = 'infinity' | 'lock' | 'cloud' | 'refresh' | 'laptop';

export interface PaywallPart {
  title: string;
  body: string;
  /** title: a short heading drawn bold over the line; absent in words an admin wrote (then the line alone). */
  points: { icon: PaywallIcon; text: string; title?: string }[];
}

export interface PaywallContent {
  lang: string;
  /** Opened by the limit, an import over it, or Pro in Settings. */
  limit: PaywallPart;
  /** Opened by cloud backup's "Turn on" or its banner. */
  backup: PaywallPart;
  /** "4.8 · 200,000+ users", without the star; null = no line. */
  social: string | null;
  legal: string;
  /** The cloud backup trial's words (billing/backup-trial.ts); null = this install has no trial to speak of. */
  trial: TrialContent | null;
}

/**
 * The cloud backup trial's words, the server's (server lib/policy/paywall.ts
 * TrialContent). `{date}` is filled in here, as a date in the language on screen.
 */
export interface TrialContent {
  /** The full screen after an account is added, and what it says once the copy is up. */
  offer: PaywallPart & {
    cta: string;
    later: string;
    note: string;
    done_title: string;
    done_body: string;
    done_cta: string;
    code: string;
    code_hint: string;
    /**
     * Asked after "Got it": has the recovery code been written down. Null from
     * a server without these words — then "Got it" just closes.
     */
    ask: { title: string; body: string; yes: string; copy: string; copied: string } | null;
  };
  /** The paywall during the trial. */
  keep: PaywallPart;
  /** The paywall once it is over; `unprotected` heads the accounts added since. */
  lapsed: PaywallPart & { unprotected: string };
  /** Settings' row and the line over the accounts. */
  ui: { ending: string; ending_cta: string; until: string; keep: string; off: string; again: string };
}

export interface Policy {
  pid: string;
  free_limit: number | null;
  warn_at: number | null;
  paywall: {
    copy: string;
    plans: string[];
    default_plan: string;
    trial_days: number;
    promo_codes: boolean;
    /**
     * A title and body written on the server, in one interface language. Shown
     * instead of the shipped `copy` when that language is the one on screen.
     */
    text: { lang: string; title: string; body: string } | null;
    /**
     * Every word of the paywall above the plans, and the payment line — the
     * server's, in one interface language (server lib/policy/paywall.ts). The
     * extension ships none of them; null = the paywall cannot be shown.
     */
    content: PaywallContent | null;
  };
  prices: Record<string, DisplayPrice>;
  /**
   * backup_icon: the orange cloud in the header while cloud backup is off (components/CloudSyncIndicator.tsx).
   * backup_tip: with it, a bubble under that cloud saying what it means, a few times (components/BackupTip.tsx).
   */
  ui: { pro_in_settings: boolean; import_partial: boolean; import_free: boolean; backup_icon: boolean; backup_tip: boolean };
  /** The banners the server sets (billing/banner.ts), at most one per place; empty = none. */
  banners: Banner[];
  /** The notifications behind the bell (billing/notices.ts), newest first; empty = none, and no bell. */
  notices: Notice[];
  /** Days of free cloud backup offered after an account is added (billing/backup-trial.ts); 0 = none. */
  backup_trial: number;
  exps: { id: string; layer: string; var: string }[];
  /** When the server signed it (seconds), if it said. */
  iat: number | null;
}

export interface Banner {
  /** Closing hides this id for good on this browser; a new id shows again. */
  id: string;
  /**
   * backup: offers cloud backup; paywall: opens the paywall; url: opens `url`;
   * vault: offers password protection to those with accounts and none yet;
   * phone: opens Move to phone (the app's QR code, then the accounts') for
   * those with accounts not yet moved, where there is a phone app to get.
   */
  action: 'backup' | 'paywall' | 'url' | 'vault' | 'phone';
  /** The top of Settings, or above the list of accounts. */
  place: 'settings' | 'accounts';
  url: string | null;
  /** In one language; null = the shipped words (backup and vault only). */
  text: {
    lang: string;
    eyebrow: string | null;
    title: string;
    cta: string;
    paywall_title: string | null;
    paywall_body: string | null;
  } | null;
}

export interface Notice {
  /** Unread until the bell is opened with it in the list; closing hides this id for good. */
  id: string;
  /** A banner's actions (Banner['action']), shown under the same conditions, or none: words, no button. */
  action: 'backup' | 'paywall' | 'url' | 'vault' | 'none';
  url: string | null;
  /** In one language; null = the shipped words (backup and vault only). */
  text: {
    lang: string;
    title: string;
    body: string;
    /** null only for none. */
    cta: string | null;
    paywall_title: string | null;
    paywall_body: string | null;
  } | null;
}

export interface Entitlement {
  lid: string;
  /** `trial`: a free trial of cloud backup — features ['cloud_backup'] only, not Pro (isPro). */
  kind: 'life' | 'comp' | 'sub' | 'pass' | 'trial';
  features: string[];
  /** When access ends (ms), null for lifetime. */
  until: number | null;
  key_hint: string;
  /** When this token stops being believed (ms) — sooner than `until`. */
  expiresAt: number;
}

/**
 * - `sync-accounts`: accounts that came through Chrome sync were made before
 *   billing — the person's other computer never ran 1.14 (MONETIZATION.md §3.1).
 */
export type LegacySource = 'update' | 'existing-data' | 'sync-marker' | 'backup-file' | 'sync-accounts';

export interface InstallRecord {
  id: string;
  createdAt: number;
  /** When this install came to be, if it happened after billing shipped. */
  installedAt: number | null;
  legacy: boolean;
  legacySrc: LegacySource | null;
}

/** Error codes the API answers with (server/src/contract.ts ApiErrorCode). */
export type ApiErrorCode =
  | 'bad_request'
  | 'rate_limited'
  | 'unknown_install'
  | 'plan_unavailable'
  | 'invalid_key'
  | 'license_inactive'
  | 'device_limit'
  | 'no_license'
  | 'payments_unavailable'
  /** Checkout: the plan's price is not the one this install's last policy showed. */
  | 'price_changed'
  /** Checkout: this install's license already grants Pro — sync, and the entitlement arrives. */
  | 'already_pro'
  /** Cloud backup: no such copy for this license. */
  | 'backup_not_found'
  /** Cloud backup: the license has no current code — turned off, or never on. */
  | 'backup_off'
  /** Cloud backup: not the license's current code. */
  | 'backup_wrong_code'
  /** No cloud backup trial for this install: none offered, or a license held or had. */
  | 'trial_unavailable'
  | 'internal'
  | 'network';
