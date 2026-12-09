import { MIN_SECRET_CHARS, type Secret } from './detector.ts';
import type { SecretSource } from './source.ts';

/** The secrets can't be loaded; the message names an item or the prefix, never a value. */
export class SecretsError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SecretsError';
  }
}

/**
 * Every item under `prefix`, read and checked: none at all would protect nothing, and a short
 * value would garble ordinary text, so either refuses (decision 46).
 */
export function readSecrets(source: SecretSource, prefix: string): readonly Secret[] {
  const names = source.names(prefix);
  if (names.length === 0) {
    throw new SecretsError(
      `no Keychain items under "${prefix}": add one, or remove the secret detector`,
    );
  }
  return names.map((name) => {
    const value = source.value(name);
    if (value.length < MIN_SECRET_CHARS) {
      throw new SecretsError(
        `"${name}" holds fewer than ${String(MIN_SECRET_CHARS)} characters, which would garble ordinary text`,
      );
    }
    return { name, value };
  });
}
