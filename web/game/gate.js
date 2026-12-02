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

  renderLock(mount, opts.reason || null);

  // A forced lock (re-lock after a server join error) skips the auto-unlock:
  // the stored code and the URL's ?c= are exactly what the server just
  // rejected, so only an explicit unlock() may pass.
  if (opts.forceLock) {
    return { promise, unlock: (code) => finish(code, true) };
  }

  const urlCode = codeFromUrl();
  const stored = storedCode();
  if (stored) finish(stored, true); // trusted for this browser session
  else if (urlCode) {
    validate(urlCode).then((r) => finish(r.ok ? urlCode : null, r.ok));
  }
  return { promise, unlock: (code) => finish(code, true) };
}

// reason: an optional pre-shown error line (a join was attempted and the
// server refused it — "That room is over.", "That room is full.", etc.).
function renderLock(mount, reason) {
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
      <p class="gate-hint">
        Codes are 8+ characters. Friends get one from the host of a game.
      </p>
      <button id="gate-rules" class="gate-rules" type="button">How to play?</button>
      <p class="gate-error" hidden>That code didn't work — check with your host.</p>
    </div>`;

  const input = mount.querySelector('#gate-code');
  const btn = mount.querySelector('#gate-unlock');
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
    if (r.ok) {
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
  input.focus();
}
