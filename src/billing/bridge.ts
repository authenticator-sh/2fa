// The paywall as a request any module can make — the popup, the add dialog,
// the importer, the scan page — and <PaywallHost/> renders. The same shape as
// utils/ui-feedback.ts, for the same reason: the callers are spread across
// components that share no parent worth threading a callback through.

/**
 * Where the paywall was opened from; `backup` is cloud backup's "Turn on" in
 * Settings, for anyone without Pro, `backup_banner` a server banner offering
 * the same, `backup_header` the orange cloud in the header while it is off, and `banner` a server banner that opens the paywall itself.
 * `backup_keep` keeps the free cloud backup trial going (its last days' line,
 * Settings) and `backup_lapsed` turns it back on once it is over
 * (billing/backup-trial.ts).
 */
export type PaywallTrigger =
  | 'form'
  | 'qr'
  | 'migration'
  | 'file'
  | 'uri'
  | 'scan'
  | 'settings'
  | 'backup'
  | 'backup_banner'
  | 'backup_header'
  | 'banner'
  | 'backup_keep'
  | 'backup_lapsed';

export interface LimitContext {
  /** Accounts already stored. */
  count: number;
  /** New accounts the blocked operation would have added. */
  wouldAdd: number;
  /** How many of them fit in the free plan. */
  remaining: number;
  limit: number;
}

/**
 * - `partial`: the person chose to add only what fits for free.
 * - `activated`: a key was entered and Pro is on — the blocked add can go ahead.
 * - `checkout`: Stripe Checkout was opened in a tab.
 * - `closed`: nothing happened.
 */
export type PaywallResult = 'partial' | 'activated' | 'checkout' | 'closed';

/** Opened to sell the backup: its "Turn on", the header's cloud, the banner over Settings, or the free trial's keep and end. */
export const isBackupTrigger = (trigger: PaywallTrigger): boolean =>
  trigger === 'backup' ||
  trigger === 'backup_banner' ||
  trigger === 'backup_header' ||
  trigger === 'backup_keep' ||
  trigger === 'backup_lapsed';

export interface PaywallRequest {
  id: number;
  trigger: PaywallTrigger;
  limit: LimitContext | null;
  allowPartial: boolean;
  /**
   * Run as Checkout is about to open, before the tab takes focus — the last
   * moment a popup is still alive. The blocked add keeps its account here
   * (billing/held-add.ts). Must not throw.
   */
  beforeCheckout: (() => Promise<void>) | null;
  /** The id of the server banner whose click opened it, for that banner's funnel. */
  banner: string | null;
  resolve: (result: PaywallResult) => void;
}

let current: PaywallRequest | null = null;
let nextId = 1;
const listeners = new Set<(request: PaywallRequest | null) => void>();

function emit(): void {
  for (const listener of listeners) listener(current);
}

/**
 * Another screen answers every request (the Mac App Store edition's own, App
 * Review 3.1.1): the interface's paywall is not drawn, not even behind it.
 */
let hostedElsewhere = false;
export function hostPaywallElsewhere(): void {
  hostedElsewhere = true;
}
export function isPaywallHostedElsewhere(): boolean {
  return hostedElsewhere;
}

/** Whether a paywall is on screen (or asked for) in this page. */
export function isPaywallOpen(): boolean {
  return current !== null;
}

export function subscribePaywall(listener: (request: PaywallRequest | null) => void): () => void {
  listeners.add(listener);
  listener(current);
  return () => listeners.delete(listener);
}

/** Shows the paywall; resolves when it closes. A second request replaces the first. */
export function openPaywall(options: {
  trigger: PaywallTrigger;
  limit?: LimitContext | null;
  allowPartial?: boolean;
  beforeCheckout?: (() => Promise<void>) | null;
  banner?: string | null;
}): Promise<PaywallResult> {
  current?.resolve('closed');
  return new Promise(resolve => {
    const id = nextId++;
    current = {
      id,
      trigger: options.trigger,
      limit: options.limit ?? null,
      allowPartial: options.allowPartial ?? false,
      beforeCheckout: options.beforeCheckout ?? null,
      banner: options.banner ?? null,
      resolve: result => {
        if (current?.id === id) {
          current = null;
          emit();
        }
        resolve(result);
      },
    };
    emit();
  });
}

/**
 * Restore Purchases, where the host sells through a store of its own: the Mac
 * App Store edition (desktop/src/desktop.ts) puts it in Pro's row in place of
 * "I have a license key", which its paywall still offers. It says how it went
 * itself and never throws. Null in the extension.
 */
export interface StoreRestore {
  label: () => string;
  run: () => Promise<void>;
}

let storeRestore: StoreRestore | null = null;

export function setStoreRestore(restore: StoreRestore | null): void {
  storeRestore = restore;
}

export function getStoreRestore(): StoreRestore | null {
  return storeRestore;
}

// ─── The free cloud backup trial's offer ─────────────────────────────────────

/**
 * - `on`: cloud backup was turned on, free, and its first copy is up.
 * - `later`: "Not now", the cross, Escape.
 */
export type BackupOfferResult = 'on' | 'later';
/** What opened it: the screen after an add, or a "Turn on" pressed in Settings, on the banner, in the bell. */
export type BackupOfferFrom = 'add' | 'settings' | 'banner' | 'bell' | 'header';

export interface BackupOfferRequest {
  id: number;
  from: BackupOfferFrom;
  resolve: (result: BackupOfferResult) => void;
}

let offer: BackupOfferRequest | null = null;
let nextOfferId = 1;
const offerListeners = new Set<(request: BackupOfferRequest | null) => void>();

function emitOffer(): void {
  for (const listener of offerListeners) listener(offer);
}

/** Closes the free trial's offer as "Not now" — the vault locked under it. */
export function closeBackupOffer(): void {
  offer?.resolve('later');
}

/** Whether the free trial's offer is on screen in this page. */
export function isBackupOfferOpen(): boolean {
  return offer !== null;
}

export function subscribeBackupOffer(listener: (request: BackupOfferRequest | null) => void): () => void {
  offerListeners.add(listener);
  listener(offer);
  return () => offerListeners.delete(listener);
}

/**
 * Shows the free trial of cloud backup on the whole screen (billing/backup-trial.ts
 * decides when; <BackupOfferHost/> draws it); resolves when it closes.
 */
export function openBackupOffer(from: BackupOfferFrom = 'add'): Promise<BackupOfferResult> {
  offer?.resolve('later');
  return new Promise(resolve => {
    const id = nextOfferId++;
    offer = {
      id,
      from,
      resolve: result => {
        if (offer?.id === id) {
          offer = null;
          emitOffer();
        }
        resolve(result);
      },
    };
    emitOffer();
  });
}
