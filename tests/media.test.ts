import { describe, test } from 'vitest';

// Phase 1 media protection spec table (documents & tool images stripped fail-closed by default).
describe('media protection phase 1', () => {
  describe('agy provider media rewriting', () => {
    test.todo(
      'strips application/pdf from functionResponse.parts, drops empty parts, resolves $ref, and appends notice to response (1)',
    );

    test.todo(
      'strips image/* from functionResponse.parts (camelCase and snake_case) and appends tool-image notice (2)',
    );

    test.todo(
      'strips sibling inlineData images in a contents turn carrying a functionResponse (3)',
    );

    test.todo(
      'strips top-level user inlineData documents (PDF, audio, video, unknown non-image MIME) into text parts (4)',
    );

    test.todo(
      'keeps top-level user inlineData images by default and strips them when userImages is strip (5)',
    );
  });

  describe('claude provider media rewriting', () => {
    test.todo('strips user-message base64 document blocks into text notices (6)');

    test.todo(
      'strips image and document blocks inside tool_result while preserving sibling tokenized text blocks (7)',
    );

    test.todo(
      'keeps top-level user image blocks by default and strips them when userImages is strip (8)',
    );

    test.todo(
      'strips malformed unwrapped base64 blocks without media_type fail-closed as documents (12)',
    );
  });

  describe('scrubber, audit, and config integration', () => {
    test.todo(
      'serializes rewritten body (and re-gzips gzipped requests) when media is stripped even with zero text detector hits (9)',
    );

    test.todo(
      'forwards binary payloads untouched when documents and tool_images are explicitly allowed (10)',
    );

    test.todo(
      'parses [media] config table with safe defaults and refuses unknown keys or invalid choices (11)',
    );
  });
});
