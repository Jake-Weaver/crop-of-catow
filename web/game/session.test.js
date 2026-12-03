// Crop of Catow — localSession tests (chat echo + the on('chat') overload).
//
// Runs: `node web/game/session.test.js`
//
// A local session IS the room: `send({type:'chat', text})` echoes the chat
// back with `from` = your own player name (200-char cap, same as the
// server), and both `on(cb)` and `on('chat', cb)` subscribers receive
// {type:'chat', from, text, ts}. Chat is not a game action: it works while
// the game is still on your placement step, and it never touches the state.

import assert from 'node:assert';

const { localSession } = await import('./session.js');

const s = localSession({
  players: [{ id: 'h1', name: 'Mara', color: '#e0392b' }],
  bots: [{ name: 'Bee', personality: 'balanced', level: 'easy' }],
  map: 'standard',
});
assert.equal(s.you, 'h1', 'the first human is `you`');

const seen = [];
s.on((m) => seen.push(m)); // all-messages subscriber
let overloadMsg = null;
s.on('chat', (m) => {
  overloadMsg = m;
});

// A fresh local session is on Mara's opening placement step — chat is not a
// game action, so it needs no turn.
const ts0 = Date.now();
s.send({ type: 'chat', text: 'hello' });
const chats = seen.filter((m) => m.type === 'chat');
assert.equal(chats.length, 1, 'localSession echoes your own chat');
assert.equal(chats[0].from, 'Mara', 'from = your own player name');
assert.equal(chats[0].text, 'hello');
assert.ok(chats[0].ts >= ts0 && chats[0].ts <= Date.now(), 'ts is an epoch-ms stamp');
assert.equal(overloadMsg.type, 'chat', 'the on(\'chat\') overload receives it too');
assert.equal(overloadMsg.from, 'Mara');

// Chat is ephemeral: it never touches the game state.
assert.equal(s.game.state.chat, undefined);
assert.ok(!JSON.stringify(s.game.state).includes('hello'), 'chat text never lands in state');

// A 201-char chat is rejected with {type:'error', error:'bad-message'} and
// is NOT echoed; exactly 200 chars passes.
s.send({ type: 'chat', text: 'x'.repeat(201) });
assert.ok(
  seen.some((m) => m.type === 'error' && m.error === 'bad-message'),
  'an oversized chat -> bad-message'
);
assert.equal(seen.filter((m) => m.type === 'chat').length, 1, 'the oversized chat was not echoed');
s.send({ type: 'chat', text: 'y'.repeat(200) });
assert.equal(seen.filter((m) => m.type === 'chat').length, 2, 'a 200-char chat passes');
// Whitespace-only / null text is ignored quietly.
s.send({ type: 'chat', text: '   ' });
s.send({ type: 'chat' });
assert.equal(seen.filter((m) => m.type === 'chat').length, 2, 'empty chat is ignored');

// Chat didn't eat the turn: the placement action still applies.
const act = s.game.legalActions('h1').filter((a) => a.ok)[0];
assert.ok(act, 'h1 has a legal placement action');
s.send(act);
assert.ok(
  seen.some((m) => m.type === 'state' && m.state.placement),
  'a game action still applies after chatting'
);

s.destroy();
assert.equal(s.destroyed, true);
console.log('session.test.js: all green');
process.exit(0);
