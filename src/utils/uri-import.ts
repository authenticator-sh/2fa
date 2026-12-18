// Reading a list of otpauth:// URIs — what people arrive with when they leave
// another authenticator.
//
// Pasting even ONE link was impossible before this: the only inputs were a QR
// image, the camera, a tab screenshot, and a form asking for the secret by
// hand. Someone holding a text URI had to pick `secret`, `issuer` and `digits`
// out of it themselves. Batch was the request; no text input at all was the
// hole underneath it.

import { generateRandomColor, parseOTPAuthURL, parseQRCode, UnsupportedOTPTypeError, type ParsedOTPAuth } from './qr-parser';
import { AccountLimitError, type AddOrigin } from '@/billing/gate';
import { cleanSecret, validateSecret } from './totp';
import { addMultipleAccounts, VaultLockedError } from './storage';
import { describeFileImport } from './import-message';
import { createT, type Language } from './i18n';
import type { Account } from '@/types';

/**
 * A ceiling, not a guess.
 *
 * The popup parses on its own thread and a megabyte of pasted text hangs it.
 * Cut lines are reported rather than dropped quietly — an import that silently
 * stops at 500 of 800 accounts is the failure this whole feature exists to
 * prevent.
 */
export const MAX_IMPORT_LINES = 500;

export interface URIImportPlan {
  accounts: ParsedOTPAuth[];
  /**
   * 1-based line numbers, each appearing once — never their content. Every one
   * of these lines holds a `?secret=`, and the parser's own rule is that the
   * URL is never logged.
   */
  unreadable: number[];
  /** Lines that parsed and were understood to be counter-based. */
  hotp: number[];
  /**
   * Lines understood and refused for another reason: an OTP kind we do not
   * generate, or an algorithm, digit count or period we cannot honour. Kept
   * apart from `hotp` so the message does not call an MD5 line counter-based.
   */
  unsupported: number[];
  /** Entries a migration payload on some line refused on its own. */
  skippedInBatch: number;
  /** Links past MAX_IMPORT_LINES, never looked at. */
  ignored: number;
}

/**
 * Is this a URI list rather than one of the JSON formats?
 *
 * Deliberately narrow: it answers on the first non-blank line, so a JSON file
 * can never be mistaken for one of these, and a URI list can never be handed to
 * JSON.parse and reported as "invalid backup file".
 */
export function looksLikeURIList(text: string): boolean {
  const first = text.split(/\r?\n/).find(line => line.trim().length > 0);
  return first !== undefined && /^otpauth(-migration)?:\/\//i.test(first.trim());
}

/**
 * The otpauth links in a piece of pasted text, wherever they sit in it.
 *
 * The key field of the add form reads a pasted link, but it only read a
 * clean one: the value had to start with `otpauth://` and be nothing else. A
 * link copied out of a JSON export (`"otpauth://…",`), with a label in front
 * of it, or with a note after it stayed in the field as if it were a key, and
 * the form then answered "only letters A–Z and digits 2–7" (17–24 Nov 2026:
 * 89 installs put a link there and were told that; 41 % went on to add an
 * account, the lowest of the wrong-character kinds).
 *
 * A link ends at whitespace or at what wraps one in text; punctuation left
 * hanging on its end is dropped. A closing bracket goes only when nothing in
 * the link opened it — `issuer=Acme%20(EU)` ends in one that belongs to it.
 */
