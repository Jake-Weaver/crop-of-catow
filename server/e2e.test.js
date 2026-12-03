// Crop of Catow — end-to-end integration test (real server + real `ws` clients).
//
// Runs: `node e2e.test.js` (or `npm run test:e2e` / `npm test` in server/)
//
// Boots `startServer()` on an ephemeral port (loopback, like production) and
// plays the whole lifecycle with two real WebSocket clients:
//
//   1. host creates a 2-bot room      -> {type:'room', you:'h1'}
//   2. friend joins with code+name    -> {type:'room', you:'h2'}; the host
//      receives a {type:'state'} broadcast with the new seat visible
//   3. a FULL game is driven to a winner: the humans alternate real actions
//      (roll / moveRobber / pass) while bot turns auto-advance on the
//      server's timers; every client receives the full {type:'state'} stream
//      and the winner triggers exactly one {type:'end'} to all
//   4. edge cases: a 4-player-full room rejects a third client
//      (room-full), a finished non-full room rejects joins (room-over),
//      a bad code (no-such-room)
//   5. mid-game reconnect: the friend's socket drops; re-joining with the
//      same code+name re-attaches the SAME seat (you stays 'h2') + the
//      current state, and the re-attached socket keeps receiving the stream
//   6. hardening: malformed JSON / unknown type / malformed payloads get
//      {type:'error'} (never a crash); an unknown map/mods create is
//      clamped via mergeMods/defaults; the engine's "move the robber
//      before building" error surfaces as {type:'error'} on a 7
//   7. GET /health -> 200 (before and after all of the above)
//
// Test-only seam: the main room's bot delay is shortened to 5 ms via the
// `rooms` map that `startServer()` returns — the server still drives bot
// turns on its own timers, a full game just doesn't take 1.2 s per bot
// action.

import assert from 'node:assert';
import http from 'node:http';
import WebSocket from 'ws';
import { startServer, newCode } from './index.js';
import { DEFAULT_MODS } from '../web/game/mods.js';

// Fail fast if the suite wedges (a stuck turn).
const kill = setTimeout(() => {
  console.error('e2e.test.js: timed out (90s)');
  process.exit(1);
}, 90000);
kill.unref();

const { server, rooms } = startServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

async function checkHealth() {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
        let out = '';
        res.on('data', (d) => (out += d));
        res.on('end', () => resolve({ status: res.statusCode, body: out }));
      })
      .on('error', reject);
  });
}

const health0 = await checkHealth();
assert.equal(health0.status, 200, 'GET /health -> 200 before the traffic');
assert.equal(health0.body, 'ok');

