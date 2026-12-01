// What the 2026-11-25 audit found, held to its fix.
//
// Each scenario is the reviewer's own repro, turned around to assert the
// behaviour that should have been there: the reproduction is what proved the
// bug, so it is also the test that proves it gone.

import { areas, check, flush, resetState, resetStateFreshProfile, scenario, syncAccountKeys, USER_ADD } from './harness';

const PASSWORD = 'correct horse battery staple';

const A: any[] = [
  { id: 'a1', name: 'alice', issuer: 'GitHub', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 1 },
  { id: 'a2', name: 'bob', issuer: 'Google', secret: 'KRSXG5CTMVRXEZLU', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 2 },
  { id: 'a3', name: 'vpn', issuer: 'VPN', secret: 'MFRGGZDFMZTWQ2LK', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 3 },
];

/** Shift the clock the vault reads, for idle deadlines. */
function clock() {
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  return {
    at(minutes: number) {
      offset = minutes * 60_000;
    },
    restore() {
      Date.now = real;
    },
  };
}

export async function run(): Promise<void> {
  const storage = await import('@/utils/storage');
  const vault = await import('@/utils/vault');
  const backups = await import('@/utils/auto-backup');

  // --- auto-lock -----------------------------------------------------------

  // An open side panel re-reads the accounts every five minutes. Each read
  // used to refresh the idle stamp, so a 15-minute auto-lock never came.
  scenario('Background reads of the accounts do not keep the vault unlocked');
  await resetState();
  await storage.saveAccounts(A.slice(0, 1));
  await (await storage.prepareVault(PASSWORD)).commit();
  await flush();
  await vault.setAutoLockMinutes(15);
  await vault.unlockWithPassword(PASSWORD);
  {
    const time = clock();
    let lockedAt: number | null = null;
    try {
      for (const minutes of [5, 10, 15, 16, 20]) {
        time.at(minutes);
        if (await vault.enforceAutoLock()) {
          lockedAt = minutes;
          break;
        }
        await storage.getAccounts().catch(() => {});
      }
    } finally {
      time.restore();
    }
    // At +15 the real milliseconds since unlocking already put it past the
    // deadline on a slow run; either way it must not survive to +20.
    check('the vault locks once 15 idle minutes have passed, pull or no pull', lockedAt === 15 || lockedAt === 16, `locked at +${lockedAt}`);
  }

  scenario('A click still counts as activity');
  await vault.unlockWithPassword(PASSWORD);
  {
    const time = clock();
    try {
      time.at(10);
      await vault.noteVaultActivity();
      time.at(20);
      check('ten minutes after the click it is still open', !(await vault.enforceAutoLock()));
      time.at(26);
      check('sixteen minutes after it, locked', await vault.enforceAutoLock());
    } finally {
      time.restore();
    }
  }

  // --- vault metadata in sync ----------------------------------------------

  // Another machine turning sync off purges the shared area, vault metadata
  // included. This one kept its vault and pushed ciphertext with no key.
  scenario('Ciphertext pushed to sync takes its vault metadata with it');
  await resetState();
  await storage.saveAccounts(A.slice(0, 1));
  await (await storage.prepareVault(PASSWORD)).commit();
  await flush();
  check('the vault metadata is in sync after turning protection on', 'vault_meta' in areas.sync);
  // The other device's setSyncEnabled(false), on the shared area.
  await chrome.storage.sync.remove([...syncAccountKeys(), 'vault_meta']);
  await flush();
  const before = await storage.getAccounts();
  // An emptied area is not trusted for two minutes (it may be a download
  // still on its way); this device keeps working past that.
  areas.local.syncFirstReadAt = Date.now() - 3 * 60_000;
  await storage.saveAccounts([...before, A[1]]);
  await flush();
  await flush();
  check('this device pushed its records again', syncAccountKeys().length > 0);
  check('and the metadata went back up with them', 'vault_meta' in areas.sync);
  {
    // A reinstall: only sync is left.
    const synced = JSON.parse(JSON.stringify(areas.sync));
    await resetStateFreshProfile();
    Object.assign(areas.sync, synced);
    areas.local.syncObserved = true;
    const fresh = await import('@/utils/vault');
    check('a new install finds the vault', await fresh.isVaultEnabled());
    await fresh.unlockWithPassword(PASSWORD);
    const names = (await storage.getAccounts()).map(a => a.id).sort().join();
    check('and the password opens both accounts', names === 'a1,a2', names);
  }

  // The device that turned its own vault off must not be put back behind a
  // password because another machine re-asserts the same vault.
  scenario('A device that turned protection off does not adopt the same vault again');
  await resetState();
  await storage.saveAccounts(A.slice(0, 2));
  await (await storage.prepareVault(PASSWORD)).commit();
  await flush();
  const keptMeta = JSON.parse(JSON.stringify(areas.sync.vault_meta));
  await storage.disableVault(PASSWORD);
  await flush();
  check('protection is off here', !(await vault.isVaultEnabled()));
  // The laptop that kept the vault puts its metadata back.
  areas.sync.vault_meta = keptMeta;
  check('the same vault coming back through sync is not adopted', (await vault.getVaultMeta()) === null);
  {
    // A different vault, e.g. a fresh install elsewhere, is still adopted by a
    // device with no vault of its own — the rule is about the declined one.
    const other = { ...keptMeta, vaultId: 'another-vault' };
    areas.sync.vault_meta = other;
    const meta = await vault.getVaultMeta();
    check('a different vault still is', meta?.vaultId === 'another-vault');
  }

  // --- locked reads and held pushes ----------------------------------------

  // A new computer adds an account before sync has downloaded; the push is
  // held. The download brings another device's vault. A read while locked
  // used to replay the held push and wipe that device's accounts from sync.
  scenario('A read while locked does not replay a held push over another device’s accounts');
  await resetState();
  await storage.saveAccounts(A);
  await flush();
  await (await storage.prepareVault('pw-of-device-A')).commit();
  await flush();
  const fromA = JSON.parse(JSON.stringify(areas.sync));
  const countA = syncAccountKeys().reduce((n, key) => n + (areas.sync[key] as any[]).length, 0);
  await vault.lock();
  await resetStateFreshProfile();
  await storage.getAccounts();
  await storage.addAccount(
    { id: 'b1', name: 'new', issuer: 'X', secret: 'NSY2V7QAAAAAAAAA', algorithm: 'SHA1', digits: 6, period: 30, createdAt: Date.now() } as any,
    USER_ADD as any
  );
  await flush();
  check('the new computer held its push (sync not downloaded yet)', areas.local.syncPushPending === true);
  Object.assign(areas.sync, fromA);
  let threw = '';
  try {
    await storage.getAccounts();
  } catch (error: any) {
    threw = error?.name ?? String(error);
  }
  await flush();
  const left = syncAccountKeys().reduce((n, key) => n + (areas.sync[key] as any[]).length, 0);
  check('the locked read asks for the password', threw === 'VaultLockedError', threw);
  check('and every account from the other device is still in sync', left === countA, `${left} of ${countA}`);
  check('the held push is still waiting', areas.local.syncPushPending === true);
  await vault.unlockWithPassword('pw-of-device-A');
  const after = (await storage.getAccounts()).map(a => a.id).sort().join();
  await flush();
  check('after unlocking, both devices’ accounts are here', after === 'a1,a2,a3,b1', after);
  const leftAfter = syncAccountKeys().reduce((n, key) => n + (areas.sync[key] as any[]).length, 0);
  check('and sync still has the other device’s accounts', leftAfter >= countA, `${leftAfter}`);

  // --- snapshots across a vault switch ---------------------------------------

  // Turning protection on replaced every snapshot with one of today's list. An
  // account deleted yesterday, noticed today, was then gone from every copy.
  scenario('Turning protection on keeps the older snapshots, encrypted');
  await resetState();
  {
    // The two older copies are taken in the past, two days and one day ago;
    // protection goes on now (a clock moved back afterwards would lock the
    // vault, rightly, as a stamp from the future).
    const time = clock();
    try {
      time.at(-50 * 60);
      await storage.saveAccounts(A);
      await backups.saveBackup(JSON.parse(JSON.stringify(areas.local.authenticator_accounts)));
      time.at(-25 * 60);
      await storage.deleteAccount('a3');
      await backups.saveBackup(JSON.parse(JSON.stringify(areas.local.authenticator_accounts)));
    } finally {
      time.restore();
    }
    await (await storage.prepareVault(PASSWORD)).commit();
    await flush();
    const kept = await backups.getAllBackups();
    check('the two older copies are still there, beside today’s', kept.length === 3, `${kept.length}`);
    const clear = kept.flatMap(copy => copy.accounts).filter((record: any) => typeof record?.secret === 'string');
    check('and none of them holds a secret in the clear', clear.length === 0, `${clear.length} cleartext record(s)`);
    const oldest = kept[kept.length - 1];
    const restored = await storage.restoreFromSnapshot(await backups.restoreFromBackup(oldest.id));
    const ids = (await storage.getAccounts()).map(a => a.id).sort().join();
    check('the deleted account comes back from the oldest copy', ids === 'a1,a2,a3' && restored.added === 1, `${ids}, added ${restored.added}`);

    // And off again: the encrypted history opened, not thrown away.
    await storage.disableVault(PASSWORD);
    await flush();
    const after = await backups.getAllBackups();
    const sealed = after.flatMap(copy => copy.accounts).filter((record: any) => typeof record?.enc === 'string');
    check('turning it off keeps them too', after.length >= 3, `${after.length}`);
    check('readable now, with nothing left encrypted', sealed.length === 0, `${sealed.length} encrypted record(s)`);
  }

  // --- turning protection off with another vault's record held --------------

  // A device whose vault was rebuilt pushes its ciphertext to sync; this one
  // holds it, unreadable. Turning protection off then aborted every time, and
  // the settings said "wrong password" to the right one.
  scenario('Protection turns off with another vault’s record held, and keeps the record');
  await resetState();
  await storage.saveAccounts(A.slice(0, 1));
  await (await storage.prepareVault(PASSWORD)).commit();
  await flush();
  areas.sync.authenticator_accounts_5 = [{ id: 'x1', v: 'some-other-vault-id', fp: 'Zm9yZWlnbmZw', enc: 'b3RoZXItdmF1bHQ=' }];
  // That device's vault metadata is in sync now, not this one's.
  const theirs = { ...(areas.sync.vault_meta as any), vaultId: 'some-other-vault-id', rev: 99 };
  areas.sync.vault_meta = theirs;
  await storage.getAccounts();
  check('the other vault’s record is held here', storage.lockedAwayCount() === 1, `${storage.lockedAwayCount()}`);
  let failure: unknown = null;
  await storage.disableVault(PASSWORD).catch(error => (failure = error));
  check('turning protection off succeeds with the right password', failure === null, String(failure));
  check('protection is off', !(await vault.isVaultEnabled()));
  const local = areas.local.authenticator_accounts as any[];
  check('the held record is still on disk, untouched', local.some(record => record.id === 'x1' && record.v === 'some-other-vault-id'));
  check('and this vault’s account is readable', (await storage.getAccounts()).some(a => a.id === 'a1'));
  check('the other vault’s key is still in sync for its own devices',
    (areas.sync.vault_meta as any)?.vaultId === 'some-other-vault-id');
  check('and this device does not adopt it with a lock screen', (await vault.getVaultMeta()) === null);

  // --- a note pasted after a link -----------------------------------------------

  // The URL parser hands back everything after `secret=` to the next `&`, and
  // cleaning the key strips spaces and dashes: a note after a link whose
  // secret came last was glued onto the key, and the codes were wrong.
  scenario('A note after a pasted link stays out of the key, and a key in groups stays whole');
  {
    const { settlePastedLink, planURIImport } = await import('@/utils/uri-import');
    const { parseOTPAuthURL } = await import('@/utils/qr-parser');
    const read = (text: string) => {
      const link = settlePastedLink(text);
      if (link === null) return 'unclear';
      try {
        return parseOTPAuthURL(link);
      } catch (error: any) {
        return `refused: ${error?.name}`;
      }
    };
    const KEY = 'JBSWY3DPEHPK3PXP';
    const note = read(`otpauth://totp/bob?period=30&digits=6&algorithm=SHA1&secret=${KEY} - work`) as any;
    check('a note after the key, set off by a dash, is dropped', note?.secret === KEY, JSON.stringify(note));
    const ours = read(`otpauth://totp/Acme:bob?secret=${KEY}&issuer=Acme&algorithm=SHA1&digits=6&period=30 work`) as any;
    check('a note after `period=30` no longer makes the link unsupported', ours?.period === 30, JSON.stringify(ours));
    const groups = read('otpauth://totp/Acme:bob?issuer=Acme&secret=JBSW Y3DP EHPK 3PXP') as any;
    check('a key written in groups is read whole, as 1.16.3 read it', groups?.secret?.replace(/\s/g, '') === KEY, JSON.stringify(groups));
    const bank = read(`otpauth://totp/carl?secret=${KEY}&issuer=My Bank`) as any;
    check('an issuer with a space keeps it', bank?.issuer === 'My Bank', JSON.stringify(bank));
    const middle = read(`otpauth://totp/bob?secret=${KEY}&issuer=My Bank&digits=8&period=60 work`) as any;
    check('a space inside an earlier value loses none of the parameters after it',
      middle?.digits === 8 && middle?.period === 60 && middle?.issuer === 'My Bank', JSON.stringify(middle));
    check('two plausible keys are not guessed between', read(`otpauth://totp/amy?secret=${KEY} ${KEY}`) === 'unclear');
    check('nor a note glued on with an ampersand', read(`otpauth://totp/amy?secret=${KEY} work&home`) === 'unclear');
    check('a number with a space in it is refused, as before', String(read(`otpauth://totp/x?secret=${KEY}&period=3 0`)).startsWith('refused'));
    const plan = planURIImport(
      [
        `otpauth://totp/bob?period=30&digits=6&algorithm=SHA1&secret=${KEY} - work`,
        'otpauth://totp/Acme:bob?issuer=Acme&secret=JBSW Y3DP EHPK 3PXP',
        `otpauth://totp/amy?secret=${KEY} ${KEY}`,
      ].join('\n')
    );
    check('the paste-links import reads the clear lines right',
      plan.accounts.length === 2 && plan.accounts.every(account => account.secret.replace(/\s/g, '') === KEY),
      plan.accounts.map(account => account.secret).join('|'));
    check('and reports the unclear one as unreadable instead of guessing', plan.unreadable.join() === '3', plan.unreadable.join());
  }
  // --- "Lock now" with auto-lock at every open ------------------------------

  // Each page holds its own key in memory there; "Lock now" in the popup took
  // only the popup's, and the side panel beside it kept showing codes.
  scenario('Lock now in one window locks the others when the key lives in memory');
  await resetState();
  await storage.saveAccounts(A.slice(0, 1));
  await (await storage.prepareVault(PASSWORD)).commit();
  await flush();
  {
    const context = (tag: string) =>
      import(new URL(`../src/utils/vault.ts?ctx=${tag}`, import.meta.url).href) as Promise<typeof import('@/utils/vault')>;
    const panel = await context('audit-panel');
    const popup = await context('audit-popup');
    await panel.setAutoLockMinutes(0);
    await panel.unlockWithPassword(PASSWORD);
    await popup.unlockWithPassword(PASSWORD);
    await flush();
    check('both are open', (await panel.isUnlocked()) && (await popup.isUnlocked()));
    await popup.lock({ everywhere: true }); // "Lock now"
    await flush();
    check('the popup is locked', !(await popup.isUnlocked()));
    check('and so is the side panel beside it', !(await panel.isUnlocked()));
    await panel.unlockWithPassword(PASSWORD);
    check('the side panel can open again', await panel.isUnlocked());
    // A page locking on its own (hidden, past its deadline) is not "Lock now".
    const other = await context('audit-other');
    await other.unlockWithPassword(PASSWORD);
    await other.lock();
    await flush();
    check('and another page locking on its own does not shut it', await panel.isUnlocked());
    // Closed by another page's Lock now, then the clock set back: the next
    // unlock here is older than that close, and must not be undone by it.
    await popup.unlockWithPassword(PASSWORD);
    await popup.lock({ everywhere: true });
    await flush();
    check('the side panel is closed by it', !(await panel.isUnlocked()));
    const time = clock();
    try {
      time.at(-10);
      await panel.unlockWithPassword(PASSWORD);
      await flush();
      check('an unlock after the clock went back stays open', await panel.isUnlocked());
    } finally {
      time.restore();
    }
    await panel.lock();
    await vault.setAutoLockMinutes(15);
  }

  // --- "Remove Pro from this device" ----------------------------------------

  // Another profile puts its key back into sync at every check-in, and this
  // one activated it again the next day, taking back the seat just freed.
  scenario('A key removed from this device is not taken back from sync');
  await resetState();
  {
    const state = await import('@/billing/state');
    const actions = await import('@/billing/actions');
    const KEY = '2FA-ABCDE-FGHJK-MNPQR-STVWX';
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(new URL(String(url)).pathname);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      await state.ensureInstall({ reason: 'install' });
      await state.writeSyncedLicenseKey(KEY);
      await actions.deactivateLicense();
      check('the seat was given back', calls.includes('/v1/license/deactivate'), calls.join());
      check('the key left sync', !('billingLicenseKey' in areas.sync));
      // The other profile's next check-in.
      areas.sync.billingLicenseKey = KEY;
      check('this device knows it removed that key, however it is spelled',
        await state.wasRemovedHere(KEY.toLowerCase().replace(/-/g, ' ')));
      check('another key is not affected', !(await state.wasRemovedHere('2FA-ZZZZZ-FGHJK-MNPQR-STVWX')));
      await state.forgetRemovedKey();
      check('typing it in here again clears the mark', !(await state.wasRemovedHere(KEY)));

      // A second profile that got Pro through sync holds no key of its own,
      // and the first removal already emptied sync.
      await chrome.storage.local.remove(['billingKey', 'billingRemovedKey']);
      delete areas.sync.billingLicenseKey;
      await chrome.storage.local.set({ billingKeyFromSync: KEY });
      await actions.deactivateLicense();
      check('a profile that got Pro through sync remembers the key too', await state.wasRemovedHere(KEY));
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  // --- snapshots after the clock goes back ------------------------------------

  // The newest copies then carry stamps from the future; they were all put in
  // one bucket and all but the oldest deleted on the next open.
  scenario('Copies stamped in the future by a clock set back are kept');
  await resetState();
  {
    let before: string[] = [];
    const time = clock();
    try {
      for (let day = 0; day < 10; day++) {
        time.at(day * 24 * 60 + 1);
        await backups.saveBackup([{ ...A[0], name: `day ${day}` } as any]);
      }
      before = (await backups.getAllBackups()).map(copy => (copy.accounts[0] as any).name);
      // Back to now: every copy but day 0 is in the future.
      time.at(0);
      await backups.saveBackup([{ ...A[0], name: 'now' } as any]);
    } finally {
      time.restore();
    }
    const names = (await backups.getAllBackups()).map(copy => (copy.accounts[0] as any).name);
    check('no copy is lost when the clock goes back', before.every(name => names.includes(name)) && names.includes('now'),
      `before ${before.join()} / after ${names.join()}`);
  }
}
