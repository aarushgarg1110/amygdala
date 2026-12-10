import { describe, test } from 'vitest';

describe('touchIdAvailable', () => {
  test.todo('should report the helper as not built without running anything');
  test.todo("should pass on the helper's answer: available, or its one-line reason");
});

describe('wrapKey', () => {
  test.todo('should pass the key on stdin, never in the arguments');
  test.todo('should refuse to overwrite and name any other failure by its exit code');
  test.todo('should refuse a key that is not 64 lower-case hex before running anything');
});

describe('unwrapKey', () => {
  test.todo('should return the key the helper prints, with the file and reason as arguments');
  test.todo('should call a malformed key unusable rather than return it');
  test.todo('should report a canceled prompt');
  test.todo("should report an unusable key file with the helper's reason");
  test.todo('should call a helper killed by a signal unusable');
  test.todo('should report that there is no screen to prompt on');
  test.todo('should throw on any other exit, naming the code');
  test.todo("should never put the helper's stdout in an error");
});