// ---- ws client helper ---------------------------------------------------------
const openClients = [];
function open() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/catow/ws`);
  const queue = [];
  const waiters = [];
  const stats = { state: 0, end: 0, error: 0 };
  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (m && m.type === 'state') stats.state++;
    else if (m && m.type === 'end') stats.end++;
    else if (m && m.type === 'error') stats.error++;
    const w = waiters.shift();
    if (w) w(m);
    else queue.push(m);
  });
  const cl = {
    ws,
    stats,
    next(timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        if (queue.length) return resolve(queue.shift());
        const t = setTimeout(() => reject(new Error('timed out waiting for a message')), timeoutMs);
        waiters.push((m) => {
          clearTimeout(t);
          resolve(m);
        });
      });
    },
    send(obj) {
      if (ws.readyState !== 1)
        return new Promise((r) => ws.once('open', () => r(ws.send(JSON.stringify(obj)))));
      ws.send(JSON.stringify(obj));
    },
    sendRaw(str) {
      // Like send() but for raw (possibly malformed) payloads: wait for open.
      if (ws.readyState !== 1)
        return new Promise((r) => ws.once('open', () => r(ws.send(str))));
      return ws.send(str);
    },
  };
  openClients.push(cl);
  return cl;
}

// Await the next message matching `pred`, tracking a winner seen on any
// {type:'state'} (so the drive loop can stop cleanly when the game ends).
const ctx = { winner: null, sawRobberBuildError: false };
class Stop extends Error {} // "the game ended while I was waiting"
async function awaitMsg(cl, pred, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const m = await cl.next(Math.max(500, deadline - Date.now()));
    if (m.type === 'state' && m.state.winner) ctx.winner = m.state.winner;
    if (pred(m)) return m;
    if (ctx.winner) throw new Stop();
    if (Date.now() > deadline) throw new Error('message predicate never matched');
  }
}

// ---- 1. host creates a 2-bot room ----------------------------------------------
const a = open(); // host
// placementLimit: 1 — stalled HUMAN placement steps auto-play after 1s, so
// the opening phase drains without client placement actions; normal turns
// are untimed (turn: 0 = off) and are driven by real client actions.
a.send({
  type: 'create',
  seed: 11,
  map: 'standard',
  mods: { targetScore: 6, robberLuck: 1 }, // quick game; every turn moves the robber
  host: { name: 'Host', color: '#e0392b' },
  bots: [
    { name: 'Bee', personality: 'balanced', level: 'easy' },
    { name: 'Pip', personality: 'aggressive', level: 'hard' },
  ],
  placementLimit: 1,
});
const roomA = await a.next();
assert.equal(roomA.type, 'room', 'host gets {type:room}');
assert.equal(roomA.you, 'h1', 'host is h1');
assert.equal(roomA.code.length, 8, 'server-issued 8-char code');
assert.deepEqual(
  roomA.state.players.map((p) => p.id),
  ['h1', 'b1', 'b2'],
  'seat order: host first, then bots'
);
assert.equal(roomA.state.mods.targetScore, 6, 'mods ride into the state');

// Test-only seam: keep the server's bot timers, at 5 ms instead of 1.2 s.
const mainRoom = rooms.get(roomA.code);
assert.ok(mainRoom, 'startServer() exposes the rooms map');
mainRoom.botDelayMs = 5;

// ---- 2. friend joins by code + name --------------------------------------------
const b = open(); // friend
b.send({ type: 'join', code: roomA.code, name: 'Fred' });
const roomB = await b.next();
assert.equal(roomB.type, 'room', 'friend gets {type:room}');
assert.equal(roomB.you, 'h2', 'friend is the second human');
assert.deepEqual(
  roomB.state.players.map((p) => p.id),
  ['h1', 'b1', 'b2', 'h2'],
  'the joiner is appended to the seat order'
);

// The host's next {type:'state'} broadcast carries the new seat.
const joinState = await awaitMsg(
  a,
  (m) => m.type === 'state' && m.state.players.some((p) => p.id === 'h2')
);
assert.equal(joinState.state.turn, 0, 'the game is waiting on the host\'s fresh turn');

// ---- 3. drive a FULL game to a winner ------------------------------------------
// One full human turn: roll, (build-attempt + moveRobber on a 7), pass.
// `fresh` = the state message confirming it is our turn (the previous
// player's pass broadcast, or the join broadcast for the host's first turn).
async function humanTurn(cl, idx, fresh) {
  // `!m.state.placement` skips stale placement-era states still queued from
  // before the phase drained: during placement `state.turn` is the placement
  // STEP index, so a queued placement state can masquerade as "our turn".
  const st =
    fresh ||
    (await awaitMsg(
      cl,
      (m) =>
        m.type === 'state' &&
        !m.state.placement &&
        m.state.turn === idx &&
        !m.state.rolled &&
        !m.state.winner
    ));
  assert.equal(st.state.turn, idx, 'it is our turn');
  cl.send({ type: 'action', action: { type: 'roll' } });
  let s = await awaitMsg(
    cl,
    (m) =>
      m.type === 'state' && !m.state.placement && m.state.turn === idx && m.state.rolled && !m.state.winner
  );
  assert.ok(Array.isArray(s.state.lastRoll), 'the roll was applied');
  if (s.state.robberPending) {
    if (!ctx.sawRobberBuildError) {
      // On a 7 (or robberLuck) the engine enforces: move the robber before
      // building. Try building first — the server must surface the engine
      // error, not crash or apply anything.
      cl.send({ type: 'action', action: { type: 'build', kind: 'settlement', cell: 0 } });
      const err = await awaitMsg(cl, (m) => m.type === 'error');
      assert.match(
        String(err.error),
        /move the robber/i,
        'the engine\'s robber-first rule surfaces as {type:error}'
      );
      ctx.sawRobberBuildError = true;
    }
    cl.send({ type: 'action', action: { type: 'moveRobber', hex: s.state.robberHex } });
    s = await awaitMsg(
      cl,
      (m) =>
        m.type === 'state' &&
        !m.state.placement &&
        m.state.turn === idx &&
        m.state.rolled &&
        !m.state.robberPending &&
        !m.state.winner
    );
  }
  cl.send({ type: 'action', action: { type: 'pass' } });
  // The turn advanced (this state also carries a winner if this pass won).
  return awaitMsg(cl, (m) => m.type === 'state' && !m.state.placement && !m.state.rolled);
}

// The opening placement phase drains on its own (placementLimit: 1 auto-plays
// each stalled human step after 1s; the bots take theirs on the 5ms cadence).
// Rolls only exist once `state.placement` is null.
let firstHostTurn;
{
  let placed;
  for (;;) {
    placed = await a.next(30000);
    if (placed.type === 'end') throw new Error('the game ended before placement finished');
    if (placed.type === 'state' && placed.state.placement === null) break;
  }
  firstHostTurn = placed;
  assert.equal(
    placed.state.players.find((p) => p.id === 'h1').settlements.length,
    2,
    'h1 auto-placed two settlements'
  );
}

let friend = b;
let reconnected = false;
while (!ctx.winner) {
  try {
    await humanTurn(a, 0, firstHostTurn);
    firstHostTurn = null; // only the first turn gets the pre-captured state
  } catch (e) {
    if (e instanceof Stop) break;
    throw e;
  }
  if (ctx.winner) break;

  try {
    await humanTurn(friend, 3);
  } catch (e) {
    if (e instanceof Stop) break;
    throw e;
  }
  if (ctx.winner) break;

  // ---- 5. mid-game reconnect (once) -------------------------------------------
  // The friend's socket drops; re-joining with the same code + name
  // re-attaches the SAME seat, with the current state on the reply.
  if (!reconnected) {
    reconnected = true;
    friend.ws.close();
    friend = open();
    friend.send({ type: 'join', code: roomA.code, name: 'Fred' });
    const rejoin = await friend.next();
    assert.equal(rejoin.type, 'room', 're-join answers {type:room}');
    assert.equal(rejoin.you, 'h2', 're-join by name keeps the SAME seat');
    assert.equal(rejoin.state.players.length, 4, 'full state on the reply');
    assert.ok(!rejoin.state.winner, 'rejoined mid-game (no winner yet)');
    assert.ok(rejoin.state.turnCount > 0, 'the reply carries the current, in-progress state');
  }
}

assert.ok(ctx.winner, 'a full game produced a winner');
assert.equal(mainRoom.game.state.winner, ctx.winner, 'the server\'s authoritative state agrees');
assert.ok(ctx.sawRobberBuildError, 'a robber turn happened and the build-first error surfaced');

// Every client got the full-state stream and exactly one {type:'end'}.
assert.ok(a.stats.state >= 10, 'host received full-state broadcasts (' + a.stats.state + ')');
assert.ok(b.stats.state >= 1, 'the friend (before the drop) received full-state broadcasts');
assert.ok(friend.stats.state >= 1, 'the re-attached friend socket keeps the full-state stream');
assert.equal(a.stats.end, 1, 'host got exactly one {type:end}');
assert.equal(friend.stats.end, 1, 're-attached friend got exactly one {type:end}');
assert.ok(b.stats.end <= 1, 'the dropped friend never saw more than one {type:end}');

// ---- 4. edge cases ---------------------------------------------------------------
// A 4-player-full room rejects a third client.
const e1 = open();
e1.send({ type: 'join', code: roomA.code, name: 'Gina' });
const fullMsg = await e1.next();
assert.equal(fullMsg.type, 'error');
assert.equal(fullMsg.error, 'room-full', 'a full room refuses a join');

// A finished (but not full) room refuses joins with room-over.
const e2 = open();
e2.send({
  type: 'create',
  seed: 4,
  map: 'standard',
  mods: { targetScore: 1 }, // the opening settlement is already 1 point
  host: { name: 'Dana' },
  bots: [{ name: 'Q' }],
});
const roomC = await e2.next();
assert.equal(roomC.type, 'room');
assert.equal(roomC.state.winner, null, 'no winner before the first action');
// targetScore 1: the opening settlement is already worth 1 point, so the
// host's FIRST placement step wins the game (rolls don't even start).
// The first legal settlement cell is board-dependent — take it from the
// room's own game (test-only access to the authoritative state).
const quickGame = rooms.get(roomC.code).game;
const firstSettle = quickGame.legalActions('h1').filter((a) => a.ok)[0];
assert.ok(firstSettle, 'a legal opening settlement exists');
e2.send({ type: 'action', action: firstSettle });
// A plain loop here (not the Stop-based awaitMsg helper, which is only for
// the section-3 drive loop where the main game's ctx.winner aborts waits).
let endMsg;
do {
  endMsg = await e2.next();
} while (endMsg.type !== 'end');
assert.ok(
  rooms.get(roomC.code).game.state.winner,
  'the quick room ended on the opening settlement'
);
const e2b = open();
e2b.send({ type: 'join', code: roomC.code, name: 'Late' });
const overMsg = await e2b.next();
assert.equal(overMsg.type, 'error');
assert.equal(overMsg.error, 'room-over', 'a finished room refuses a join');

// A bad code.
const e3 = open();
e3.send({ type: 'join', code: newCode(), name: 'Ghost' });
const badCode = await e3.next();
assert.equal(badCode.type, 'error');
assert.equal(badCode.error, 'no-such-room', 'unknown code is rejected');

// ---- 6. hardening: malformed input never crashes ----------------------------------
const h = open();
await h.sendRaw('this is not json');
let bad = await h.next();
assert.equal(bad.type, 'error');
assert.equal(bad.error, 'bad-message', 'malformed JSON -> bad-message');

await h.sendRaw('42'); // valid JSON, not an object
assert.equal((await h.next()).error, 'bad-message', 'a non-object message -> bad-message');

h.send({ type: 'frobnicate' });
assert.equal((await h.next()).error, 'unknown-message', 'unknown type -> unknown-message');

h.send({ type: 'action' }); // no payload
assert.equal((await h.next()).error, 'bad-message', 'action without a payload -> bad-message');
h.send({ type: 'action', action: 'roll' }); // non-object payload
assert.equal((await h.next()).error, 'bad-message', 'non-object action -> bad-message');
h.send({ type: 'action', action: [1, 2] }); // array payload
assert.equal((await h.next()).error, 'bad-message', 'array action -> bad-message');

// An unknown map/mods create is clamped (mergeMods + map fallback), not a throw:
h.send({
  type: 'create',
  seed: 'garbage',
  map: 'warp-core', // unknown archetype -> standard board
  mods: { tradeRatio: 'banana', targetScore: -5, robberLuck: 9, startResources: null },
  host: { name: 'Clampy', color: 7 },
  bots: [{ name: 'C1', personality: 'nope', level: 'ultra' }, null, 'junk'],
  placementLimit: 1, // a VALID field rides through the clamped create
});
const roomD = await h.next();
assert.equal(roomD.type, 'room', 'a malformed create is clamped, never a crash');
assert.equal(roomD.you, 'h1');
assert.equal(roomD.state.hexes.length, 19, 'the unknown archetype still gets a standard board');
assert.equal(roomD.state.mods.tradeRatio, DEFAULT_MODS.tradeRatio, 'garbage tradeRatio -> default');
assert.equal(roomD.state.mods.targetScore, DEFAULT_MODS.targetScore, 'garbage targetScore -> default');
assert.equal(roomD.state.mods.robberLuck, 1, 'robberLuck clamped into [0,1]');
assert.deepEqual(
  roomD.state.mods.startResources,
  DEFAULT_MODS.startResources,
  'null startResources -> the default 7-card hand'
);
assert.equal(roomD.state.players.length, 2, 'only the valid bot spec survives (null/junk dropped)');
assert.deepEqual(
  roomD.state.timers,
  { turn: 0, placement: 1 },
  'the valid placementLimit rides into the state (turn defaults off)'
);

// Let the opening placement drain (host steps auto-play after 1s with
// placementLimit: 1; the bot's step is sped up so the section stays quick),
// then an unknown action type reaches the engine.
const roomD2 = rooms.get(roomD.code);
roomD2.botDelayMs = 5;
{
  let placed;
  for (;;) {
    placed = await h.next(30000);
    if (placed.type === 'end') throw new Error('room D ended before placement finished');
    if (placed.type === 'state' && placed.state.placement === null) break;
  }
}

// The engine's error for an unknown action surfaces as {type:'error'}, and
// the room stays alive afterwards. ({type:'timer'} broadcasts can interleave
// with the {type:'error'}/{type:'state'} replies, so wait for the type.)
async function hNext(pred) {
  for (;;) {
    const m = await h.next();
    if (pred(m)) return m;
  }
}
h.send({ type: 'action', action: { type: 'nope' } });
const engErr = await hNext((m) => m.type === 'error');
assert.match(String(engErr.error), /unknown action type/, 'the engine\'s error surfaces verbatim');
h.send({ type: 'action', action: { type: 'roll' } });
assert.equal((await hNext((m) => m.type === 'state')).type, 'state', 'a legal action still applies after errors');

// ---- 7. /health after all of the above -------------------------------------------
const health1 = await checkHealth();
assert.equal(health1.status, 200, 'GET /health -> 200 after all the traffic');

for (const c of openClients) c.ws.close();
server.close();
console.log('e2e.test.js: all green');
process.exit(0);
