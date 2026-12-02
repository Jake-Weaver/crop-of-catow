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
  assert.equal(s.host, true, 'a codeless session is the host');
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

console.log('net.test.js: all green');
process.exit(0);
