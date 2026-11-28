import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { FACES, faceOf, readFace } from '../src/face.js';
import { AGENT, orderTag } from '../src/chat.js';

test('readFace takes the face tag out of a reply and keeps the order tag readable', () => {
  assert.deepEqual(readFace('[happy] Hey! Takaki here.'), { face: 'happy', text: 'Hey! Takaki here.' });
  const r = '[question] Okay, 1 USDT sell is on the card. [ORDER sell 1]';
  assert.equal(readFace(r).face, 'question');
  assert.deepEqual(orderTag(r), { side: 'sell', amount: 1 });
  assert.equal(readFace(r).text, 'Okay, 1 USDT sell is on the card. [ORDER sell 1]'); // the page strips the order tag itself
});

test('readFace hides a tag still being typed, keeps the last face, and ignores unknown brackets', () => {
  assert.deepEqual(readFace('[expl'), { face: null, text: '' });
  assert.equal(readFace('[explaining] Price is 0.5. [relaxed] Nothing urgent.').face, 'idle');
  assert.equal(readFace('[explaining] Price is 0.5. [relaxed] Nothing urgent.').text, 'Price is 0.5. Nothing urgent.');
  assert.deepEqual(readFace('see [note] here'), { face: null, text: 'see [note] here' });
  assert.equal(readFace('plain reply').face, null);
});

test('every face the agent is told to use has art, and faceOf never turns ORDER into a face', () => {
  const told = [...AGENT.matchAll(/\[([a-z]+)\] (?:greetings|only|at|the|when|losses|acknowledging|cheering)/g)].map((m) => m[1]);
  assert.ok(told.length >= 10);
  for (const f of told) assert.ok(FACES.includes(f), f);
  assert.equal(faceOf('ORDER'), null);
  const art = new URL('../public/img/takaki/', import.meta.url);
  if (existsSync(art)) for (const f of FACES) assert.ok(existsSync(new URL(`${f}.webp`, art)), `${f}.webp`);
});
