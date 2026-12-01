import { areas, check, resetState, scenario } from './harness';

const ACCOUNTS: any[] = [
  { id: 'a1', name: 'alice@example.com', issuer: 'GitHub', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 1 },
  { id: 'a2', name: 'bob@example.com', issuer: 'Amazon Web Services', secret: 'KRSXG5CTMVRXEZLU', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 2 },
];

export async function run(): Promise<void> {
  const s = await import('@/utils/suggestions');

  await resetState();
  scenario('Account suggestions');

  check('base domain strips subdomains', s.getBaseDomain('accounts.google.com') === 'google.com');
  check('base domain keeps co.uk-style suffixes', s.getBaseDomain('shop.example.co.uk') === 'example.co.uk');
  check('and com.au-style ones', s.getBaseDomain('my.bank.com.au') === 'bank.com.au');

  check('are on by default', await s.areSuggestionsEnabled());
  check('match a site by issuer name', (await s.getSuggestedAccountId('github.com', ACCOUNTS)) === 'a1');
  check('do not match an unrelated site', (await s.getSuggestedAccountId('unrelated-domain.com', ACCOUNTS)) === null);

  scenario('Suggestions learn from use');
  await s.recordAccountUsage('example.com', 'a2');
  check('a recorded account wins on that site', (await s.getSuggestedAccountId('example.com', ACCOUNTS)) === 'a2');
  check('usage is stored per site', 'accountUsageByDomain' in areas.local);

  scenario('Turning suggestions off');
  await s.setSuggestionsEnabled(false);
  check('no suggestion is returned', (await s.getSuggestedAccountId('github.com', ACCOUNTS)) === null);
  // Switching this off is a privacy choice, not a display preference — the
  // history it collected has to go too.
  check('the collected history is erased', !('accountUsageByDomain' in areas.local));
  await s.recordAccountUsage('example.com', 'a2');
  check('no new history is recorded while off', !('accountUsageByDomain' in areas.local));

  await s.setSuggestionsEnabled(true);
  check('re-enabling works', await s.areSuggestionsEnabled());
  // The learned preference for a2 on example.com is gone for good. What comes
  // back is the text heuristic, which matches a1 because its account name is an
  // address at that domain — a fresh guess, not the erased history.
  check('the learned preference does not come back', (await s.getSuggestedAccountId('example.com', ACCOUNTS)) === 'a1');

  await resetState();
  scenario('A public zone is not one site');
  // The old rule knew co/com/org/net/gov/edu/ac and nothing else, so every
  // Korean government service was "go.kr" and every GitHub Pages site was
  // "github.io" — one history for all of them, and a code inserted unasked on
  // a site the account had never been used on.
  for (const [host, expected] of [
    ['www.hometax.go.kr', 'hometax.go.kr'],
    ['www.gov24.go.kr', 'gov24.go.kr'],
    ['www.bank.or.kr', 'bank.or.kr'],
    ['login.nta.go.jp', 'nta.go.jp'],
    ['mail.example.ne.jp', 'example.ne.jp'],
    ['www.impots.gouv.fr', 'impots.gouv.fr'],
    ['www.canada.gc.ca', 'canada.gc.ca'],
    ['www.ird.govt.nz', 'ird.govt.nz'],
    ['www.sat.gob.mx', 'sat.gob.mx'],
    ['evil.github.io', 'evil.github.io'],
    ['deep.page.evil.github.io', 'evil.github.io'],
    ['evil.vercel.app', 'evil.vercel.app'],
    ['evil.herokuapp.com', 'evil.herokuapp.com'],
    ['bucket.s3.amazonaws.com', 'bucket.s3.amazonaws.com'],
    ['shop.example.com.np', 'example.com.np'],
  ] as const) {
    const got = s.getBaseDomain(host);
    check(`${host} → ${expected}`, got === expected, got);
  }
  check('a suffix on its own is left as it is', s.getBaseDomain('github.io') === 'github.io');
  check('ordinary .com sites are unchanged', s.getBaseDomain('login.github.com') === 'github.com');
  check('an address is not trimmed to two octets', s.getBaseDomain('192.168.1.10') === '192.168.1.10');

  // The end-to-end symptom: an account used on one government site offered
  // for insertion on another.
  await s.recordAccountUsage('www.hometax.go.kr', 'a2', 'site');
  check('history on one go.kr site fills there', (await s.getFillCandidate('www.hometax.go.kr', ACCOUNTS))?.accountId === 'a2');
  check('but not on a neighbour in the same zone', (await s.getFillCandidate('www.gov24.go.kr', ACCOUNTS)) === null);

  await resetState();
  scenario('A site names an account only by whole words');
  // Reported 2026-11-08: the site label was matched as a bare substring both
  // ways, so with one GitHub account in the list, insert-code on hub.xyz typed
  // the live GitHub code into that page without asking.
  const NAMED: any[] = [
    { id: 'gh', name: 'alice', issuer: 'GitHub', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 1 },
    { id: 'db', name: 'alice', issuer: 'Dropbox', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 2 },
    { id: 'ms', name: 'alice', issuer: 'Microsoft', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 3 },
    { id: 'gl', name: 'alice', issuer: 'GitLab', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 4 },
    { id: 'aws', name: 'alice', issuer: 'Amazon Web Services', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 5 },
    { id: 'epic', name: 'alice', issuer: 'Epic Games', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 6 },
    { id: 'bank', name: 'alice', issuer: 'My Bank', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 7 },
    { id: 'self', name: 'alice@corp-tools.dev', issuer: '', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 8 },
  ];
  for (const host of ['hub.xyz', 'box.com', 'micro.com', 'lab.io', 'soft.com', 'drop.com', 'web.dev', 'tools.dev', 'example.com']) {
    const got = await s.getFillCandidate(host, NAMED);
    check(`${host} fills nothing`, got === null, got?.accountId);
    check(`${host} pins nothing in the popup`, (await s.getSuggestedAccountId(host, NAMED)) === null);
  }
  check('a one-word issuer named Box is not dropbox.com', (await s.getFillCandidate('dropbox.com', [
    { ...NAMED[1], id: 'box', issuer: 'Box' },
  ])) === null);
  for (const [host, expected] of [
    ['github.com', 'gh'],
    ['www.dropbox.com', 'db'],
    ['login.microsoftonline.com', null],
    ['account.microsoft.com', 'ms'],
    ['gitlab.com', 'gl'],
    ['signin.aws.amazon.com', 'aws'],
    ['www.epicgames.com', 'epic'],
  ] as const) {
    const got = await s.getFillCandidate(host, NAMED);
    check(`${host} → ${expected}`, (got?.accountId ?? null) === expected, got?.accountId);
  }

  scenario('A name types a code in only on a domain known to be the service’s own');
  // Open since the 2026-11-25 audit: anyone can register pay-pal.com or
  // paypal.xyz, and an account that had never been used with insert-code got
  // its code typed in there on the strength of the name. The popup still puts
  // the account on top; the first code there takes one pick.
  const PP: any[] = [{ ...NAMED[0], id: 'pp', issuer: 'PayPal' }];
  check('paypal.com fills', (await s.getFillCandidate('www.paypal.com', PP))?.source === 'text');
  for (const host of ['pay-pal.com', 'paypal.co', 'paypal.xyz', 'paypal.com.example.net', 'paypal.example']) {
    check(`${host} fills nothing`, (await s.getFillCandidate(host, PP)) === null);
  }
  for (const [host, expected] of [
    ['online.my-bank.com', 'bank'],
    ['mybank.co.uk', 'bank'],
    ['sso.corp-tools.dev', 'self'],
    ['paypal.xyz', null],
  ] as const) {
    check(`${host} fills nothing unasked`, (await s.getFillCandidate(host, NAMED)) === null);
    const pinned = await s.getSuggestedAccountId(host, NAMED);
    check(`${host} pins ${expected} in the popup`, pinned === expected, String(pinned));
  }
  await s.recordAccountUsage('online.my-bank.com', 'bank', 'site');
  check('after one pick there, it fills from history', (await s.getFillCandidate('online.my-bank.com', NAMED))?.source === 'history');
  check('and still not on a look-alike of it', (await s.getFillCandidate('my-bank.net', NAMED)) === null);

  await resetState();
  scenario('A customer of the service is not the service');
  // Reported 2026-12-01: an account issued by "Atlassian" got its live code
  // typed into evil.atlassian.net — a page any other Atlassian customer can
  // open — because the host reduced to atlassian.net and that reads as the
  // issuer. The same on every service that hosts customers under its own name.
  const one = (issuer: string): any[] => [
    { id: 'x', name: 'alice', issuer, secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, createdAt: 1 },
  ];
  for (const [host, issuer] of [
    ['evil.atlassian.net', 'Atlassian'],
    ['evil.zendesk.com', 'Zendesk'],
    ['evil.notion.site', 'Notion'],
    ['evil.freshdesk.com', 'Freshdesk'],
    ['dev12345.service-now.com', 'ServiceNow'],
    ['evil.sharepoint.com', 'SharePoint'],
    ['evil.grafana.net', 'Grafana'],
    ['evil.tumblr.com', 'Tumblr'],
    ['evil.wordpress.com', 'WordPress'],
    ['evil.substack.com', 'Substack'],
    ['evil.itch.io', 'itch.io'],
    ['evil.gumroad.com', 'Gumroad'],
    ['evil.auth0.com', 'Auth0'],
    ['evil.us.auth0.com', 'Auth0'],
    ['evil.figma.site', 'Figma'],
    ['evil.squarespace.com', 'Squarespace'],
    ['evil.my.canva.site', 'Canva'],
  ] as const) {
    check(`${host} is its own site`, s.getBaseDomain(host) === host, s.getBaseDomain(host));
    const got = await s.getFillCandidate(host, one(issuer));
    check(`${host} gets no ${issuer} code unasked`, got === null, JSON.stringify(got));
    check(`${host} pins nothing in the popup`, (await s.getSuggestedAccountId(host, one(issuer))) === null);
  }
  for (const [host, issuer] of [
    ['wordpress.com', 'WordPress'],
    ['itch.io', 'itch.io'],
    ['gumroad.com', 'Gumroad'],
    ['id.atlassian.com', 'Atlassian'],
    ['www.notion.so', 'Notion'],
    ['auth0.auth0.com', 'Auth0x'],
  ] as const) {
    const got = await s.getFillCandidate(host, one(issuer));
    const expected = issuer === 'Auth0x' ? null : 'x';
    check(`${host} for ${issuer} → ${expected}`, (got?.accountId ?? null) === expected, JSON.stringify(got));
  }

  // The name on a hosting platform is whatever its owner typed into a form.
  for (const [host, issuer] of [
    ['paypal.pages.dev', 'PayPal'],
    ['coinbase.vercel.app', 'Coinbase'],
    ['binance.github.io', 'Binance'],
    ['kraken.web.app', 'Kraken'],
    ['atlassian.zendesk.com', 'Atlassian'],
    ['github.notion.site', 'GitHub'],
    ['login.paypal.pages.dev', 'PayPal'],
  ] as const) {
    const got = await s.getFillCandidate(host, one(issuer));
    check(`${host} gets no ${issuer} code unasked`, got === null, JSON.stringify(got));
    check(`${host} pins nothing in the popup`, (await s.getSuggestedAccountId(host, one(issuer))) === null);
  }

  // What the user did there still counts, per customer and no further.
  const zendesk = one('Zendesk');
  await s.recordAccountUsage('acme.zendesk.com', 'x', 'site');
  check('a code inserted on acme.zendesk.com fills there again', (await s.getFillCandidate('acme.zendesk.com', zendesk))?.source === 'history');
  check('and under it', (await s.getFillCandidate('help.acme.zendesk.com', zendesk))?.accountId === 'x');
  check('but not on another customer', (await s.getFillCandidate('other.zendesk.com', zendesk)) === null);
  check('nor on the platform itself, where it has never been', (await s.getFillCandidate('www.zendesk.com', zendesk)) === null);
  const tied = [{ ...zendesk[0], id: 'mine', issuer: 'My app', sites: ['myapp.vercel.app'] }];
  check('a site tied by hand fills', (await s.getFillCandidate('myapp.vercel.app', tied))?.source === 'site');
  check('and its neighbour does not', (await s.getFillCandidate('myapp2.vercel.app', tied)) === null);
}
