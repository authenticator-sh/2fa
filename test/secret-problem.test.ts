// What the manual form says about a refused secret.

import { check } from './harness';

export async function run(): Promise<void> {
  const { secretProblem, secretCharsKind, validateSecret } = await import('@/utils/totp');

  check('a 6-digit code is named as a code', secretProblem('123456') === 'code');
  check('a spaced 6-digit code too', secretProblem('123 456') === 'code');
  check('0, 1, 8, 9 are the wrong characters', secretProblem('JBSWY3DPEHPK3PX0') === 'chars');
  check('symbols are the wrong characters', secretProblem('JBSWY3DP@HPK3PXP') === 'chars');
  check('a half key is short', secretProblem('JBSWY3DP') === 'short');
  check('a good key has no problem', secretProblem('JBSWY3DPEHPK3PXP') === null);
  check('grouped, lower-case keys are not a problem', secretProblem('jbsw y3dp-ehpk-3pxp') === null);
  check('every problem is also a refusal', !validateSecret('123456') && !validateSecret('JBSWY3DP') && !validateSecret('JBSWY3DPEHPK3PX0'));

  // The kind sent beside "wrong characters": what was typed, never the key.
  // `digits` in 1.16.3 was all four of these; they add up to it.
  check('a 0 for an O in a whole key is "digits_typo"', secretCharsKind('JBSWY3DPEHPK3PX0') === 'digits_typo' && secretCharsKind('jbsw y3dp ehpk 3p81') === 'digits_typo');
  check('digits alone are "numeric"', secretCharsKind('1 202 555 0147') === 'numeric' && secretCharsKind('12345') === 'numeric');
  check('a short code with a wrong character is "digits_short"', secretCharsKind('A1B2-C3D4') === 'digits_short');
  check('key-length with many wrong characters stays "digits"', secretCharsKind('A1B8C9D0E1F8G9H0J1') === 'digits');
  check('a key printed in hex is "hex"', secretCharsKind('3132333435363738393031323334353637383930') === 'hex');
  // One `link` until 1.16.3; an otpauth link and a web address want opposite answers.
  check('a pasted otpauth link is "link_otpauth"', secretCharsKind('otpauth://totp/a?secret=JBSWY3DPEHPK3PXP') === 'link_otpauth' && secretCharsKind('uri: "otpauth://totp/a"') === 'link_otpauth');
  check('a web address is "link_web"', secretCharsKind('https://example.com/setup') === 'link_web');
  check('any other scheme stays "link"', secretCharsKind('phonefactor://activate_account?code=1') === 'link');
  check('an address is "email"', secretCharsKind('someone@example.com') === 'email');
  check('other alphabets are "nonlatin"', secretCharsKind('ключ от аккаунта') === 'nonlatin');
  // `symbols` in 1.16.3 was all three of these.
  check('anything else is "symbols"', secretCharsKind('JBSWY3DP@HPK3PXP') === 'symbols');
  check('a good key behind a label is "labelled"', secretCharsKind('Secret: JBSW Y3DP EHPK 3PXP') === 'labelled' && secretCharsKind('secret=JBSWY3DPEHPK3PXP') === 'labelled');
  check('a good key in quotes or brackets is "labelled"', secretCharsKind('"JBSWY3DPEHPK3PXP"') === 'labelled' && secretCharsKind('(JBSWY3DPEHPK3PXP).') === 'labelled');
  check('a bad key behind a label is not', secretCharsKind('Secret: JBSWY3DP@HPK3PXP') === 'symbols');
  check('a Base64 key is "base64"', secretCharsKind('3q2+7wABAgMEBQYHCAkKCw==') === 'base64' && secretCharsKind('3q2/7wABAgMEBQYHCAkKCw') === 'base64');

  // The key field reads a pasted link wherever it sits in what was pasted.
  const { otpauthLinksIn } = await import('@/utils/uri-import');
  const { parseOTPAuthURL } = await import('@/utils/qr-parser');
  const LINK = 'otpauth://totp/Acme:bob@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Acme';
  const only = (text: string) => {
    const links = otpauthLinksIn(text);
    return links.length === 1 ? links[0] : null;
  };
  check('a clean link is found as it is', only(LINK) === LINK);
  check('a key is not a link', otpauthLinksIn('JBSWY3DPEHPK3PXP').length === 0 && otpauthLinksIn('https://example.com').length === 0);
  check('the quotes and comma of a JSON export are left behind', only(`"uri": "${LINK}",`) === LINK);
  check('a label in front and a note after are left behind', only(`TOTP: ${LINK} (copied from the old phone)`) === LINK);
  check('angle brackets and a full stop are left behind', only(`<${LINK}>.`) === LINK);
  check('a bracket the link opened itself stays', only('otpauth://totp/a?secret=JBSWY3DPEHPK3PXP&issuer=Acme%20(EU)') === 'otpauth://totp/a?secret=JBSWY3DPEHPK3PXP&issuer=Acme%20(EU)');
  check('a bracket around the link goes', only(`(${LINK})`) === LINK);
  check('what is found is a link the parser reads', parseOTPAuthURL(only(`"${LINK}",`) as string)?.secret === 'JBSWY3DPEHPK3PXP');
  check('upper case is still a link', only(`x OTPAUTH://TOTP/a?secret=JBSWY3DPEHPK3PXP`) === 'OTPAUTH://TOTP/a?secret=JBSWY3DPEHPK3PXP');
  check('two links are two, joined by a space or by nothing', otpauthLinksIn(`${LINK} ${LINK}`).length === 2 && otpauthLinksIn(`${LINK}${LINK}`).length === 2);
  check('a migration link is found too', only('otpauth-migration://offline?data=CgoKBUhlbGxv') === 'otpauth-migration://offline?data=CgoKBUhlbGxv');

  // What a paste that added nothing was: the kind beside links_error, never the text.
  const { linksFailKind, planURIImport } = await import('@/utils/uri-import');
  const kindOf = (text: string) => linksFailKind(text, planURIImport(text));
  check('a broken otpauth link is "otpauth_bad"', kindOf('otpauth://totp/a?secret=') === 'otpauth_bad');
  check('a broken migration link is "migration_bad"', kindOf('otpauth-migration://offline?data=%%%') === 'migration_bad');
  check('a counter-based link is "hotp"', kindOf('otpauth://hotp/a?secret=JBSWY3DPEHPK3PXP&counter=1') === 'hotp');
  check('a bare key is "key"', kindOf('JBSW Y3DP EHPK 3PXP') === 'key');
  check('a 6-digit code is "code"', kindOf('123 456') === 'code');
  check('a web address is "web"', kindOf('https://github.com/settings/security') === 'web');
  check('JSON is "json"', kindOf('{"entries": []}') === 'json');
  check('anything else is "text"', kindOf('my github account') === 'text');
}
