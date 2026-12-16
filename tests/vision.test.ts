import { describe, test } from 'vitest';

// Phase 2 media protection spec table (Apple Vision OCR pixel redaction + PDFKit text extraction).
describe('media protection phase 2', () => {
  describe('vision helper and media handler', () => {
    test.todo(
      'forwards clean PNG byte-for-byte with zero re-encode when OCR finds no detector hits (1)',
    );

    test.todo(
      'redacts matched OCR bounding boxes into opaque black boxes on PNG and records hits and redacted counts (2)',
    );

    test.todo('blocks the whole request fail-closed when OCR text holds amygdala own key (3)');

    test.todo(
      'extracts PDF text via PDFKit, scrubs all detectors, and replaces raw PDF with scrubbed text for both agy and claude (4)',
    );

    test.todo(
      'fails closed to Phase 1 strip notice for image-only PDFs with zero extractable text (5)',
    );

    test.todo(
      'fails closed to Phase 1 strip notice for non-PDF documents under documents=extract (6)',
    );

    test.todo(
      'fails closed to Phase 1 strip notice when vision helper is missing, crashes, times out, or input is corrupt (7)',
    );

    test.todo(
      'caches OCR and PDF results by content hash and invalidates when detector revision changes (8)',
    );
  });

  describe('hybrid policy and config validation', () => {
    test.todo(
      'validates [media] extract/redact choices and resolves Hybrid defaults when vision helper is available (9)',
    );
  });

  describe('compiled Swift helper end-to-end (macOS)', () => {
    test.todo(
      'redacts synthetic CUST-0001 from a real PNG while leaving RMSE = 0.33 readable on re-OCR, and extracts synthetic PDF text (10)',
    );
  });
});
