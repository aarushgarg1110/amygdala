// D1a (#70): the wire test's search. Every encoded body here is built by hand, independently of
// wire/search.ts, so a wrong form in the search can't also change what the test expects.
import { describe, test } from 'vitest';

// Mixed case, a space and quotes, so that every form below differs from every other.
const VALUE = 'Cust "Q 42"';
const bytes = Buffer.from(VALUE);
const base64At = (offset: number) =>
  Buffer.concat([Buffer.from('xyz'.slice(0, offset)), bytes, Buffer.from(' tail')]).toString(
    'base64',
  );
const everyByte = (format: (byte: number) => string) => [...bytes].map(format).join('');
const hex2 = (byte: number) => byte.toString(16).padStart(2, '0');
const unicode = (text: string) =>
  [...Array(text.length).keys()]
    .map((at) => `\\u${text.charCodeAt(at).toString(16).padStart(4, '0')}`)
    .join('');

const FORMS = [
  { form: 'plain', body: `before ${VALUE} after` },
  { form: 'any case', body: VALUE.toUpperCase() },
  { form: 'any case', body: VALUE.toLowerCase() },
  { form: 'hex', body: bytes.toString('hex') },
  { form: 'hex', body: bytes.toString('hex').toUpperCase() },
  { form: 'base64+0', body: base64At(0) },
  { form: 'base64+1', body: base64At(1) },
  { form: 'base64+2', body: base64At(2) },
  { form: 'url', body: `q=${encodeURIComponent(VALUE)}` },
  { form: 'url bytes', body: everyByte((byte) => `%${hex2(byte)}`) },
  { form: 'url bytes', body: everyByte((byte) => `%${hex2(byte).toUpperCase()}`) },
  { form: 'json', body: JSON.stringify({ text: VALUE }) },
  { form: 'json unicode', body: unicode(VALUE) },
  { form: 'json unicode', body: unicode(VALUE).toUpperCase() },
];

const LOOKALIKES = [
  { name: 'another ID', body: 'Cust "Q 43"' },
  { name: 'a shorter one', body: 'Cust "Q 4' },
  { name: 'the base64 of another value', body: Buffer.from('Cust "Q 43"').toString('base64') },
  { name: 'the hex of another value', body: Buffer.from('Cust "Q 43"').toString('hex') },
];

const ENCODINGS = ['gzip', 'x-gzip', 'deflate', 'raw deflate', 'br', 'zstd', 'gzip, br'];

describe('every form of a value', () => {
  test.skip.each(FORMS)('finds the value written as $form in a body', () => undefined);
  test.skip.each(['url', 'header x-note', 'body'])('finds the value in the $0', () => undefined);
  test.skip.each(ENCODINGS)(
    'finds the value in a body sent with content-encoding %s',
    () => undefined,
  );
  test.skip.each(LOOKALIKES)('does not match $name', () => undefined);
});

describe('what a hit says', () => {
  test.skip('names the value, its route, the form, the request and where in it', () => undefined);
  test.skip('reports one hit per place, under the first form that matches there', () => undefined);
});

describe('bodies it cannot read', () => {
  test.skip.each(['an unknown content-encoding', 'a corrupt gzip body'])(
    'reports %s as undecodable, never as searched',
    () => undefined,
  );
  test.skip('still finds a plain value in an undecodable body', () => undefined);
});