export function otpauthLinksIn(text: string): string[] {
  const value = String(text ?? '');
  const starts = [...value.matchAll(/otpauth(?:-migration)?:\/\//gi)].map(match => match.index as number);
  return starts.map((start, index) => {
    const piece = value.slice(start, starts[index + 1] ?? value.length);
    const end = piece.search(/[\s"<>`]/);
    return withoutTrailingPunctuation(end === -1 ? piece : piece.slice(0, end));
  });
}

const OPENER: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

function withoutTrailingPunctuation(link: string): string {
  const count = (text: string, char: string) => text.split(char).length - 1;
  let out = link.replace(/[,;.']+$/, '');
  while (out) {
    const last = out[out.length - 1];
    const opener = OPENER[last];
    if (!opener || count(out, opener) >= count(out, last)) break;
    out = out.slice(0, -1).replace(/[,;.']+$/, '');
  }
  return out;
}

/** Parameters whose value is a number: a space inside one is never part of it. */
const NUMERIC_PARAMS = new Set(['digits', 'period', 'counter']);

/** Whitespace, then punctuation: how a note starts (` - work`, ` (home)`, ` # old`), never how a key goes on. */
const NOTE_START = /^\s+[^\p{L}\p{N}\s]/u;

function readable(link: string): ParsedOTPAuth | null {
  try {
    return parseOTPAuthURL(link);
  } catch {
    return null;
  }
}

function sameCodes(a: ParsedOTPAuth, b: ParsedOTPAuth): boolean {
  return (
    a.type === b.type &&
    cleanSecret(a.secret) === cleanSecret(b.secret) &&
    a.digits === b.digits &&
    a.period === b.period &&
    a.algorithm === b.algorithm
  );
}

/**
 * Which text of a pasted link to read — the whole of it, or the whole minus a
 * note typed after its last value — or null when the two cannot be told apart.
 *
 * The URL parser hands back everything after the last `name=` to the end,
 * spaces included, and cleaning a key strips spaces and dashes: a note after a
 * link whose `secret=` came last was glued onto the key, and saved as one that
 * makes wrong codes (audit 2026-11-25). Cutting at the first space instead, as
 * the first fix did, broke the opposite case, which 1.16.3 read right: a key
 * written in groups (`secret=JBSW Y3DP EHPK 3PXP`) was saved as `JBSW`, and
 * `issuer=My Bank` became `My` (re-review, same day). Only the last value can
 * carry a note, so only it is in question, and the two readings are compared:
 *
 * - a name (issuer) keeps its spaces — a note on it only changes a name;
 * - a reading that is refused or holds no usable key loses to one that does;
 * - punctuation after the space (` - work`, ` (home)`) starts a note;
 * - a key too short to be one after the cut means the space was inside it;
 * - two plausible keys is a guess either way, and nothing is guessed: null,
 *   and the caller asks for the link on its own.
 */
export function settlePastedLink(text: string): string | null {
  const whole = withoutTrailingPunctuation(text.trim());
  if (!/^otpauth:\/\//i.test(whole)) return whole;
  const query = whole.indexOf('?');
  if (query === -1) return whole;

  // The last real parameter. Pieces after it without `=` are not parameters —
  // a note with an `&` in it (`… work&home`) — and belong to its tail.
  const pieces: { at: number; text: string }[] = [];
  let at = query + 1;
  for (const piece of whole.slice(query + 1).split('&')) {
    pieces.push({ at, text: piece });
    at += piece.length + 1;
  }
  let last = pieces.length - 1;
  while (last > 0 && !pieces[last].text.includes('=')) last--;
  const param = pieces[last];
  const eq = param.text.indexOf('=');
  if (eq === -1) return whole;
  const name = param.text.slice(0, eq).toLowerCase();
  const valueAt = param.at + eq + 1;
  const gap = whole.slice(valueAt).search(/\s/);
  if (gap === -1) return whole;
  if (name === 'issuer') return whole;

  const tail = whole.slice(valueAt + gap);
  const cut = withoutTrailingPunctuation(whole.slice(0, valueAt + gap));
  const a = readable(whole);
  const b = readable(cut);
  if (!b) return whole;
  // `period=3 0` is not a period of 3 with a note: refused whole, as before.
  if (!a) return NUMERIC_PARAMS.has(name) && /^\s+\d/.test(tail) ? whole : cut;
  if (sameCodes(a, b)) return whole;
  if (NOTE_START.test(tail)) return cut;
  const wholeKey = validateSecret(a.secret);
  const cutKey = validateSecret(b.secret);
  if (wholeKey && !cutKey) return whole;
  if (cutKey && !wholeKey) return cut;
  if (!wholeKey && !cutKey) return whole;
  return null;
}

/** Whether `link`, found in `text`, left parameters behind: a raw space inside a value cut it short. */
export function linkDropsParameters(text: string, link: string): boolean {
  const start = text.indexOf(link);
  if (start === -1) return false;
  return /[&=]/.test(text.slice(start + link.length));
}

export function planURIImport(text: string): URIImportPlan {
  const entries: { line: number; value: string | null }[] = [];

  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    // A paste can arrive with its newlines collapsed to spaces — a single-line
    // input does that on the way in. Every URI is still there, so one line may
    // legitimately hold several.
    for (const part of line.split(/\s+(?=otpauth)/i)) {
      // Null when a note after the link cannot be told from a key with spaces
      // in it (settlePastedLink): reported as unreadable, never guessed.
      const value = part.trim() ? settlePastedLink(part) : '';
      if (value !== '') entries.push({ line: index + 1, value });
    }
  });

  const considered = entries.slice(0, MAX_IMPORT_LINES);
  // Counted in links, not lines, because the cap applies to links and one line
  // can hold several. Counting the *lines* not otherwise reached looked tidier
  // and was wrong in both directions: a paste whose newlines had collapsed to
  // spaces put every link on line 1, so every dropped link's line was already
  // reached and the count came out zero — six hundred links pasted, five
  // hundred imported, "Successfully imported 500 account(s)" and not a word
  // about the hundred that were thrown away. Silently importing a prefix is
  // the exact failure this cap exists to prevent.
  const ignored = entries.length - considered.length;

  const unreadable = new Set<number>();
  const hotp = new Set<number>();
  const unsupported = new Set<number>();
  const plan: URIImportPlan = {
    accounts: [],
    unreadable: [],
    hotp: [],
    unsupported: [],
    skippedInBatch: 0,
    ignored,
  };

  for (const entry of considered) {
    if (entry.value === null) {
      unreadable.add(entry.line);
      continue;
    }
    try {
      const parsed = parseQRCode(entry.value);
      if (!parsed || parsed.accounts.length === 0) {
        unreadable.add(entry.line);
        continue;
      }
      plan.accounts.push(...parsed.accounts);
      plan.skippedInBatch += parsed.skipped ?? 0;
    } catch (error) {
      // Understood and refused is not the same as unreadable: telling someone
      // their counter-based token is a corrupt line sends them back to export
      // it again, and the second export will not work either.
      if (error instanceof UnsupportedOTPTypeError) {
        (error.reason === 'hotp' ? hotp : unsupported).add(entry.line);
      } else {
        unreadable.add(entry.line);
      }
    }
  }

  // Sorted so the numbers read in the order the user's eye scans the paste.
  plan.unreadable = [...unreadable].sort((a, b) => a - b);
  plan.hotp = [...hotp].sort((a, b) => a - b);
  plan.unsupported = [...unsupported].sort((a, b) => a - b);
  return plan;
}

/** What the caller shows: a toast of this kind carrying this message. */
export interface URIImportOutcome {
  kind: 'success' | 'info' | 'error';
  message: string;
  /** Absent when nothing was written — nothing to refresh. */
  added?: number;
  /** On an error: what kind of thing was pasted, for the report. Never any of the text itself. */
  failKind?: LinksFailKind;
}

/**
 * What a paste that added nothing was, as a kind for the add_fail report.
 *
 * "links_error" reached 136 people in 1.16.7's first five days and 43 % of
 * them added an account later, with nothing saying what they had pasted. The
 * answer differs by kind: links we refuse want a parser fix, a bare key wants
 * the key field, a web address or a 6-digit code wants a sentence. Only the
 * kind is sent, never the text or any part of it.
 *
 *   otpauth_bad / migration_bad — links of ours that did not read
 *   hotp / unsupported          — read, and refused by type
 *   key     — no link, but the whole paste is a usable secret key
 *   code    — 4–8 digits alone: a one-time code
 *   web     — a web address and no otpauth link
 *   json    — starts like JSON (an export of another app)
 *   text    — anything else
 *   locked / save_failed        — the links were fine, the write was not
 */
export type LinksFailKind =
  | 'otpauth_bad'
  | 'migration_bad'
  | 'hotp'
  | 'unsupported'
  | 'key'
  | 'code'
  | 'web'
  | 'json'
  | 'text'
  | 'locked'
  | 'save_failed';

export function linksFailKind(text: string, plan: Pick<URIImportPlan, 'unreadable' | 'hotp' | 'unsupported'>): LinksFailKind {
  const value = String(text ?? '').trim();
  if (/otpauth(-migration)?:\/\//i.test(value)) {
    if (plan.unreadable.length === 0 && plan.hotp.length > 0 && plan.unsupported.length === 0) return 'hotp';
    if (plan.unreadable.length === 0 && plan.unsupported.length > 0) return 'unsupported';
    return /otpauth-migration:\/\//i.test(value) ? 'migration_bad' : 'otpauth_bad';
  }
  if (/^\d{4,8}$/.test(value.replace(/\s+/g, ''))) return 'code';
  if (validateSecret(value)) return 'key';
  if (/https?:\/\//i.test(value)) return 'web';
  if (/^[[{]/.test(value)) return 'json';
  return 'text';
}

/**
 * The whole "a list of links arrived" path: plan it, write it, and say what
 * happened, in one place.
 *
 * It lives here rather than in the component that owns the paste dialog because
 * there are two ways a list of links reaches the app — pasted, and as a .txt
 * through either of the two file inputs — and the first version of this only
 * taught one of them. A file the extension itself had just written came back as
 * "invalid backup file" on the path the onboarding sends people down.
 */
export async function importURIList(text: string, language: Language, origin: AddOrigin): Promise<URIImportOutcome> {
  const t = createT(language);
  const plan = planURIImport(text);

  const accounts: Account[] = plan.accounts.map((parsed, index) => ({
    id: Date.now().toString() + index + Math.random().toString(36).substring(7),
    name: parsed.name,
    issuer: parsed.issuer,
    secret: cleanSecret(parsed.secret),
    algorithm: parsed.algorithm,
    digits: parsed.digits,
    period: parsed.period,
    ...(parsed.type ? { type: parsed.type } : {}),
    createdAt: Date.now() + index,
    color: generateRandomColor(),
  }));

  // At most ten numbers: past that the list stops being something a person can
  // act on and starts being a wall.
  const listLines = (lines: number[]) =>
    lines.slice(0, 10).join(', ') + (lines.length > 10 ? '…' : '');

  const notes: string[] = [];
  if (plan.unreadable.length > 0) {
    notes.push(t('import.uriUnreadable', plan.unreadable.length, listLines(plan.unreadable)));
  }
  if (plan.hotp.length > 0) {
    notes.push(t('import.uriHotp', plan.hotp.length, listLines(plan.hotp)));
  }
  if (plan.unsupported.length > 0) {
    notes.push(t('import.uriUnsupported', plan.unsupported.length, listLines(plan.unsupported)));
  }
  if (plan.skippedInBatch > 0) {
    notes.push(t('import.uriBatchSkipped', plan.skippedInBatch));
  }
  if (plan.ignored > 0) {
    notes.push(t('import.uriCapped', MAX_IMPORT_LINES, MAX_IMPORT_LINES + plan.ignored));
  }

  if (accounts.length === 0) {
    return { kind: 'error', message: [t('import.uriNothing'), ...notes].join(' '), failKind: linksFailKind(text, plan) };
  }

  try {
    const result = await addMultipleAccounts(accounts, origin);
    return {
      kind: result.added > 0 && notes.length === 0 ? 'success' : 'info',
      // Not describeImport: that says "from QR code", and these came from a
      // paste or a .txt.
      message: [describeFileImport({ added: result.added, alreadyHere: result.skipped, updated: result.updated }, language), ...notes].join(' '),
      added: result.added,
    };
  } catch (error) {
    // The paywall, not a message: billing/add.ts catches it above this call.
    if (error instanceof AccountLimitError) throw error;
    if (error instanceof VaultLockedError) {
      return { kind: 'error', message: t('scan.lockedTitle'), failKind: 'locked' };
    }
    console.error('Failed to add accounts from a list of links:', error);
    return { kind: 'error', message: t('import.failed'), failKind: 'save_failed' };
  }
}
