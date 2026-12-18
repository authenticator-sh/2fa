// Keys must exist in every locale file under `utils/locales/`.
type UpdateHighlightKey =
  | 'update.feature.suggestedAccount'
  | 'update.feature.qrScanning'
  | 'update.feature.timeSync'
  | 'update.feature.autoLanguage'
  | 'update.feature.clockSources'
  | 'update.feature.passkeyUnlock'
  | 'update.feature.cxfExport'
  | 'update.feature.vault'
  | 'update.feature.encryptedExport'
  | 'update.feature.recovery'
  | 'update.feature.suggestedToggle'
  | 'update.feature.cameraScan'
  | 'update.feature.groups'
  | 'update.feature.appearance'
  | 'update.feature.quickFill'
  | 'update.feature.pasteLinks'
  | 'update.feature.uriExport'
  | 'update.feature.accountInitials'
  | 'update.feature.shareCodes'
  | 'update.feature.openIn'
  | 'update.feature.restoreBackups'
  | 'update.feature.accountMenu'
  | 'update.feature.groupTools'
  | 'update.feature.pinAccounts'
  | 'update.feature.importApps'
  | 'update.feature.keyboard'
  | 'update.feature.accountSites'
  | 'update.feature.copyForSite'
  | 'update.feature.importEncrypted'
  | 'update.feature.settingsTabs'
  | 'update.feature.accountQr'
  | 'update.feature.addToPhone'
  | 'update.feature.saferFill';

// Maps an extension version to the changelog bullets shown in the "What's New"
// modal right after that version is installed. Versions with no entry here
// simply don't trigger the modal.
export const WHATS_NEW: Record<string, UpdateHighlightKey[]> = {
  '1.8.0': ['update.feature.suggestedAccount'],
  '1.9.0': ['update.feature.qrScanning', 'update.feature.timeSync'],
  '1.10.0': [
    'update.feature.vault',
    'update.feature.encryptedExport',
    'update.feature.recovery',
    'update.feature.suggestedToggle',
    'update.feature.cameraScan',
  ],
  '1.11.0': ['update.feature.groups', 'update.feature.appearance'],
  // One short line each, biggest change first. The detail — and the answer to
  // "what can this thing see?" — is on the site, one click away: a modal that
  // has to be scrolled to reach the rating block is a modal nobody finishes.
  '1.12.0': [
    'update.feature.quickFill',
    'update.feature.passkeyUnlock',
    'update.feature.cxfExport',
    'update.feature.clockSources',
    'update.feature.autoLanguage',
  ],
  // Sharing first: it is the one change here that gives the extension a
  // reason to be mentioned to someone who does not have it. Then moving in
  // and moving out, then the thing that makes a long list readable.
  '1.13.0': [
    'update.feature.shareCodes',
    'update.feature.pasteLinks',
    'update.feature.uriExport',
    // Above the initials because it changes what the extension *is* for the
    // people it matters to — a window that does not vanish — where a coloured
    // letter changes how the same list looks.
    'update.feature.openIn',
    'update.feature.accountInitials',
  ],
  // A patch release earns a modal only when it changes what the app can do for
  // someone in trouble. This one does: the daily copies have existed since
  // 1.10.0 and nothing could reach them, so nobody knew they were there.
  '1.13.2': ['update.feature.restoreBackups'],
  // 1.14.0 has no entry on purpose: it ships the paywall dark, and everyone who
  // updates predates it, so there is nothing new for them to be shown — Pro is
  // not announced inside the extension. What the extension now sends is said
  // where it has to be: the privacy policy, the README and the store listing.
  //
  // 1.15.0 has no entry either: its one change for everyone, the second
  // style, is in Settings for whoever looks, and cloud backup is Pro, which is
  // not announced inside the extension.
  //
  // 1.15.2 is a patch number with a modal, because it changes how the list is
  // handled every day. The right-click menu first: it is where most of the rest
  // is found. Then groups, which until now could only be set one account at a
  // time from Edit; then pinning; then the import that brings people over.
  // The keyboard last — it helps the people who look for it.
  '1.15.2': [
    'update.feature.accountMenu',
    'update.feature.groupTools',
    'update.feature.pinAccounts',
    'update.feature.importApps',
    'update.feature.keyboard',
  ],
  '1.16.0': [
    'update.feature.accountSites',
    'update.feature.copyForSite',
    'update.feature.importEncrypted',
  ],
  // 1.16.2 has no entry on purpose: "Move to phone" points at the iPhone app,
  // which is still in App Review when this ships. It is in Settings for whoever
  // looks; it gets announced once the app can be installed.
  //
  // 1.16.3 has none either: a language, dragging in the compact list and a
  // clearer refusal of Microsoft's own QR are each met by the people they are
  // for, without a modal put in front of everyone else.
  //
  // 1.16.4 is a patch number with a modal. Settings first: everything in them
  // moved, and someone who opens them after the update should know why. Then
  // the one new thing an account can do. "Add to phone" is announced now and
  // not in 1.16.2, where it arrived: the iPhone app it points at has been in
  // the App Store since November. Insert-code last — it is the security work
  // of this release, said as the one thing a person will notice: on a site the
  // extension does not know, it now asks.
  '1.16.4': [
    'update.feature.settingsTabs',
    'update.feature.accountQr',
    'update.feature.addToPhone',
    'update.feature.saferFill',
  ],
  // 1.16.5 is quiet on purpose (owner 2026-12-08): its one new thing, the free
  // cloud backup trial, is a test shown to one install in ten after it adds an
  // account. A modal for everyone would announce what the other nine never get.
  // 1.16.6 is quiet for the same reason: it only changes where that test's
  // installs are offered the trial.
  // 1.16.7 is quiet too: a new Pro paywall and the header's cloud for a backup
  // that is off — selling, not news; the cloud is switched by the server.
  // 1.16.8 is quiet as well: the bubble under that cloud (off until the server
  // turns it on), a renamed switch, and clearer words where adding fails.
};
