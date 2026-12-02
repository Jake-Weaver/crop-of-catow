// Crop of Catow — share-code gate (stage 3).
//
// A lock screen that reads a code from `?c=<CODE>` (or prompts the player to
// paste one), stores it in sessionStorage, and only then reveals the game.
// Stage 3 accepts any code of 8+ chars as-is. Stage 4 swaps in a
// server-validated `validate(code)` (see below) — the rest of the gate is
// unchanged.
//
// Vanilla ESM, no build step.

const STORAGE_KEY = 'catow-code';

// Two ways to unlock without a host's share code:
//  - host mode: the client creates a fresh room and becomes its host. We
//    resolve with HOST_UNLOCK (never a real code) so ui.js maps it to a null
//    "create" code rather than a join.
//  - the always-on default room: the first person to open it hosts it; friends
//    find it by this fixed code.
export const HOST_UNLOCK = '__CATOW_HOST__';
export const DEFAULT_ROOM = 'PEANUTS';

// ---- validation hook --------------------------------------------------------
// Stage 4 drop-in: assign `window.CATOW_GATE = { validate: async (code) => ({ok, room?}) }`
// before the gate unlocks and the code is checked against the server (the room
// code the host's websocket room actually uses). Default: any 8+ char code.
export async function validate(code) {
  const custom = typeof window !== 'undefined' && window.CATOW_GATE && window.CATOW_GATE.validate;
  if (custom) {
    try {
      const res = await custom(String(code || ''));
      if (res && res.ok) return { ok: true, room: res.room || String(code) };
      return { ok: false, room: null };
    } catch (e) {
      return { ok: false, room: null };
    }
  }
  const c = String(code || '');
  return { ok: c.length >= 8, room: null };
}

// ---- storage ------------------------------------------------------------------
export function storedCode() {
  try {
    return sessionStorage.getItem(STORAGE_KEY) || null;
  } catch (e) {
    return null;
  }
}

export function storeCode(code) {
  try {
    sessionStorage.setItem(STORAGE_KEY, String(code));
  } catch (e) {
    /* private mode: gate still works for this page load */
  }
}

// Code in the URL, if any (`?c=ABC123`).
export function codeFromUrl() {
  try {
    return new URLSearchParams(location.search).get('c') || null;
  } catch (e) {
    return null;
  }
}

// ---- gate UI ------------------------------------------------------------------
// initGate(mount, opts) -> { promise, unlock(code) }
//   Shows the lock screen in `mount` (unless a code is already stored or in the
//   URL — then it validates and unlocks immediately). `promise` resolves with
//   the code once unlocked; `unlock(code)` is called by the paste form.
//
//   opts (stage 4, online mode):
//     forceLock: true  — never auto-unlock from stored/URL code. Used after a
//                        server join error (room gone / full / over): a stale
//                        stored code or the URL's own ?c= must not re-open a
//                        room the server just said no to.
//     reason: string   — shown in the error line under the paste form instead
//                        of the default hint.
export function initGate(mount, opts = {}) {
  let resolveFn = null;
  const promise = new Promise((res) => (resolveFn = res));

  let unlocked = false;
  const finish = (code, valid) => {
    if (unlocked) return;
    if (valid && code) {
      unlocked = true;
      storeCode(code);
      mount.hidden = true;
      resolveFn(code);
    }
  };
  // Host mode: no share code to store — the client creates a fresh room and
  // becomes its host (resolves with the sentinel so ui.js makes a null/create
  // code). The default room just unlocks with its fixed code.
  const host = () => {
    if (unlocked) return;
    unlocked = true;
    mount.hidden = true;
    resolveFn(HOST_UNLOCK);
  };
  const playDefault = () => finish(DEFAULT_ROOM, true);

  renderLock(mount, opts.reason || null, { onHost: host, onDefault: playDefault, finish });

  // A forced lock (re-lock after a server join error) skips the auto-unlock:
  // the stored code and the URL's ?c= are exactly what the server just
  // rejected, so only an explicit unlock() may pass.
  if (opts.forceLock) {
    return { promise, unlock: (code) => finish(code, true), host, playDefault };
  }

  const urlCode = codeFromUrl();
  const stored = storedCode();
  if (stored) finish(stored, true); // trusted for this browser session
  else if (urlCode) {
    validate(urlCode).then((r) => finish(r.ok ? urlCode : null, r.ok));
  }
  return { promise, unlock: (code) => finish(code, true), host, playDefault };
}

// reason: an optional pre-shown error line (a join was attempted and the
// server refused it — "That room is over.", "That room is full.", etc.).
// actions: { onHost, onDefault, finish } — the unlock callbacks, closed over in
// initGate (renderLock has no other reach into them).
function renderLock(mount, reason, actions = {}) {
  const { onHost, onDefault, finish } = actions;
  mount.hidden = false;
  mount.innerHTML = `
    <div class="gate-card">
      <div class="gate-lock" aria-hidden="true">🥜🔒</div>
      <h1>Crop of <b>Catow</b></h1>
      <p class="gate-sub">
        This link is <strong>private</strong>.<br>Paste your share code to play.
      </p>
      <label class="sr-only" for="gate-code">Share code</label>
      <input id="gate-code" class="gate-input" type="text" autocomplete="off"
             spellcheck="false" placeholder="e.g. ABC12345" />
      <button id="gate-unlock" class="btn btn-primary gate-btn">Unlock</button>
      <div class="gate-div"><span>or</span></div>
      <button id="gate-host" class="btn gate-btn" type="button">🥜 Host a new game</button>
      <button id="gate-peanuts" class="btn gate-btn" type="button">
        🥜 Play the default room (peanuts)
      </button>
      <p class="gate-hint">
        Codes are 8+ characters. Or host your own game — no code needed.
      </p>
      <button id="gate-rules" class="gate-rules" type="button">How to play?</button>
      <p class="gate-error" hidden>That code didn't work — check with your host.</p>
    </div>`;

  const input = mount.querySelector('#gate-code');
  const btn = mount.querySelector('#gate-unlock');
  const hostBtn = mount.querySelector('#gate-host');
  const peanutsBtn = mount.querySelector('#gate-peanuts');
  const err = mount.querySelector('.gate-error');
  const rulesBtn = mount.querySelector('#gate-rules');
  rulesBtn.addEventListener('click', () => {
    // ui.js exposes the rules overlay (also reachable from the top bar).
    if (window.CATOW_RULES && window.CATOW_RULES.open) window.CATOW_RULES.open();
  });

  if (reason) {
    err.hidden = false;
    err.textContent = reason;
  }

  const tryCode = async () => {
    const code = input.value.trim();
    const r = await validate(code);
    if (r.ok && finish) {
      err.hidden = true;
      finish(code, true);
    } else {
      err.hidden = false;
    }
  };
  btn.addEventListener('click', tryCode);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') tryCode();
  });
  if (onHost) hostBtn.addEventListener('click', () => { err.hidden = true; onHost(); });
  if (onDefault) peanutsBtn.addEventListener('click', () => { err.hidden = true; onDefault(); });
  input.focus();
}
