import { describe, expect, test } from 'vitest';
import type { Run } from '../../src/process.ts';
import { KeychainSecrets, SecretReadError, servicesIn } from '../../src/secrets/source.ts';

// A dump as `security dump-keychain` prints it, without -d: attributes, never data. Synthetic.
const DUMP = [
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
  'version: 512',
  'class: "genp"',
  'attributes:',
  '    "acct"<blob>="someone"',
  '    "svce"<blob>="amygdala-secret/db/two"',
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
  'class: "inet"',
  'attributes:',
  '    "svce"<blob>="amygdala-secret/not-a-generic-password"',
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
  'class: "genp"',
  'attributes:',
  `    "svce"<blob>=0x${Buffer.from('amygdala-secret/db/one').toString('hex').toUpperCase()}  "amygdala-secret/db/one"`,
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
  'class: "genp"',
  'attributes:',
  '    "svce"<blob>="wifi-at-home"',
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"',
  'class: "genp"',
  'attributes:',
  '    "svce"<blob>=<NULL>',
].join('\n');

/** A fake `security`: the dump for dump-keychain, `values` by -s name, `exit` for anything else. */
function fake(values: Readonly<Record<string, string>>, exit = 0) {
  const calls: (readonly string[])[] = [];
  const run: Run = (command, args) => {
    calls.push(args);
    if (args[0] === 'dump-keychain') return { status: 0, stdout: DUMP, stderr: '' };
    const name = String(args[args.indexOf('-s') + 1]);
    const value = values[name];
    if (exit !== 0) return { status: exit, stdout: '', stderr: '' };
    return value === undefined
      ? { status: 44, stdout: '', stderr: '' }
      : { status: 0, stdout: `${value}\n`, stderr: '' };
  };
  return { run, calls };
}

// E6a (#133): the Keychain as a source of secrets. Rows are #133's.
describe('secret source', () => {
  test('lists item names from a dump, quoted and hex, and never a value (10)', () => {
    expect(servicesIn(DUMP)).toEqual([
      'amygdala-secret/db/two',
      'amygdala-secret/db/one',
      'wifi-at-home',
    ]);
  });

  test('lists only names under the prefix, sorted, without reading any (5)', () => {
    // Assemble
    const { run, calls } = fake({});

    // Act
    const names = new KeychainSecrets(run).names('amygdala-secret/');

    // Assert
    expect(names).toEqual(['amygdala-secret/db/one', 'amygdala-secret/db/two']);
    expect(calls).toEqual([['dump-keychain']]);
  });

  test('reads one item by name, and names it when the dialog is denied (7)', () => {
    // Assemble
    const name = 'amygdala-secret/db/one';
    const value = 'Tr0ub4dor&3-horse';

    // Act and assert
    expect(new KeychainSecrets(fake({ [name]: value }).run).value(name)).toBe(value);
    expect(() => new KeychainSecrets(fake({}, 128).run).value(name)).toThrow(
      new SecretReadError(`the Keychain dialog for "${name}" was denied`),
    );
    expect(() => new KeychainSecrets(fake({}).run).value(name)).toThrow(
      `no Keychain item "${name}"`,
    );
    expect(() => new KeychainSecrets(fake({}, 51).run).value(name)).toThrow('security exit 51');
  });

  test('says so when the Keychain cannot be listed', () => {
    const run: Run = () => ({ status: 36, stdout: '', stderr: '' });
    expect(() => new KeychainSecrets(run).names('amygdala-secret/')).toThrow('security exit 36');
  });
});
