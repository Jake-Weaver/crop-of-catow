// Crop of Catow — netSession tests with a mocked global WebSocket.
//
// Runs: `node web/game/net.test.js`
//
// Mocks a `WebSocket` that records what the client sends and lets the test
// push server messages; asserts the room/state/end sequence maps to the
// right `cb` messages and that `you`/`code`/`botIds` are exposed.

import assert from 'node:assert';

class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.readyState = 0; // CONNECTING
    FakeWebSocket.instances.push(this);
    setTimeout(() => {
      this.readyState = 1; // OPEN
      if (this.onopen) this.onopen();
    }, 0);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3; // CLOSED
    if (this.onclose) this.onclose();
  }
  // test-side: push a server message
  push(obj) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) });
  }
}
globalThis.WebSocket = FakeWebSocket;

const { netSession } = await import('./net.js');

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const state0 = {
  players: [
    { id: 'h1', name: 'Host' },
    { id: 'b1', name: 'Bee' },
  ],
  turn: 0,
  winner: null,
};

// ---- 1. host path: create -> room -> state -> end ----------------------------
{
  const seen = [];
  const s = netSession({
    name: 'Host',
    map: 'standard',
    bots: [{ name: 'Bee', personality: 'balanced', level: 'easy' }],
    seed: 9,
  });
  // The host flag comes from the server's seat (`you === 'h1'`), so it is
  // unknown (false) until the room reply flips it.
  assert.equal(s.host, false, 'host unknown before the room reply');
  const ws = FakeWebSocket.instances[0];
  assert.match(ws.url, /^wss?:\/\/.+\/catow\/ws$/);
  await tick();
  assert.equal(ws.sent[0].type, 'create');
  assert.equal(ws.sent[0].host.name, 'Host');
  assert.equal(ws.sent[0].bots[0].name, 'Bee');

  s.on((m) => seen.push(m)); // late subscriber gets the current state
  assert.deepEqual(seen, [], 'no state yet — room not answered');

  ws.push({ type: 'room', code: 'CAT12345', you: 'h1', state: state0 });
  assert.equal(s.you, 'h1');
  assert.equal(s.host, true, 'seated as h1 -> the host (may end the game)');
  assert.equal(s.code, 'CAT12345');
  assert.ok(s.botIds.has('b1'), 'bot ids exposed');
  assert.deepEqual(seen[0], { type: 'state', state: state0 }, 'room reply emits the initial state');

  const s2 = { ...state0, turn: 1 };
  ws.push({ type: 'state', state: s2 });
  assert.deepEqual(seen[1], { type: 'state', state: s2 }, 'state broadcasts flow through');

  // send() only on your turn: turn 1 is b1's, so the host's roll is withheld...
  s.send({ type: 'roll' });
  assert.equal(ws.sent.length, 1, 'not your turn -> no send');
  ws.push({ type: 'state', state: state0 }); // back to h1's turn
  s.send({ type: 'roll' });
  assert.deepEqual(ws.sent[ws.sent.length - 1], { type: 'action', action: { type: 'roll' } });

  ws.push({ type: 'end' });
  assert.equal(seen[seen.length - 1].type, 'end', '{type:end} reaches subscribers');
  s.send({ type: 'roll' });
  assert.equal(ws.sent.length, 2, 'no actions after the end');
  s.destroy();
  assert.equal(s.destroyed, true);
}

// ---- 2. friend path: join with a code ----------------------------------------
{
  const s = netSession({ code: 'CAT12345', name: 'Fred' });
  const ws = FakeWebSocket.instances[1];
  assert.equal(s.host, false, 'a code session is a joiner');
  await tick();
  assert.deepEqual(ws.sent[0], { type: 'join', code: 'CAT12345', name: 'Fred' });
  ws.push({ type: 'room', code: 'CAT12345', you: 'h2', state: { ...state0, players: [...state0.players, { id: 'h2', name: 'Fred' }] } });
  assert.equal(s.you, 'h2');
  assert.equal(s.host, false, 'seated as h2 -> not the host (End stays disabled)');
  assert.equal(s.code, 'CAT12345');
  s.destroy();
}

