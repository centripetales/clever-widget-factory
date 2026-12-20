// Run: node --test lambda/cwf-image-compressor/captureTime.test.js
import { test } from 'node:test';
import assert from 'node:assert';
import { exifCaptureInstant } from './captureTime.mjs';

// The Date exifr builds from "2026:11:27 11:22:00", in this runtime's timezone.
const wallClock = new Date(2026, 10, 27, 11, 22, 0);

test('a camera time with no offset is Manila time', () => {
  assert.strictEqual(exifCaptureInstant(wallClock), '2026-11-27T03:22:00.000Z');
});

test("the photo's own offset wins", () => {
  assert.strictEqual(exifCaptureInstant(wallClock, '+08:00'), '2026-11-27T03:22:00.000Z');
  assert.strictEqual(exifCaptureInstant(wallClock, '+00:00'), '2026-11-27T11:22:00.000Z');
  assert.strictEqual(exifCaptureInstant(wallClock, '-05:00'), '2026-11-27T16:22:00.000Z');
});

test('a blank or malformed offset falls back to Manila', () => {
  assert.strictEqual(exifCaptureInstant(wallClock, '   :  '), '2026-11-27T03:22:00.000Z');
});

test('an unreadable time is left unset', () => {
  assert.strictEqual(exifCaptureInstant('not a date'), null);
});
