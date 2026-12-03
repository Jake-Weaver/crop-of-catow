// Crop of Catow — transport tests (real `ws` clients on an ephemeral port).
//
// Runs: `node index.test.js` (or `npm run test:transport` in server/).
// Host creates a room, a friend joins by name, the friend's action is
// applied, both clients see the same state, and bad codes get
// `{type:'error', error:'no-such-room'}`.

import assert from 'node:assert';
import http from 'node:http';
import WebSocket from 'ws';
import { startServer, newCode } from './index.js';

// Fail fast if the suite wedges (bot timers keep the loop alive).
const kill = setTimeout(() => {
  console.error('index.test.js: timed out (45s)');
  process.exit(1);
}, 45000);
kill.unref();

const { server } = startServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

function client() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/catow/ws`);
  const queue = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  return {
    ws,
    next(timeoutMs = 8000) {
      return new Promise((resolve, reject) => {
        if (queue.length) return resolve(queue.shift());
        const t = setTimeout(() => reject(new Error('timed out waiting for a message')), timeoutMs);
        waiters.push((m) => {
          clearTimeout(t);
          resolve(m);
        });
      });
    },
    // Wait for the socket to open (calls fire before the handshake finishes).
    send(obj) {
      if (ws.readyState !== 1) return new Promise((r) => ws.once('open', () => r(ws.send(JSON.stringify(obj)))));
      ws.send(JSON.stringify(obj));
    },
  };
}

async function checkHealth() {
  const body = await new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
        let out = '';
        res.on('data', (d) => (out += d));
        res.on('end', () => resolve({ status: res.statusCode, body: out }));
      })
      .on('error', reject);
  });
  assert.equal(body.status, 200, '/health returns 200');
  assert.equal(body.body, 'ok');
}

// ---- the scenario -------------------------------------------------------------
await checkHealth();
assert.equal(newCode().length, 8, 'codes are 8 chars');

const a = client(); // host
// placementLimit: 1 — stalled HUMAN placement steps auto-play after 1s
// (bots never time out), so the opening phase drains without any client
// placement actions; normal turns have no limit (turn: 0 = off).
a.send({
  type: 'create',
  seed: 3,
  map: 'standard',
  host: { name: 'Host', color: '#e0392b' },
  bots: [{ name: 'Bee', personality: 'balanced', level: 'easy' }],
  placementLimit: 1,
});
const roomA = await a.next();
assert.equal(roomA.type, 'room', 'host gets {type:room}');
assert.equal(roomA.you, 'h1');
assert.equal(roomA.code.length, 8);
assert.equal(roomA.state.players.length, 2, 'h1 + one bot');

const b = client(); // friend
b.send({ type: 'join', code: roomA.code, name: 'Fred' });
const roomB = await b.next();
assert.equal(roomB.type, 'room', 'friend gets {type:room}');
assert.equal(roomB.you, 'h2', 'friend is the second human');
assert.equal(roomB.state.players.length, 3, 'the joiner appears in the state');

// Wait for a state broadcast matching a predicate (clients see a stream).
async function waitState(cl, pred, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const m = await cl.next(timeoutMs);
    if (pred(m)) return m;
    if (Date.now() > deadline) throw new Error('state predicate never matched');
  }
}

// The existing client also sees the join (full-state broadcast).
await waitState(a, (m) => m.type === 'state' && m.state.players.some((p) => p.id === 'h2'));

// Wait for ANY message matching a predicate (chat, error, ...).
async function waitMsg(cl, pred, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const m = await cl.next(timeoutMs);
    if (pred(m)) return m;
    if (Date.now() > deadline) throw new Error('message predicate never matched');
  }
}

// The opening placement phase drains on its own (placementLimit: 1 auto-plays
// each stalled human step after 1s; the bot takes its steps on its 1.2s
// cadence). Rolls only exist once `state.placement` is null.
const placed = await waitState(
  a,
  (m) => m.type === 'state' && m.state.placement === null,
  30000
);
const h1P = placed.state.players.find((p) => p.id === 'h1');
assert.equal(h1P.settlements.length, 2, 'h1 auto-placed two settlements');
assert.equal(h1P.roads.length, 2, 'h1 auto-placed two roads');

// Host's turn: roll + pass, then the bot b1 is driven (1.2s default delay),
// then it's h2's turn — the friend's action is applied by the server.
a.send({ type: 'action', action: { type: 'roll' } });
const sA = await waitState(a, (m) => m.type === 'state' && m.state.lastRoll);
assert.ok(Array.isArray(sA.state.lastRoll) && sA.state.lastRoll.length === 2, 'roll applied');
const sB = await waitState(b, (m) => m.type === 'state' && m.state.lastRoll);
assert.deepEqual(sB.state.lastRoll, sA.state.lastRoll, 'friend sees the same state broadcast');
// h1 passes; bot b1 (1.2s timer) takes its turn; then it's h2's turn.
// The bot may make several actions, so wait for the turn to actually land on
// h2 (index 2 in [h1, b1, h2]).
async function waitTurn(cl, turnIdx, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const m = await cl.next();
    if (m.type === 'state' && m.state.turn === turnIdx) return m;
    if (Date.now() > deadline) throw new Error('never reached turn ' + turnIdx);
  }
}
a.send({ type: 'action', action: { type: 'pass' } });
await a.next(); // the pass broadcast
const landed = await waitTurn(b, 2);
assert.ok(landed.state.rolled === false, 'a fresh turn for the friend');
b.send({ type: 'action', action: { type: 'roll' } });
// A {type:'timer'} broadcast (the turn-2 step's cleared countdown) can sit in
// the queue ahead of the roll state, so wait for the matching state.
const bRolled = await waitState(
  b,
  (m) => m.type === 'state' && m.state.turn === 2 && Array.isArray(m.state.lastRoll),
  15000
);
assert.equal(bRolled.state.turn, 2, 'friend is now the current turn');
assert.ok(Array.isArray(bRolled.state.lastRoll), 'the friend action was applied');

// Unknown code -> no-such-room.
const c = client();
c.send({ type: 'join', code: newCode(), name: 'Nobody' });
const noRoom = await c.next();
assert.equal(noRoom.type, 'error');
assert.equal(noRoom.error, 'no-such-room');

// ---- chat: two room clients see each other's messages --------------------------
// Both clients get the broadcast (sender included); it carries the sender's
// player name + an epoch-ms stamp.
a.send({ type: 'chat', text: 'hello fred' });
const chatToB = await waitMsg(b, (m) => m.type === 'chat');
assert.equal(chatToB.from, 'Host', 'from = the sender\'s player name');
assert.equal(chatToB.text, 'hello fred');
assert.ok(Number.isFinite(chatToB.ts), 'chat carries an epoch-ms timestamp');
const chatToA = await waitMsg(a, (m) => m.type === 'chat' && m.text === 'hello fred');
assert.equal(chatToA.from, 'Host', 'the sender receives the broadcast too');

// The friend replies — the host sees it.
b.send({ type: 'chat', text: 'hi host' });
const replyToA = await waitMsg(a, (m) => m.type === 'chat' && m.text === 'hi host');
assert.equal(replyToA.from, 'Fred', 'the friend\'s chat reaches the host');

// An oversized chat (>200 chars) is rejected: a bad-message error to the
// sender, and NO broadcast to the other client.
b.send({ type: 'chat', text: 'x'.repeat(201) });
const chatErr = await waitMsg(b, (m) => m.type === 'error');
assert.equal(chatErr.error, 'bad-message', 'oversized chat -> bad-message to the sender');
let sawOversized = false;
const drainStart = Date.now();
for (;;) {
  let m;
  try {
    m = await a.next(600);
  } catch {
    break; // queue drained — clean
  }
  if (m.type === 'chat' && m.text === 'x'.repeat(201)) sawOversized = true;
  if (Date.now() - drainStart > 1500) break;
}
assert.equal(sawOversized, false, 'the rejected oversized chat was not broadcast');

// A client with no seat (the failed join above) can't chat either.
c.send({ type: 'chat', text: 'ghost chat' });
const ghostErr = await waitMsg(c, (m) => m.type === 'error');
assert.equal(ghostErr.error, 'bad-message', 'an unseated client\'s chat -> bad-message');

// The always-on "peanuts" default room: the first joiner (any case of the
// fixed code) hosts a fresh standard game vs 3 bots and takes the host seat.
const e = client();
e.send({ type: 'join', code: 'peanuts', name: 'Sally' });
const roomE = await e.next();
assert.equal(roomE.type, 'room', 'peanuts first joiner gets {type:room}');
assert.equal(roomE.code, 'PEANUTS', 'the default room uses the fixed code');
assert.equal(roomE.you, 'h1', 'the first joiner is the host seat');
assert.equal(roomE.state.players.length, 4, 'host + three default bots');
// The host seat is now Sally's (the server renames h1 to the joiner).
assert.equal(roomE.state.players.find((p) => p.id === 'h1').name, 'Sally');

// Reconnect by name: a new socket with Fred's name re-attaches to h2.
const d = client();
d.send({ type: 'join', code: roomA.code, name: 'Fred' });
const rejoin = await d.next();
assert.equal(rejoin.type, 'room');
assert.equal(rejoin.you, 'h2', 'same-name join re-attaches the same seat');

for (const c2 of [a, b, c, d, e]) c2.ws.close();
server.close();
console.log('index.test.js: all green');
process.exit(0);