// ---- 3. error + reconnect (a friend with a code) -------------------------------
{
  const s = netSession({ code: 'CAT12345', name: 'Fred' });
  const ws = FakeWebSocket.instances[2];
  await tick();
  const seen = [];
  s.on((m) => seen.push(m));
  ws.push({ type: 'error', error: 'no-such-room' });
  assert.deepEqual(seen[0], { type: 'error', error: 'no-such-room' });

  // Socket drops: with a code, a new socket opens on backoff and re-joins by name.
  const before = FakeWebSocket.instances.length;
  ws.close();
  await tick(2500); // first backoff attempt (~2s)
  assert.ok(FakeWebSocket.instances.length > before, 'a reconnect socket was opened');
  const ws2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  assert.ok(
    ws2.sent.some((m) => m.type === 'join' && m.code === 'CAT12345' && m.name === 'Fred'),
    'the reconnect re-joined with the same code + name'
  );
  s.destroy();
  const total = FakeWebSocket.instances.length;
  await tick(3000); // longer than the next backoff step — no more sockets
  assert.equal(FakeWebSocket.instances.length, total, 'destroy() stops reconnecting');
}

// ---- 4. chat: forward to the server + listen for broadcasts --------------------
{
  const s = netSession({ code: 'CAT12345', name: 'Fred' });
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  assert.equal(s.host, false, 'a code session is a joiner');
  await tick();
  assert.deepEqual(ws.sent[0], { type: 'join', code: 'CAT12345', name: 'Fred' });

  const seen = [];
  s.on((m) => seen.push(m));
  let overloadMsg = null;
  s.on('chat', (m) => {
    overloadMsg = m;
  }); // the on('chat', cb) overload

  // Server's room reply: turn 1 is the bot's, so game actions are withheld
  // — but chat is NOT a game action and goes regardless of the turn.
  ws.push({ type: 'room', code: 'CAT12345', you: 'h2', state: { ...state0, turn: 1 } });
  s.send({ type: 'chat', text: 'yo room' });
  assert.deepEqual(
    ws.sent[ws.sent.length - 1],
    { type: 'chat', text: 'yo room' },
    'chat forwards as {type:chat, text} (not wrapped in an action)'
  );
  // The chat send must NOT have leaked a game action.
  assert.ok(!ws.sent.some((m) => m.type === 'action'), 'no action was sent on a bot\'s turn');

  // A server chat broadcast reaches both on(cb) and the on('chat') overload
  // with the {from, text, ts} payload.
  ws.push({ type: 'chat', from: 'Host', text: 'hi fred', ts: 123 });
  const chats = seen.filter((m) => m.type === 'chat');
  assert.deepEqual(
    chats[chats.length - 1],
    { type: 'chat', from: 'Host', text: 'hi fred', ts: 123 },
    'the chat message flows to on(cb) subscribers'
  );
  assert.equal(overloadMsg.from, 'Host', 'the on(\'chat\') overload receives it');
  assert.equal(overloadMsg.text, 'hi fred');
  assert.equal(overloadMsg.ts, 123);

  // Ephemeral: a LATE subscriber gets the state catch-up but no chat
  // history (chat is not stored anywhere).
  const late = [];
  s.on((m) => late.push(m));
  assert.ok(late.some((m) => m.type === 'state'), 'a late subscriber gets the state catch-up');
  assert.ok(!late.some((m) => m.type === 'chat'), 'no chat history for a late subscriber');
  s.destroy();
}

// ---- 5. default room: a CODE session the server seats as h1 IS the host ---------
// Regression: the default room's FIRST joiner arrives with a code but the server
// seats them as `h1` (the host). The old client derived `host` from
// "!config.code", so this person's End button was disabled even though the
// server would have let them end it. `host` now tracks the server's `you`.
{
  const s = netSession({ code: 'PEANUTS', name: 'Pea' });
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  assert.equal(s.host, false, 'host unknown before the room reply');
  await tick();
  assert.deepEqual(ws.sent[0], { type: 'join', code: 'PEANUTS', name: 'Pea' });
  ws.push({ type: 'room', code: 'PEANUTS', you: 'h1', state: state0 });
  assert.equal(s.you, 'h1');
  assert.equal(s.host, true, 'first joiner of the default room is seated h1 -> host');
  s.destroy();
}

console.log('net.test.js: all green');
process.exit(0);
