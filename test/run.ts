// Test entry point: `npm test`.
//
// No framework — these are end-to-end scenarios against real WebCrypto with a
// mocked browser, and a runner that prints them in order is easier to trust
// than a framework's abstractions when the thing under test is "did we just
// lose the user's 2FA seeds".

import { failureCount, installMocks } from './harness';

installMocks();

const suites = [
  ['totp and parsers', () => import('./totp.test')],
  ['vault', () => import('./vault.test')],
  ['data-loss', () => import('./dataloss.test')],
  ['suggestions', () => import('./suggestions.test')],
  ['look-alike sites', () => import('./lookalike.test')],
  ['quick fill', () => import('./quick-fill.test')],
  ['websites tied to accounts', () => import('./account-sites.test')],
  ['quick fill in the page', () => import('./quick-fill-page.test')],
  ['finishing a fill from our window', () => import('./finish-quick-fill.test')],
  ['groups', () => import('./groups.test')],
  ['recovery', () => import('./recovery.test')],
  ['restoring an automatic copy', () => import('./restore.test')],
  ['cloud backup', () => import('./cloud-backup.test')],
  ['cloud sync between devices', () => import('./cloud-sync.test')],
  ['the free cloud backup trial', () => import('./backup-trial.test')],
  ['review prompt', () => import('./review-prompt.test')],
  ['the dot on the toolbar icon', () => import('./update-badge.test')],
  ['backup reminder', () => import('./backup-reminder.test')],
  ['time sync', () => import('./time-sync.test')],
  ['wrong clocks', () => import('./clock.test')],
  ['upgrade from 1.11.0', () => import('./upgrade.test')],
  ['vault metadata', () => import('./vault-meta.test')],
  ['vault half-completed changes', () => import('./vault-safety.test')],
  ['passkey unlock', () => import('./passkey.test')],
  ['credential exchange format', () => import('./cxf.test')],
  ['import paths', () => import('./import-paths.test')],
  ['stated parameters, damaged codes and other import edges', () => import('./import-strict.test')],
  ['FreeOTP backups', () => import('./freeotp.test')],
  ['Encrypted Aegis and 2FAS backups', () => import('./sealed-backups.test')],
  ['writing from two surfaces at once', () => import('./concurrency.test')],
  ['shared vectors', () => import('./parity.test')],
  ['sharing codes by link', () => import('./share.test')],
  ['moving accounts to a phone by QR', () => import('./transfer-qr.test')],
  ['steam guard', () => import('./steam.test')],
  ['where the app opens', () => import('./open-mode.test')],
  ['the service worker, gesture by gesture', () => import('./service-worker.test')],
  ['language detection', () => import('./i18n.test')],
  ['what the popup puts on screen', () => import('./ui-state.test')],
  ['toasts, dialogs, Escape and the order of the list', () => import('./ui-feedback.test')],
  ['the free limit, the license and what leaves the machine', () => import('./billing.test')],
  ['the way to a first account', () => import('./onboarding.test')],
  ['why a camera is refused', () => import('./camera-denial.test')],
  ['what is wrong with a refused secret', () => import('./secret-problem.test')],
  ['the store listing against the manifest', () => import('./listing.test')],
  ['what the 2026-11-25 audit found', () => import('./audit-fixes.test')],
] as const;

for (const [name, load] of suites) {
  console.log(`\n=== ${name} ===`);
  const suite = await load();
  await suite.run();
}

const failures = failureCount();
console.log(failures === 0 ? '\nAll checks passed.\n' : `\n${failures} check(s) failed.\n`);
process.exit(failures === 0 ? 0 : 1);
