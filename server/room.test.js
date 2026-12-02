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
      // Human acts: prefer building (speeds the game up), else the first legal.
      const acts = room.game.legalActions('h1');
      assert.ok(acts.length > 0, 'h1 must always have a legal action on its turn');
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
  // h1's turn: roll is legal, rolling again is not.
  assert.equal(room.handleAction('h1', { type: 'roll' }), true, 'first roll applies');
  assert.equal(room.handleAction('h1', { type: 'roll' }), false, 'second roll is rejected');
  const errs = host.log.filter((m) => m.type === 'error');
  assert.ok(errs.length >= 1, 'the rejecting socket gets {type:error}');
  assert.match(errs[errs.length - 1].error, /already rolled/i);
  room.destroy();
}

console.log('room.test.js: all green');
process.exit(0);
