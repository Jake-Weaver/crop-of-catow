// Crop of Catow — headless Room tests (no sockets, no network).
//
// Runs: `node room.test.js` (or `npm test` in server/)
//
//   1. a 1-human + 2-bot room driven to completion:
//        - full-state broadcasts after every action
//        - bot turns advance the turn
//        - winner fires {type:'end'} and stops the loop
//   2. seat cap: addHuman returns h2, then null (room full)
//   3. illegal / out-of-turn actions are rejected and send {type:'error'}
//   4. turn/placement timers: a stalled human step auto-plays on expiry
//   5. pause()/resume() freeze the clocks + bots, re-arm on resume
//   6. abandon(): host-only end-everyone, {type:'abandon'} broadcast

import assert from 'node:assert';

class FakeSocket {
  constructor() {
    this.log = [];
    this.readyState = 1; // OPEN
  }
  send(data) {
    this.log.push(JSON.parse(data));
  }
}

const { Room, MAX_PLAYERS } = await import('./room.js');

function makeRoom() {
  const room = new Room({
    code: 'TEST1234',
    seed: 7,
    map: 'standard',
    hostName: 'Host',
    hostColor: '#e0392b',
    bots: [
      { name: 'Bee', personality: 'balanced', level: 'easy' },
      { name: 'Pip', personality: 'aggressive', level: 'hard' },
    ],
    botDelayMs: 1, // tests don't want to wait 1.2s per bot action
  });
  const host = new FakeSocket();
  const id = room.attach(host, 'Host');
  assert.equal(id, 'h1');
  return { room, host };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function driveToCompletion(room, host) {
  const deadline = Date.now() + 20000;
  while (!room.game.state.winner) {
    if (Date.now() > deadline) throw new Error('drive timed out (no winner in 20s)');
    const s = room.game.state;
    const cur = s.players[s.turn];
    if (cur.id === 'h1') {
      // Human acts: during the opening placement phase only place* actions
      // are offered (with `ok` flags); afterwards prefer building.
      const acts = room.game.legalActions('h1').filter((a) => a.ok !== false);
      assert.ok(acts.length > 0, 'h1 must always have a legal action on its step');
      const act =
        acts.find((a) => a.type === 'build' && a.kind === 'settlement') ||
        acts.find((a) => a.type === 'build') ||
        acts[0];
      const ok = room.handleAction('h1', act);
      assert.ok(ok, 'h1 action should apply: ' + JSON.stringify(act));
    } else {
      await sleep(5); // let the (1ms) bot timers fire
    }
  }
}

// Finish the opening placement phase: h1 acts on its own steps, the (1ms)
// bot timers take care of the bot steps. Resolves once `state.placement` is
// null (normal turns have begun with h1's turn first).
async function drivePlacement(room) {
  let guard = 0;
  while (room.game.state.placement && guard++ < 200) {
    const s = room.game.state;
    if (s.players[s.turn].id === 'h1') {
      const act = room.game.legalActions('h1').filter((a) => a.ok)[0];
      assert.ok(act, 'h1 has a legal placement action');
      assert.ok(room.handleAction('h1', act), 'h1 placement applies: ' + JSON.stringify(act));
    } else {
      await sleep(10); // let the (1ms) bot timers take their step
    }
  }
  assert.ok(!room.game.state.placement, 'opening placement finished');
}

// ---- 1. drive a 1-human + 2-bot room to completion ---------------------------
{
  const { room, host } = makeRoom();
  assert.equal(room.game.state.players.length, 3, 'h1 + 2 bots');
  assert.deepEqual(
    room.game.state.players.map((p) => p.id),
    ['h1', 'b1', 'b2'],
    'seat order: host first, then bots'
  );

  // Out-of-turn action is rejected before anything is applied.
  assert.equal(room.handleAction('b1', { type: 'roll' }), false, 'not b1 turn yet');

  await driveToCompletion(room, host);

  const states = host.log.filter((m) => m.type === 'state');
  const ends = host.log.filter((m) => m.type === 'end');
  assert.ok(states.length >= 10, 'full-state broadcasts on every action (got ' + states.length + ')');
  assert.ok(
    states.some((m) => m.state.players[m.state.turn].id.startsWith('b')),
    'a bot turn advanced during the game'
  );
  assert.equal(ends.length, 1, 'exactly one {type:end} when the winner is set');
  assert.ok(room.game.state.winner, 'state has a winner');
  assert.ok(
    states[states.length - 1].state.winner === room.game.state.winner,
    'last broadcast carries the winner'
  );
  assert.ok(room.over, 'room stops driving after the end');

  // A bot turn: actions sent by the human are refused (it's a bot's turn).
  // (The game is over here — assert rejection is a no-op instead.)
  assert.equal(room.handleAction('h1', { type: 'roll' }), false, 'no actions after a winner');
}

// ---- 2. seat cap + late joiner gets an opening --------------------------------
{
  const { room } = makeRoom();
  assert.equal(room.addHuman('Fred'), 'h2', 'second human takes the free seat');
  assert.ok(room.game.state.players.length === MAX_PLAYERS, 'room now has 4 players');
  assert.equal(room.addHuman('Gina'), null, 'room is full — no fifth seat');
  const h2 = room.game.state.players.find((p) => p.id === 'h2');
  assert.equal(h2.settlements.length, 1, 'late joiner gets a free opening settlement');
  assert.ok(h2.roads.length >= 1, 'late joiner gets a free opening road');
  assert.ok(h2.resources && typeof h2.resources === 'object', 'late joiner gets a starting hand');

  // Attach/detach by name (the reconnect path).
  const sock = new FakeSocket();
  assert.equal(room.attach(sock, 'Fred'), 'h2');
  assert.ok(room.hasAttachedSockets('h2'));
  room.detach(sock, 'h2');
  assert.ok(!room.hasAttachedSockets('h2'));
}

// ---- 3. illegal action on your own turn -> {type:'error'} to the socket -------
{
  const { room, host } = makeRoom();
  await drivePlacement(room); // rolls only exist once normal turns begin
  // h1's turn: roll is legal, rolling again is not.
  assert.equal(room.handleAction('h1', { type: 'roll' }), true, 'first roll applies');
  assert.equal(room.handleAction('h1', { type: 'roll' }), false, 'second roll is rejected');
  const errs = host.log.filter((m) => m.type === 'error');
  assert.ok(errs.length >= 1, 'the rejecting socket gets {type:error}');
  assert.match(errs[errs.length - 1].error, /already rolled/i);
  room.destroy();
}

// ---- 4. a stalled human step auto-plays when the configured limit expires ------
{
  const room = new Room({
    code: 'TIME1234',
    seed: 11,
    map: 'standard',
    hostName: 'Host',
    bots: [{ name: 'Bee', personality: 'balanced', level: 'easy' }],
    botDelayMs: 1,
    placementLimit: 1,
    turnLimit: 1,
  });
  const host = new FakeSocket();
  room.attach(host, 'Host');

  // h1 never acts: every h1 placement step expires after 1s and auto-plays
  // (bots take theirs in ~1ms), so the phase drains on its own.
  const deadline = Date.now() + 15000;
  while (room.game.state.placement && Date.now() < deadline) await sleep(50);
  assert.equal(room.game.state.placement, null, 'placement phase auto-finished');
  const h1 = room.game.state.players[0];
  assert.equal(h1.settlements.length, 2, 'h1 got two auto-placed settlements');
  assert.equal(h1.roads.length, 2, 'h1 got two auto-placed roads');
  assert.ok(
    host.log.some((m) => m.type === 'timer' && m.kind === 'placement' && Number.isFinite(m.until)),
    'a placement countdown was broadcast with an until'
  );

  // Normal turns: h1's turn times out into the minimal safe auto-turn
  // (roll + pass), the bot's 1ms turn follows, and the cycle comes back.
  assert.equal(room.game.state.players[room.game.state.turn].id, 'h1', 'normal turns start on h1');
  const before = room.game.state.turnCount;
  await sleep(1300);
  assert.ok(
    room.game.state.turnCount > before,
    "h1's timed-out turn was auto-played (turnCount advanced)"
  );
  assert.ok(
    host.log.some((m) => m.type === 'timer' && m.kind === 'turn' && Number.isFinite(m.until)),
    'a turn countdown was broadcast with an until'
  );
  // Bot steps are never timed: their steps broadcast a cleared timer.
  assert.ok(
    host.log.some((m) => m.type === 'timer' && m.until === null),
    'a non-human step clears the visible countdown (until: null)'
  );
  room.destroy();
}

// ---- 5. pause() / resume() freeze the clocks + bots, re-arm on resume ---------
{
  const { room, host } = makeRoom();
  room.pause();
  assert.ok(room.paused && room.game.state.paused, 'flag set on the room AND the state');
  assert.ok(host.log.some((m) => m.type === 'pause'), '{type:pause} broadcast');

  // h1's own step still applies (pause freezes clocks + bots, not a human's
  // move) — and the bot step it hands off to stays suspended.
  const s = room.game.state;
  const act = room.game.legalActions('h1').filter((a) => a.ok)[0];
  assert.ok(room.handleAction('h1', act), 'h1 placement applies while paused');
  assert.equal(s.players[s.turn].id, 'b1', 'step handed to the bot');
  await sleep(50); // a 1ms bot timer would have fired long ago — it must not
  assert.equal(s.players[s.turn].id, 'b1', 'the bot turn stayed suspended');

  room.resume();
  assert.ok(!room.paused && !s.paused, 'flags cleared');
  assert.ok(host.log.some((m) => m.type === 'resume'), '{type:resume} broadcast');
  const deadline = Date.now() + 5000;
  while (s.players[s.turn].id === 'b1' && Date.now() < deadline) await sleep(5);
  assert.notEqual(s.players[s.turn].id, 'b1', 'the suspended bot step resumed');
  room.destroy();
}

// ---- 6. abandon(): host-only, ends the room for everyone -----------------------
{
  const { room, host } = makeRoom();
  assert.equal(room.abandon('b1'), false, 'a non-host abandon is refused');
  assert.ok(!room.over, 'the room keeps running');
  assert.equal(room.abandon('h1'), true, 'the host can abandon');
  assert.ok(room.over, 'the room stopped');
  assert.ok(host.log.some((m) => m.type === 'abandon'), '{type:abandon} broadcast');
  assert.equal(room.abandon('h1'), false, 'abandon is a no-op once over');
  room.destroy();
}

// ---- 7. chat: ephemeral broadcast, 200-char cap, seated-in-live-room only -----
{
  const { room, host } = makeRoom();
  room.addHuman('Fred');
  const fred = new FakeSocket();
  room.attach(fred, 'Fred');

  const ts0 = Date.now();
  assert.equal(room.handleChat('h1', 'hello room', host), true, 'a seated player can chat');
  const chatHost = host.log.find((m) => m.type === 'chat');
  assert.equal(chatHost.from, 'Host', 'from = the sender\'s player name');
  assert.equal(chatHost.text, 'hello room');
  assert.ok(chatHost.ts >= ts0 && chatHost.ts <= Date.now(), 'ts is an epoch-ms stamp');
  const chatFred = fred.log.find((m) => m.type === 'chat');
  assert.deepEqual(
    { from: chatFred.from, text: chatFred.text },
    { from: 'Host', text: 'hello room' },
    'the second socket sees the same chat (sender included)'
  );

  // Fred replies — the host socket sees it too (symmetric broadcast).
  assert.equal(room.handleChat('h2', 'hi host', fred), true);
  const hostChats = host.log.filter((m) => m.type === 'chat');
  assert.equal(hostChats[hostChats.length - 1].text, 'hi host');
  assert.equal(hostChats[hostChats.length - 1].from, 'Fred');

  // Ephemeral: chat is NOT stored on the state (a re-joiner gets no history).
  assert.equal(room.game.state.chat, undefined);
  assert.ok(!JSON.stringify(room.game.state).includes('hello room'), 'chat text never lands in state');

  // Over 200 chars -> rejected: bad-message to the sender, NOT broadcast.
  const chatCountBefore = host.log.filter((m) => m.type === 'chat').length;
  assert.equal(room.handleChat('h1', 'x'.repeat(201), host), false, 'a 201-char chat is refused');
  assert.ok(
    host.log.some((m) => m.type === 'error' && m.error === 'bad-message'),
    'the oversized sender gets {type:error, bad-message}'
  );
  assert.equal(
    host.log.filter((m) => m.type === 'chat').length,
    chatCountBefore,
    'the oversized chat was not broadcast'
  );
  // Exactly 200 chars is fine; whitespace-only / non-string text is ignored.
  assert.equal(room.handleChat('h1', 'y'.repeat(200), host), true, 'a 200-char chat passes');
  assert.equal(room.handleChat('h1', '   ', host), false, 'whitespace-only is ignored');
  assert.equal(room.handleChat('h1', null, host), false, 'null text is ignored');
  // A non-seated player id is refused.
  assert.equal(room.handleChat('h9', 'ghost', host), false, 'a non-seated id is refused');

  // Once the room is over (abandoned), chat is ignored.
  room.abandon('h1');
  assert.equal(room.handleChat('h1', 'too late', host), false, 'no chat in a finished room');
  room.destroy();
}

// ---- 8. state.log cap: trimmed to 100 before every state broadcast -------------
{
  const { room, host } = makeRoom();
  const fakeLog = Array.from({ length: 150 }, (_, i) => ({
    n: i,
    roll: [3, 4],
    gain: {},
    robber: null,
    events: [],
  }));
  room.game.state.log = fakeLog;
  const snap = room.stateSnapshot();
  assert.equal(snap.log.length, 100, 'stateSnapshot trims state.log to 100');
  assert.equal(snap.log[0].n, 0, 'the cap keeps the OLDEST 100 entries');

  // A full-state broadcast carries the trimmed log (not the 150-entry one).
  const act = room.game.legalActions('h1').filter((a) => a.ok)[0];
  assert.ok(room.handleAction('h1', act), 'an action still applies');
  const lastState = host.log.filter((m) => m.type === 'state').at(-1);
  assert.ok(Array.isArray(lastState.state.log), 'the broadcast state carries state.log');
  assert.equal(lastState.state.log.length, 100, 'the broadcast state.log is capped at 100');

  // A short log passes through untouched.
  room.game.state.log = fakeLog.slice(0, 5);
  assert.equal(room.stateSnapshot().log.length, 5, 'a sub-cap log is left alone');
  room.destroy();
}

console.log('room.test.js: all green');
process.exit(0);
