import './support/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { measure, validatePostText, validateAltText, addUtm, isApprovedDestination } from '../src/lib/xtext.js';

test('weighted length: plain Latin text at the 280 boundary', () => {
  assert.equal(measure('a'.repeat(280)).weightedLength, 280);
  assert.equal(validatePostText('a'.repeat(280)).issues.length, 0);
  assert.equal(validatePostText('a'.repeat(281)).issues.length, 1);
});

test('URLs count as 23 regardless of their length', () => {
  const short = measure('See https://x.co');
  const long = measure(`See https://example.com/${'p'.repeat(200)}?utm_source=x&utm_medium=social`);
  assert.equal(short.weightedLength, 4 + 23);
  assert.equal(long.weightedLength, 4 + 23);
  // A caption at the limit that includes a long URL is still valid.
  const filler = 'b'.repeat(280 - 24);
  assert.equal(validatePostText(`${filler} https://example.com/${'q'.repeat(300)}`).issues.length, 0);
});

test('emoji (including ZWJ sequences) weigh 2; CJK weighs 2; accented Latin weighs 1', () => {
  assert.equal(measure('👋').weightedLength, 2);
  assert.equal(measure('👩‍👩‍👧‍👦').weightedLength, 2);
  assert.equal(measure('日本語').weightedLength, 6);
  assert.equal(measure('café naïve').weightedLength, 10);
  assert.equal(measure('😀'.repeat(140)).weightedLength, 280);
  assert.ok(validatePostText('😀'.repeat(141)).issues.length > 0);
  assert.equal(measure('हिन्दी').weightedLength, 6, 'Devanagari (U+0900–097F) is inside the weight-1 range 0–4351');
  assert.equal(measure('مرحبا').weightedLength, 5, 'Arabic weighs 1 per code point');
  assert.equal(measure('안녕').weightedLength, 4, 'Hangul syllables weigh 2');
});

test('NFC normalization: decomposed and composed forms count the same', () => {
  assert.equal(measure('é').weightedLength, measure('é').weightedLength);
});

test('hidden direction/control characters are rejected', () => {
  assert.ok(validatePostText('Hello‮world').issues.some((i) => /hidden/.test(i)));
});

test('first reply is measured separately from the caption', () => {
  const cap = validatePostText('a'.repeat(280), 'Caption');
  const rep = validatePostText('r'.repeat(280), 'First reply');
  assert.equal(cap.issues.length + rep.issues.length, 0);
  assert.match(validatePostText('r'.repeat(300), 'First reply').issues[0], /^First reply/);
});

test('alt text limit is 1000 characters', () => {
  assert.equal(validateAltText('x'.repeat(1000)).issues.length, 0);
  assert.equal(validateAltText('x'.repeat(1001)).issues.length, 1);
  assert.equal(validateAltText('').issues.length, 1);
});

test('UTM tagging and approved destinations', () => {
  const u = addUtm('https://shop.example/p/1?ref=a', { campaign: 'fall', content: 'd1' });
  assert.match(u, /utm_source=x/); assert.match(u, /utm_campaign=fall/); assert.match(u, /ref=a/);
  assert.ok(isApprovedDestination('https://www.shop.example/x', ['shop.example']));
  assert.ok(!isApprovedDestination('https://shop.example.evil.test/x', ['shop.example']));
});
