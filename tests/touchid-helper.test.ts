import { describe, test } from 'vitest';

describe('amygdala-touchid', () => {
  test.todo('should say whether this Mac can use the Secure Enclave, in one line');
  test.todo('should refuse a key that is not 64 lower-case hex and create nothing');
  test.todo('should never overwrite a key file');
  test.todo(
    'should call a key file that is not version 1 JSON with every field unusable, without a prompt',
  );
  test.todo('should call a damaged enclave blob unusable before CryptoKit reads it');
  test.todo('should refuse an unwrap with no file');
});

describe('amygdala-touchid with Touch ID (AMYGDALA_TOUCHID_LIVE=1, by hand)', () => {
  test.todo('should return the wrapped key after a Touch ID approval');
  test.todo('should exit 128 when the prompt is canceled');
});
