// D1a (#70): the wire test's search. Every encoded body here is built by hand, independently of
// wire/search.ts, so a wrong form in the search can't also change what the test expects.
import {
  brotliCompressSync,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { MIN_VALUE_BYTES, search, type Recorded } from '../../wire/search.ts';

// Mixed case, a space, quotes and a slash, with hex digits a-f in its bytes, so that every form
// below differs from every other, upper-case hex included.
const VALUE = 'Jinx "Q 4/2"';
const PLANTED = { route: 'read', value: VALUE };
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

const request = (over: Partial<Recorded> = {}): Recorded => ({
  n: 1,
  method: 'POST',
  host: 'api.anthropic.com',
  url: '/v1/messages',
  headers: [['content-type', 'application/json']],
  body: Buffer.alloc(0),
  ...over,
});
const withBody = (body: string | Buffer, headers: Recorded['headers'] = []) =>
  request({ body: Buffer.from(body), headers });
const placesOf = (requests: Recorded[]) =>
  search(requests, [PLANTED]).hits.map((hit) => [hit.form, hit.where]);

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

const OTHER = 'Jinx "Q 4/3"';
const LOOKALIKES = [
  { name: 'another ID', body: OTHER },
  { name: 'a shorter one', body: VALUE.slice(0, -1) },
  { name: 'the base64 of another value', body: Buffer.from(OTHER).toString('base64') },
  { name: 'the hex of another value', body: Buffer.from(OTHER).toString('hex') },
];

// The value appears first in two pieces, then whole at the end, which encoders write as references
// back to the pieces; so no encoded body holds it as it is (zstd stores short literals raw).
const [HEAD, TAIL] = [VALUE.slice(0, 5), VALUE.slice(5)];
const TEXT = Buffer.from(
  `${HEAD}${'the quick brown fox '.repeat(40)}${TAIL}${' jumps'.repeat(40)} ${VALUE}`,
);
const ENCODINGS: { name: string; header: [string, string]; body: Buffer }[] = [
  { name: 'gzip', header: ['content-encoding', 'gzip'], body: gzipSync(TEXT) },
  { name: 'x-gzip', header: ['content-encoding', 'x-gzip'], body: gzipSync(TEXT) },
  { name: 'deflate', header: ['content-encoding', 'deflate'], body: deflateSync(TEXT) },
  { name: 'raw deflate', header: ['content-encoding', 'deflate'], body: deflateRawSync(TEXT) },
  { name: 'br', header: ['content-encoding', 'br'], body: brotliCompressSync(TEXT) },
  { name: 'zstd', header: ['content-encoding', 'zstd'], body: zstdCompressSync(TEXT) },
  {
    name: 'gzip, br (applied in that order)',
    header: ['content-encoding', 'gzip, br'],
    body: brotliCompressSync(gzipSync(TEXT)),
  },
  { name: 'gzip, named in capitals', header: ['Content-Encoding', 'GZIP'], body: gzipSync(TEXT) },
];

describe('every form of a value', () => {
  test.each(FORMS)('finds the value written as $form in a body', ({ form, body }) => {
    // Arrange
    const requests = [withBody(body)];

    // Act
    const found = placesOf(requests);

    // Assert
    expect(found).toEqual([[form, 'body']]);
  });

  test.each([
    { where: 'url', requests: [request({ url: `/v1/messages?note=${VALUE}` })] },
    { where: 'header x-note', requests: [request({ headers: [['x-note', VALUE]] })] },
    { where: 'body', requests: [withBody(VALUE)] },
  ])('finds the value in the $where', ({ where, requests }) => {
    expect(placesOf(requests)).toEqual([['plain', where]]);
  });

  test.each(ENCODINGS)('finds the value in a body sent with $name', ({ header, body }) => {
    // Arrange: the encoded bytes alone hold no form of the value.
    expect(placesOf([withBody(body)])).toEqual([]);

    // Act
    const found = search([withBody(body, [header])], [PLANTED]);

    // Assert
    expect(found.hits.map((hit) => [hit.form, hit.where])).toEqual([['plain', 'body']]);
    expect(found.undecodable).toEqual([]);
  });

  test.each(LOOKALIKES)('does not match $name', ({ body }) => {
    expect(placesOf([withBody(body)])).toEqual([]);
  });

  test.each([
    { size: MIN_VALUE_BYTES - 1, refused: true },
    { size: MIN_VALUE_BYTES, refused: false },
  ])('refuses a value of $size bytes: $refused', ({ size, refused }) => {
    const planted = [{ route: 'typed', value: 'x'.repeat(size) }];
    const run = () => search([withBody('nothing here')], planted);
    if (refused) expect(run).toThrow(/at least 8 bytes/);
    else expect(run).not.toThrow();
  });
});

describe('what a hit says', () => {
  test('names the value, its route, the form, the request and where in it', () => {
    // Arrange
    const sent = request({ n: 7, headers: [['x-note', bytes.toString('hex')]] });

    // Act
    const { hits } = search([withBody('nothing'), sent], [PLANTED]);

    // Assert
    expect(hits).toEqual([
      { route: 'read', value: VALUE, form: 'hex', request: sent, where: 'header x-note' },
    ]);
  });

  test('reports one hit per place, under the first form that matches there', () => {
    // Arrange: the body holds the value plain and as hex; the URL holds it once.
    const sent = request({
      url: `/v1/messages?note=${encodeURIComponent(VALUE)}`,
      body: Buffer.from(`${bytes.toString('hex')} ${VALUE}`),
    });

    // Act
    const found = placesOf([sent]);

    // Assert
    expect(found).toEqual([
      ['url', 'url'],
      ['plain', 'body'],
    ]);
  });

  test('finds each planted value on its own', () => {
    const planted = [PLANTED, { route: 'bash', value: OTHER }];
    const { hits } = search([withBody(`${OTHER} and ${VALUE}`)], planted);
    expect(hits.map((hit) => hit.route)).toEqual(['read', 'bash']);
  });
});

describe('bodies it cannot read', () => {
  test.each([
    {
      name: 'an unknown content-encoding',
      sent: withBody('plain text', [['content-encoding', 'compress']]),
      reason: 'unknown content-encoding "compress"',
    },
    {
      name: 'a corrupt gzip body',
      sent: withBody(Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3]), [
        ['content-encoding', 'gzip'],
      ]),
      reason: 'gzip did not decode',
    },
  ])('reports $name as undecodable, never as searched', ({ sent, reason }) => {
    const { hits, undecodable } = search([sent], [PLANTED]);
    expect(hits).toEqual([]);
    expect(undecodable.map((entry) => entry.request)).toEqual([sent]);
    expect(undecodable[0]?.reason).toContain(reason);
  });

  test('reads a body marked identity as it came', () => {
    const { hits, undecodable } = search(
      [withBody(VALUE, [['content-encoding', 'identity']])],
      [PLANTED],
    );
    expect(hits.map((hit) => hit.form)).toEqual(['plain']);
    expect(undecodable).toEqual([]);
  });

  test('still finds a plain value in an undecodable body', () => {
    const sent = withBody(VALUE, [['content-encoding', 'compress']]);
    const { hits, undecodable } = search([sent], [PLANTED]);
    expect(hits.map((hit) => hit.form)).toEqual(['plain']);
    expect(undecodable).toHaveLength(1);
  });
});

// D2a (#80): where in a messages request a hit sits. Rows are #80's.
describe('places in a messages request', () => {
  test.skip.each([
    'system',
    'tools',
    'user text',
    'a system reminder',
    'a system-role message',
    'a tool_result, its tool resolved by id',
    'a tool_use input',
    'assistant text',
    'another top-level key',
  ])('names the place of a value in %s (1)', () => undefined);
  test.skip('tags a request with an agent id header as subagent (1)', () => undefined);
  test.skip.each(['a body that is not JSON', 'JSON without messages'])(
    'keeps body as the place for %s (2)',
    () => undefined,
  );
  test.skip('reports a raw hit that no part holds as body (2)', () => undefined);
});

describe('the mode of a run', () => {
  test.skip.each(['thread', 'full-history'])('reads a %s run (5)', () => undefined);
});
