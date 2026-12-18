import './styles.css';
import QRCode from 'qrcode';
import { audio } from './audio';
import {
  MARKER_COLORS,
  type ClientMessage,
  type ClientSnapshot,
  type ClueEntryPublic,
  type PackId,
  type ServerMessage,
} from '../shared/types';
import { PACK_META } from '../shared/words';

interface StoredSession {
  roomCode: string;
  seatId: string;
  token: string;
  isTv?: boolean;
}

const SESSION_KEY = 'justone_session_v1';
const NAME_KEY = 'justone_player_name_v1';

interface AppState {
  screen: 'home' | 'room';
  connecting: boolean;
  connected: boolean;
  reconnecting: boolean;
  errorMsg: string | null;
  toastMsg: string | null;
  showRulesModal: boolean;
  showQrModal: boolean;
  lobbyOptionsOpen: boolean;

  // Home form drafts
  joinCodeDraft: string;
  joinNameDraft: string;
  hostBusy: boolean;
  joinBusy: boolean;

  // Room & WS state
  roomCode: string | null;
  seatId: string | null;
  token: string | null;
  isTv: boolean;
  snapshot: ClientSnapshot | null;
  qrSvgByRoom: Record<string, string>;

  // Live form drafts inside room (preserved across WS updates)
  lastRoundId: number;
  lastPhase: string;
  clueDrafts: string[];
  clueSkipped: boolean[];
  clueErrors: Record<number, string>;
  guessDraft: string;
  customWordDraft: string;
  lobbyNameDraft: string;
  lobbyNameDirty: boolean;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function loadSavedName(): string {
  try {
    return localStorage.getItem(NAME_KEY) || '';
  } catch {
    return '';
  }
}

function saveName(name: string): void {
  try {
    if (name.trim()) localStorage.setItem(NAME_KEY, name.trim().slice(0, 18));
  } catch {
    // ignore
  }
}

function loadSession(): StoredSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredSession;
    if (parsed?.roomCode && parsed?.seatId && parsed?.token) return parsed;
    return null;
  } catch {
    return null;
  }
}

function saveSession(session: StoredSession | null): void {
  try {
    if (!session) {
      sessionStorage.removeItem(SESSION_KEY);
    } else {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    }
  } catch {
    // ignore
  }
}

const state: AppState = {
  screen: 'home',
  connecting: false,
  connected: false,
  reconnecting: false,
  errorMsg: null,
  toastMsg: null,
  showRulesModal: false,
  showQrModal: false,
  lobbyOptionsOpen: false,

  joinCodeDraft: '',
  joinNameDraft: loadSavedName(),
  hostBusy: false,
  joinBusy: false,

  roomCode: null,
  seatId: null,
  token: null,
  isTv: false,
  snapshot: null,
  qrSvgByRoom: {},

  lastRoundId: -1,
  lastPhase: '',
  clueDrafts: ['', ''],
  clueSkipped: [false, false],
  clueErrors: {},
  guessDraft: '',
  customWordDraft: '',
  lobbyNameDraft: '',
  lobbyNameDirty: false,
};

let ws: WebSocket | null = null;
let pingTimer: number | null = null;
let reconnectTimer: number | null = null;
let reconnectAttempts = 0;
let toastTimer: number | null = null;
let intentionalClose = false;

const appEl = document.getElementById('app')!;

function showToast(message: string): void {
  state.toastMsg = message;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toastMsg = null;
    render();
  }, 3000);
  render();
}

function send(msg: ClientMessage): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    showToast('Reconnecting to room…');
    return;
  }
  ws.send(JSON.stringify(msg));
}

function getInviteUrl(roomCode: string, tv = false): string {
  const url = new URL(window.location.origin);
  url.searchParams.set('room', roomCode);
  if (tv) url.searchParams.set('tv', '1');
  return url.toString();
}

async function ensureQrSvg(roomCode: string): Promise<void> {
  if (state.qrSvgByRoom[roomCode]) return;
  try {
    const svg = await QRCode.toString(getInviteUrl(roomCode), {
      type: 'svg',
      margin: 2,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#241914',
        light: '#FFFFFF',
      },
    });
    state.qrSvgByRoom[roomCode] = svg;
    render();
  } catch {
    // ignore QR generation failure
  }
}

function cleanupSocket(): void {
  if (pingTimer) {
    window.clearInterval(pingTimer);
    pingTimer = null;
  }
  if (reconnectTimer) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    try {
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }
}

function connectToRoom(opts: {
  roomCode: string;
  seatId?: string | null;
  token?: string | null;
  name?: string;
  isTv?: boolean;
}): void {
  intentionalClose = false;
  cleanupSocket();

  const code = opts.roomCode.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  state.roomCode = code;
  state.isTv = Boolean(opts.isTv);
  state.connecting = true;
  state.errorMsg = null;

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = new URL(`${proto}//${window.location.host}/api/room/${code}/ws`);
  if (opts.isTv) wsUrl.searchParams.set('tv', '1');
  if (opts.token) wsUrl.searchParams.set('token', opts.token);
  if (opts.seatId) wsUrl.searchParams.set('seatId', opts.seatId);
  if (opts.name) wsUrl.searchParams.set('name', opts.name);

  const socket = new WebSocket(wsUrl.toString());
  ws = socket;

  socket.addEventListener('open', () => {
    state.connecting = false;
    state.connected = true;
    state.reconnecting = false;
    state.screen = 'room';
    state.hostBusy = false;
    state.joinBusy = false;
    reconnectAttempts = 0;

    // Update browser URL cleanly without reload
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('room', code);
    if (state.isTv) nextUrl.searchParams.set('tv', '1');
    else nextUrl.searchParams.delete('tv');
    window.history.replaceState({}, '', nextUrl.toString());

    ensureQrSvg(code);

    if (pingTimer) window.clearInterval(pingTimer);
    pingTimer = window.setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, 20000);

    render();
  });

  socket.addEventListener('message', (event) => {
    let parsed: ServerMessage | { type: 'identity'; seatId: string; token: string; roomCode: string };
    try {
      parsed = JSON.parse(String(event.data));
    } catch {
      return;
    }

    if (parsed.type === 'pong') return;

    if (parsed.type === 'identity') {
      state.seatId = parsed.seatId;
      state.token = parsed.token;
      state.roomCode = parsed.roomCode;
      saveSession({
        roomCode: parsed.roomCode,
        seatId: parsed.seatId,
        token: parsed.token,
        isTv: state.isTv,
      });
      return;
    }

    if (parsed.type === 'toast') {
      showToast(parsed.message);
      return;
    }

    if (parsed.type === 'error') {
      state.errorMsg = parsed.message;
      showToast(parsed.message);
      render();
      return;
    }

    if (parsed.type === 'clue_rejected') {
      state.clueErrors[parsed.slotIndex] = parsed.message;
      audio.playMiss();
      render();
      return;
    }

    if (parsed.type === 'snapshot') {
      const snap = parsed.snapshot;
      const prevPhase = state.lastPhase;
      const prevRound = state.lastRoundId;

      state.snapshot = snap;
      state.screen = 'room';
      state.errorMsg = null;

      // Sync lobby name draft when not actively edited
      const mySeat = snap.seats.find((s) => s.id === snap.selfSeatId);
      if (mySeat && !state.lobbyNameDirty) {
        state.lobbyNameDraft = mySeat.name;
      }

      // Reset drafts when entering a new round
      if (snap.roundId !== prevRound) {
        state.lastRoundId = snap.roundId;
        state.clueDrafts = ['', ''];
        state.clueSkipped = [false, false];
        state.clueErrors = {};
        state.guessDraft = '';
      }

      // Subtle audio cues on phase transitions
      if (snap.phase !== prevPhase) {
        state.lastPhase = snap.phase;
        if (snap.phase === 'writing') {
          audio.playCardFlip();
        } else if (snap.phase === 'guessing') {
          audio.playCardFlip();
          if (snap.clashedCount > 0) audio.playClash();
        } else if (snap.phase === 'resolution') {
          if (snap.outcome === 'correct') audio.playCorrect();
          else audio.playMiss();
        } else if (snap.phase === 'gameover') {
          audio.playFanfare();
        }
      }

      // Toggle warm brass lamp glow on final card
      document.body.classList.toggle('finale-glow', snap.phase !== 'lobby' && snap.phase !== 'gameover' && snap.isFinalCard);
      ensureQrSvg(snap.roomCode);
      render();
    }
  });

  socket.addEventListener('close', (ev) => {
    state.connected = false;
    state.connecting = false;
    state.hostBusy = false;
    state.joinBusy = false;
    if (pingTimer) {
      window.clearInterval(pingTimer);
      pingTimer = null;
    }

    if (intentionalClose) return;

    if (ev.code === 4001) {
      leaveRoom(false);
      state.errorMsg = 'You were removed from the room by the host.';
      render();
      return;
    }

    if (state.screen === 'room' && state.roomCode && reconnectAttempts < 6) {
      state.reconnecting = true;
      reconnectAttempts += 1;
      const delay = Math.min(4000, reconnectAttempts * 900);
      render();
      reconnectTimer = window.setTimeout(() => {
        if (!state.roomCode) return;
        connectToRoom({
          roomCode: state.roomCode,
          seatId: state.seatId,
          token: state.token,
          name: state.joinNameDraft || state.lobbyNameDraft || 'Player',
          isTv: state.isTv,
        });
      }, delay);
    } else if (state.screen === 'home') {
      state.errorMsg = 'Could not connect to that room. Double-check the 4-letter code.';
      render();
    }
  });
}

async function handleHostGame(): Promise<void> {
  if (state.hostBusy) return;
  audio.playClick();
  state.hostBusy = true;
  state.errorMsg = null;
  render();

  const hostName = (state.joinNameDraft || loadSavedName() || 'Host').trim();
  try {
    const resp = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostName, hostPlays: true }),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as { roomCode: string; seatId: string; token: string };
    state.seatId = data.seatId;
    state.token = data.token;
    state.lobbyNameDraft = hostName;
    state.lobbyNameDirty = false;
    saveSession({ roomCode: data.roomCode, seatId: data.seatId, token: data.token, isTv: false });
    connectToRoom({
      roomCode: data.roomCode,
      seatId: data.seatId,
      token: data.token,
      name: hostName,
      isTv: false,
    });
  } catch {
    state.hostBusy = false;
    state.errorMsg = 'Could not create room right now. Please try again.';
    render();
  }
}

async function handleJoinRoom(): Promise<void> {
  if (state.joinBusy) return;
  const code = state.joinCodeDraft.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  const name = state.joinNameDraft.trim();
  if (code.length < 4) {
    state.errorMsg = 'Enter the 4-letter Room Code shown on the host screen.';
    render();
    return;
  }
  if (!name) {
    state.errorMsg = 'Pick a short nickname so teammates know your clues!';
    render();
    return;
  }

  audio.playClick();
  saveName(name);
  state.joinBusy = true;
  state.errorMsg = null;
  render();

  try {
    const infoResp = await fetch(`/api/rooms/${code}`);
    if (infoResp.status === 404) {
      state.joinBusy = false;
      state.errorMsg = `Room "${code}" wasn't found. Ask the host to check the code.`;
      render();
      return;
    }
    const info = (await infoResp.json()) as { exists: boolean; roomLocked?: boolean };
    if (info.roomLocked) {
      state.joinBusy = false;
      state.errorMsg = `Room "${code}" is currently locked by the host.`;
      render();
      return;
    }

    const existing = loadSession();
    const reuse = existing && existing.roomCode === code ? existing : null;
    connectToRoom({
      roomCode: code,
      seatId: reuse?.seatId ?? null,
      token: reuse?.token ?? null,
      name,
      isTv: false,
    });
  } catch {
    state.joinBusy = false;
    state.errorMsg = 'Could not reach the room server. Please retry.';
    render();
  }
}

function leaveRoom(clearUrl = true): void {
  intentionalClose = true;
  cleanupSocket();
  saveSession(null);
  state.screen = 'home';
  state.roomCode = null;
  state.seatId = null;
  state.token = null;
  state.isTv = false;
  state.snapshot = null;
  state.connected = false;
  state.reconnecting = false;
  state.errorMsg = null;
  document.body.classList.remove('finale-glow');
  if (clearUrl) {
    const url = new URL(window.location.href);
    url.searchParams.delete('room');
    url.searchParams.delete('tv');
    window.history.replaceState({}, '', url.toString());
  }
  render();
}

/* ================= VIEW RENDERERS ================= */

function renderTopbar(): string {
  const snap = state.snapshot;
  const muted = audio.isMuted();
  return `
    <header class="topbar">
      <button type="button" class="brand-btn" data-action="go-home" aria-label="Just One Home">
        <span class="brand-mark">1</span>
        <span class="brand-name">Just One</span>
      </button>
      <div class="topbar-meta">
        ${
          snap
            ? `<button type="button" class="room-pill" data-action="open-qr-modal" title="Show Room Code & QR">
                 <span class="conn-dot ${state.reconnecting ? 'reconnecting' : ''}"></span>
                 ROOM ${escapeHtml(snap.roomCode)}
               </button>`
            : ''
        }
        <button type="button" class="icon-btn" data-action="open-rules" data-testid="how-to-play-btn">
          Rules
        </button>
        <button type="button" class="icon-btn" data-action="toggle-mute" data-testid="mute-btn" aria-label="${muted ? 'Unmute sound' : 'Mute sound'}">
          ${muted ? '🔇 Muted' : '🔊 Sound'}
        </button>
        ${
          snap
            ? `<button type="button" class="icon-btn" data-action="leave-room">Leave</button>`
            : ''
        }
      </div>
    </header>
  `;
}

function renderHome(): string {
  const hasPrefilledRoom = state.joinCodeDraft.length >= 4;
  return `
    <main class="stage">
      <div class="home-grid ${hasPrefilledRoom ? 'join-first' : ''}">
        <section class="home-intro">
          <span class="eyebrow">✦ Cozy Tabletop Co-op Party Game</span>
          <h1 class="hero-title" style="margin-top:8px;">One mystery word.<br />Matching clues vanish.</h1>
          <p class="hero-sub">
            Everyone secretly writes a single-word clue for the Guesser—but if two teammates write the same clue, both disappear in a puff of dry-erase ink.
          </p>

          <div class="home-actions">
            <button
              type="button"
              class="btn btn-brass"
              data-action="host-game"
              data-testid="host-game-btn"
              ${state.hostBusy ? 'disabled' : ''}
            >
              ${state.hostBusy ? 'Setting up table…' : '✦ Host Game'}
            </button>
            <button
              type="button"
              class="btn btn-ghost-light"
              data-action="focus-join"
              data-testid="join-game-btn"
            >
              Join With Code
            </button>
          </div>

          <div class="demo-strip" aria-label="How a clue clash works">
            <div class="demo-header">
              <span class="eyebrow">10-Second Example</span>
              <span class="demo-secret-pill">Mystery Word: BEE</span>
            </div>
            <div class="demo-easels">
              <div class="mini-easel clashed">
                <div class="mini-easel-word">HONEY</div>
                <div class="mini-easel-tag">Clashed!</div>
              </div>
              <div class="mini-easel clashed">
                <div class="mini-easel-word">HONEY</div>
                <div class="mini-easel-tag">Clashed!</div>
              </div>
              <div class="mini-easel">
                <div class="mini-easel-word">STING</div>
                <div class="mini-easel-tag">Survives ✓</div>
              </div>
            </div>
            <p class="demo-caption">
              Write one clue. Matching clues vanish. Your teammate gets one guess from whatever survives.
            </p>
          </div>
        </section>

        <section class="paper-card home-join-card" aria-label="Join an existing room">
          <span class="eyebrow eyebrow-dark">Join a Table</span>
          <h2 style="font-size:1.55rem; margin-top:4px;">
            ${hasPrefilledRoom ? `Jump into Room ${escapeHtml(state.joinCodeDraft)}` : 'Enter Room Code'}
          </h2>
          <p class="helper-note" style="margin:6px 0 16px;">
            Play on phones with friends around the couch—no logins, no app downloads.
          </p>

          <form data-form="join-room" class="stack-sm">
            <div>
              <label class="field-label" for="join-code-input">4-Letter Room Code</label>
              <input
                id="join-code-input"
                data-field-id="join-code-input"
                data-testid="join-code-input"
                class="text-input code-input"
                type="text"
                maxlength="6"
                placeholder="K7MP"
                autocomplete="off"
                autocapitalize="characters"
                spellcheck="false"
                value="${escapeHtml(state.joinCodeDraft)}"
              />
            </div>

            <div>
              <label class="field-label" for="player-name-input">Your Nickname</label>
              <input
                id="player-name-input"
                data-field-id="player-name-input"
                data-testid="player-name-input"
                class="text-input"
                type="text"
                maxlength="18"
                placeholder="e.g. Sam"
                autocomplete="nickname"
                value="${escapeHtml(state.joinNameDraft)}"
              />
            </div>

            ${state.errorMsg ? `<div class="inline-error" role="alert">${escapeHtml(state.errorMsg)}</div>` : ''}

            <button
              type="submit"
              class="btn btn-primary btn-block"
              style="margin-top:6px;"
              data-testid="join-submit-btn"
              ${state.joinBusy ? 'disabled' : ''}
            >
              ${state.joinBusy ? 'Joining table…' : 'Join Room →'}
            </button>
          </form>
        </section>
      </div>
    </main>
  `;
}

function renderLobby(snap: ClientSnapshot): string {
  const qrSvg = state.qrSvgByRoom[snap.roomCode] || '<div class="helper-note">Generating QR…</div>';
  const mySeat = snap.seats.find((s) => s.id === snap.selfSeatId);
  const playingSeats = snap.seats.filter((s) => !(s.isHost && !snap.settings.hostPlays));
  const humanPlayers = playingSeats.filter((s) => !s.isBot);
  const botCount = playingSeats.filter((s) => s.isBot).length;
  const neededBotsOnStart = Math.max(0, 3 - playingSeats.length);

  const startLabel =
    snap.settings.sessionMode === 'quick7'
      ? 'Start Quick 7'
      : snap.settings.sessionMode === 'classic13'
        ? 'Start Classic 13'
        : 'Start Endless Streak';

  return `
    <main class="stage">
      <div class="lobby-grid">
        <section class="paper-card qr-card">
          <span class="eyebrow eyebrow-dark">Scan to Join on Phone</span>
          <div class="room-code-big" data-testid="room-code">${escapeHtml(snap.roomCode)}</div>
          <div class="qr-frame" data-testid="room-qr" aria-label="Room QR Code">
            ${qrSvg}
          </div>
          <p class="helper-note" style="margin:0;">
            Scan with any phone camera—code fills automatically.
          </p>
          <div class="stack-sm" style="width:100%;">
            <button type="button" class="btn btn-secondary btn-block btn-sm" data-action="copy-invite" data-testid="copy-invite-btn">
              📋 Copy Invite Link
            </button>
            ${
              snap.isHost
                ? `<button type="button" class="btn btn-secondary btn-block btn-sm" data-action="copy-tv-link">
                     📺 Copy Big-Screen TV Link
                   </button>`
                : ''
            }
          </div>
        </section>

        <section class="paper-card stack-md">
          <div class="row-between">
            <div>
              <span class="eyebrow eyebrow-dark">Table Lobby</span>
              <h2 style="font-size:1.6rem; margin-top:2px;">
                ${playingSeats.length} ${playingSeats.length === 1 ? 'Seat' : 'Seats'} at the Table
              </h2>
            </div>
            ${
              snap.isHost && botCount < 3
                ? `<button type="button" class="btn btn-secondary btn-sm" data-action="add-bot" data-testid="add-bot-btn">
                     + Add AI Bot
                   </button>`
                : ''
            }
          </div>

          <div class="roster-list" aria-label="Connected players">
            ${snap.seats
              .map((seat) => {
                const isTvHost = seat.isHost && !snap.settings.hostPlays;
                return `
                  <span class="seat-chip" style="border-color:${escapeHtml(seat.colorHex)}44; background:${escapeHtml(seat.colorSoftBg)};">
                    <span class="seat-dot" style="background:${escapeHtml(seat.colorHex)};"></span>
                    <span>${escapeHtml(seat.name)}</span>
                    ${seat.isHost ? `<span class="seat-badge">${isTvHost ? 'TV Host' : 'Host'}</span>` : ''}
                    ${seat.isBot ? `<span class="seat-badge">AI</span>` : ''}
                    ${!seat.connected && !seat.isBot ? `<span class="seat-badge">Offline</span>` : ''}
                    ${
                      snap.isHost && seat.isBot
                        ? `<button type="button" class="seat-remove-btn" data-action="remove-bot" data-seat-id="${escapeHtml(seat.id)}" aria-label="Remove ${escapeHtml(seat.name)}">×</button>`
                        : ''
                    }
                    ${
                      snap.isHost && !seat.isHost && !seat.isBot
                        ? `<button type="button" class="seat-remove-btn" data-action="kick-seat" data-seat-id="${escapeHtml(seat.id)}" aria-label="Kick ${escapeHtml(seat.name)}">×</button>`
                        : ''
                    }
                  </span>
                `;
              })
              .join('')}
          </div>

          ${
            mySeat && !snap.isTv
              ? `<div class="paper-card-warm">
                   <div class="row-between" style="gap:10px;">
                     <div style="flex:1; min-width:160px;">
                       <label class="field-label" for="lobby-name-input">Your Table Name &amp; Dry-Erase Marker</label>
                       <input
                         id="lobby-name-input"
                         data-field-id="lobby-name-input"
                         class="text-input"
                         style="min-height:42px; padding:8px 12px; font-size:0.95rem;"
                         type="text"
                         maxlength="18"
                         value="${escapeHtml(state.lobbyNameDraft || mySeat.name)}"
                       />
                     </div>
                     <button type="button" class="btn btn-secondary btn-sm" style="align-self:flex-end;" data-action="save-profile">
                       Update
                     </button>
                   </div>
                   <div class="swatch-row" aria-label="Marker ink colors">
                     ${MARKER_COLORS.map(
                       (c) => `
                         <button
                           type="button"
                           class="swatch-btn ${mySeat.colorHex === c.hex ? 'selected' : ''}"
                           style="background:${c.hex};"
                           title="${c.name}"
                           aria-label="${c.name}"
                           data-action="pick-color"
                           data-color="${c.hex}"
                         ></button>
                       `
                     ).join('')}
                   </div>
                 </div>`
              : ''
          }

          ${
            snap.isHost
              ? `<div>
                   <div class="field-label">Session Length</div>
                   <div class="pill-group">
                     <button type="button" class="pill-btn ${snap.settings.sessionMode === 'quick7' ? 'active' : ''}" data-action="set-mode" data-mode="quick7" data-testid="mode-quick-btn">Quick 7</button>
                     <button type="button" class="pill-btn ${snap.settings.sessionMode === 'classic13' ? 'active' : ''}" data-action="set-mode" data-mode="classic13" data-testid="mode-classic-btn">Classic 13</button>
                     <button type="button" class="pill-btn ${snap.settings.sessionMode === 'endless' ? 'active' : ''}" data-action="set-mode" data-mode="endless" data-testid="mode-endless-btn">Endless Streak</button>
                   </div>

                   <details class="details-drawer" ${state.lobbyOptionsOpen ? 'open' : ''} data-details="lobby-options">
                     <summary>Table Settings, Word Packs &amp; Secret Word Bowl (${snap.customWordsCount} custom)</summary>
                     <div class="stack-md" style="margin-top:14px;">
                       <div>
                         <div class="field-label">Host Screen Mode</div>
                         <div class="pill-group">
                           <button type="button" class="pill-btn ${snap.settings.hostPlays ? 'active' : ''}" data-action="set-host-plays" data-value="true" data-testid="tv-mode-toggle">
                             Host Also Plays
                           </button>
                           <button type="button" class="pill-btn ${!snap.settings.hostPlays ? 'active' : ''}" data-action="set-host-plays" data-value="false">
                             Big-Screen TV Display Only
                           </button>
                         </div>
                       </div>

                       <div>
                         <div class="field-label">Scoring Style</div>
                         <div class="pill-group">
                           <button type="button" class="pill-btn ${snap.settings.ruleset === 'classic' ? 'active' : ''}" data-action="set-ruleset" data-ruleset="classic">
                             Classic (Miss burns next card)
                           </button>
                           <button type="button" class="pill-btn ${snap.settings.ruleset === 'cozy' ? 'active' : ''}" data-action="set-ruleset" data-ruleset="cozy">
                             Cozy (Gentle · no extra burn)
                           </button>
                         </div>
                       </div>

                       <div>
                         <div class="field-label">Spicy Twist Cards</div>
                         <div class="pill-group">
                           <button type="button" class="pill-btn ${!snap.settings.spicyTwists ? 'active' : ''}" data-action="set-twists" data-value="false">Off (Pure Tabletop)</button>
                           <button type="button" class="pill-btn ${snap.settings.spicyTwists ? 'active' : ''}" data-action="set-twists" data-value="true">Occasional Twists</button>
                         </div>
                       </div>

                       <div>
                         <div class="field-label">Word Packs</div>
                         <div class="pill-group">
                           ${(Object.keys(PACK_META) as PackId[])
                             .map((pid) => {
                               const meta = PACK_META[pid];
                               const on = snap.settings.packs.includes(pid);
                               return `
                                 <button type="button" class="pill-btn ${on ? 'active' : ''}" data-action="toggle-pack" data-pack="${pid}">
                                   ${meta.emoji} ${escapeHtml(meta.label)}
                                 </button>
                               `;
                             })
                             .join('')}
                         </div>
                       </div>

                       <div class="row-between">
                         <span class="helper-note">Lock room to prevent extra guests joining mid-stream:</span>
                         <button type="button" class="btn btn-secondary btn-sm" data-action="toggle-lock">
                           ${snap.roomLocked ? '🔒 Room Locked' : '🔓 Room Open'}
                         </button>
                       </div>
                     </div>
                   </details>
                 </div>`
              : `<div class="paper-card-warm">
                   <strong>Waiting for Host to deal the first card…</strong>
                   <p class="helper-note" style="margin:6px 0 0;">
                     Mode: <strong>${snap.settings.sessionMode === 'quick7' ? 'Quick 7' : snap.settings.sessionMode === 'classic13' ? 'Classic 13' : 'Endless Streak'}</strong> ·
                     ${snap.settings.ruleset === 'classic' ? 'Classic Scoring' : 'Cozy Scoring'}
                   </p>
                 </div>`
          }

          ${
            !snap.isTv
              ? `<details class="details-drawer" style="margin-top:0; border-top:none; padding-top:0;">
                   <summary>Secret Word Bowl — slip an inside joke into the deck (${snap.customWordsCount} added)</summary>
                   <form data-form="custom-word" class="paper-card-warm" style="margin-top:10px;">
                     <label class="field-label" for="custom-word-input">Optional custom mystery word (hidden until drawn)</label>
                     <div style="display:flex; gap:8px;">
                       <input
                         id="custom-word-input"
                         data-field-id="custom-word-input"
                         class="text-input"
                         style="min-height:42px; padding:8px 12px; font-size:0.95rem;"
                         type="text"
                         maxlength="24"
                         placeholder="e.g. Disco, Waffle..."
                         autocomplete="off"
                         value="${escapeHtml(state.customWordDraft)}"
                       />
                       <button type="submit" class="btn btn-secondary btn-sm">Toss In</button>
                     </div>
                   </form>
                 </details>`
              : ''
          }

          ${
            snap.isHost
              ? `<div class="stack-sm">
                   <button type="button" class="btn btn-primary btn-block" data-action="start-game" data-testid="start-game-btn">
                     ${escapeHtml(startLabel)} →
                   </button>
                   <p class="helper-note" style="margin:0; text-align:center;">
                     ${
                       neededBotsOnStart > 0
                         ? `Starting now with ${humanPlayers.length} ${humanPlayers.length === 1 ? 'human' : 'humans'} will invite ${neededBotsOnStart} friendly AI ${neededBotsOnStart === 1 ? 'teammate' : 'teammates'} to fill a 3-seat table.`
                         : playingSeats.length <= 4
                           ? `${playingSeats.length} players: each clue-giver writes 2 clues per round (official small-group rule).`
                           : `${playingSeats.length} players: each clue-giver writes 1 clue per round.`
                     }
                   </p>
                 </div>`
              : ''
          }
        </section>
      </div>
    </main>
  `;
}

function renderHud(snap: ClientSnapshot): string {
  const isEndless = snap.settings.sessionMode === 'endless';
  const heartsLeft = Math.max(0, 3 - snap.strikes);
  let targetHint = '';
  if (!isEndless && snap.targetScore) {
    if (snap.isFinalCard) {
      if (snap.roomBest && snap.score + 1 === snap.roomBest.bestScore) {
        targetHint = '✨ Final Card — One more to tie your room best!';
      } else if (snap.roomBest && snap.score + 1 > snap.roomBest.bestScore) {
        targetHint = '✨ Final Card — Nail this to set a new room best!';
      } else if (snap.score + 1 === snap.targetScore) {
        targetHint = `✨ Final Card — Nail this to hit the ${snap.targetScore}/${snap.deckStartSize} team target!`;
      } else {
        targetHint = '✨ Final Card under the brass lamp!';
      }
    }
  }

  return `
    <div class="hud-strip" aria-label="Scoreboard">
      <div class="hud-stats">
        <span class="stat-chip">
          Score <span class="stat-val">${snap.score}${isEndless ? '' : `/${snap.deckStartSize}`}</span>
        </span>
        ${
          isEndless
            ? `<span class="stat-chip">Lives <span class="stat-val">${'❤️'.repeat(heartsLeft)}${'🤍'.repeat(3 - heartsLeft)}</span></span>`
            : `<span class="stat-chip">Cards Left <span class="stat-val">${snap.cardsLeft}</span></span>`
        }
        ${
          !isEndless && snap.targetScore
            ? `<span class="stat-chip">Goal <span class="stat-val">${snap.targetScore}</span></span>`
            : ''
        }
        ${
          snap.roomBest
            ? `<span class="stat-chip">Best <span class="stat-val">${snap.roomBest.bestScore}</span></span>`
            : ''
        }
      </div>
      <div class="stat-chip">
        Guesser: <strong style="color:var(--card-cream);">${escapeHtml(snap.guesserName || '—')}</strong>
      </div>
    </div>
    ${targetHint ? `<div class="finale-banner">${escapeHtml(targetHint)}</div>` : ''}
  `;
}

function renderWritingPhase(snap: ClientSnapshot): string {
  const lockedClueGivers = snap.maskedStatuses.filter((m) => m.done).length;
  const totalClueGivers = snap.maskedStatuses.length;
  const selfStatus = snap.maskedStatuses.find((m) => m.seatId === snap.selfSeatId);

  // Late joiner waiting screen
  if (snap.myRole === 'waiting') {
    return `
      <section class="paper-card" style="text-align:center;">
        <span class="eyebrow eyebrow-dark">Drop-In Seated</span>
        <h2 style="font-size:1.7rem; margin-top:6px;">You're in! You'll play on the next card.</h2>
        <p class="helper-note" style="margin:8px auto 0; max-width:46ch;">
          ${escapeHtml(snap.guesserName || 'The Guesser')} is up right now (${lockedClueGivers} of ${totalClueGivers} clue-givers locked).
        </p>
      </section>
    `;
  }

  // Guesser or TV Display (ZERO spoilers!)
  if (snap.myRole === 'guesser' || snap.myRole === 'tv') {
    const isGuesser = snap.myRole === 'guesser';
    return `
      <section class="paper-card">
        <div class="row-between">
          <div>
            <span class="eyebrow eyebrow-dark">${isGuesser ? 'You Are the Guesser' : 'Shared Tabletop Stage'}</span>
            <h2 style="font-size:1.75rem; margin-top:4px;">
              ${isGuesser ? 'Teammates are writing secret clues…' : `${escapeHtml(snap.guesserName || 'Guesser')} is waiting for clues…`}
            </h2>
          </div>
          <span class="seat-badge" style="font-size:0.85rem; padding:6px 12px;">
            ${lockedClueGivers} of ${totalClueGivers} locked
          </span>
        </div>

        ${
          snap.twist
            ? `<div class="twist-banner" style="margin-top:12px;">🌶️ Twist Active: <strong>${escapeHtml(snap.twist.label)}</strong> — ${escapeHtml(snap.twist.description)}</div>`
            : ''
        }

        <div class="wait-grid">
          ${snap.maskedStatuses
            .map(
              (m) => `
              <div class="wait-easel" style="border-top-color:${escapeHtml(m.colorHex)};">
                <div style="font-weight:800; font-size:0.95rem;">${escapeHtml(m.name)}</div>
                ${
                  m.done
                    ? `<div class="locked-badge">✓ Locked</div>`
                    : `<div class="scribble-bars" aria-label="Writing clue"><span></span><span></span><span></span></div>
                       <div class="helper-note" style="font-size:0.78rem;">Writing…</div>`
                }
              </div>
            `
            )
            .join('')}
        </div>

        ${
          snap.canCloseWriting && lockedClueGivers > 0
            ? `<div style="margin-top:18px; text-align:right;">
                 <button type="button" class="btn btn-secondary btn-sm" data-action="close-writing">
                   Close Submissions Early →
                 </button>
               </div>`
            : ''
        }
      </section>
    `;
  }

  // Clue-Giver screen (sees Mystery Word)
  const alreadyLocked = Boolean(selfStatus?.done);
  return `
    <section class="paper-card">
      <div class="row-between" style="margin-bottom:12px;">
        <span class="eyebrow eyebrow-dark">Secret Clue-Giver · Help ${escapeHtml(snap.guesserName || 'Guesser')}</span>
        ${
          snap.canSwapWord
            ? `<button type="button" class="btn btn-secondary btn-sm" data-action="swap-word" data-testid="swap-word-btn">
                 ↻ Unknown Word? (1/game)
               </button>`
            : ''
        }
      </div>

      ${
        snap.twist
          ? `<div class="twist-banner">🌶️ Twist: <strong>${escapeHtml(snap.twist.label)}</strong> — ${escapeHtml(snap.twist.description)}</div>`
          : ''
      }

      <div class="mystery-box">
        <div class="field-label" style="margin:0;">Mystery Word (Keep Secret!)</div>
        <div class="mystery-word-text" data-testid="mystery-word">${escapeHtml(snap.mysteryWord || '')}</div>
        ${
          snap.mysteryPack
            ? `<div class="helper-note" style="font-size:0.82rem;">${PACK_META[snap.mysteryPack].emoji} ${PACK_META[snap.mysteryPack].label}</div>`
            : ''
        }
      </div>

      ${
        alreadyLocked
          ? `<div class="paper-card-warm" style="text-align:center;">
               <h3 style="font-size:1.3rem; color:var(--jade);">✓ Your ${snap.slotsPerClueGiver > 1 ? 'Clues Are' : 'Clue Is'} Locked!</h3>
               <p class="helper-note" style="margin:6px 0 12px;">
                 Waiting for teammates (${lockedClueGivers} of ${totalClueGivers} done)…
               </p>
               <div class="roster-list" style="justify-content:center;">
                 ${snap.mySubmittedClues
                   .map(
                     (c) =>
                       `<span class="seat-chip">${c.skipped || !c.text ? 'Skipped' : escapeHtml(c.text)}</span>`
                   )
                   .join('')}
               </div>
               ${
                 snap.canCloseWriting && lockedClueGivers < totalClueGivers
                   ? `<div style="margin-top:14px;">
                        <button type="button" class="btn btn-secondary btn-sm" data-action="close-writing">
                          Close Submissions Now →
                        </button>
                      </div>`
                   : ''
               }
             </div>`
          : `<form data-form="submit-clues" class="stack-sm">
               <p class="helper-note" style="margin:0;">
                 Write <strong>${snap.slotsPerClueGiver === 2 ? '2 distinct one-word clues' : '1 single-word clue'}</strong>. Don't use the mystery word or its root — matching clues vanish!
               </p>
               ${Array.from({ length: snap.slotsPerClueGiver }, (_, i) => {
                 const skipped = state.clueSkipped[i];
                 const err = state.clueErrors[i];
                 return `
                   <div>
                     <div class="row-between" style="margin-bottom:4px;">
                       <label class="field-label" style="margin:0;" for="clue-input-${i}">
                         ${snap.slotsPerClueGiver === 2 ? `Clue #${i + 1}` : 'Your One-Word Clue'}
                       </label>
                       <button type="button" class="mini-toggle ${skipped ? 'active-invalid' : ''}" data-action="toggle-skip-slot" data-slot="${i}">
                         ${skipped ? 'Skipped (Tap to write)' : 'Skip slot'}
                       </button>
                     </div>
                     <input
                       id="clue-input-${i}"
                       data-field-id="clue-input-${i}"
                       data-testid="clue-input-${i}"
                       class="text-input"
                       type="text"
                       maxlength="28"
                       placeholder="${skipped ? 'Slot skipped' : 'One word only…'}"
                       autocomplete="off"
                       autocapitalize="words"
                       spellcheck="false"
                       ${skipped ? 'disabled' : ''}
                       value="${escapeHtml(state.clueDrafts[i] || '')}"
                     />
                     ${err ? `<div class="inline-error">${escapeHtml(err)}</div>` : ''}
                   </div>
                 `;
               }).join('')}
               <button type="submit" class="btn btn-primary btn-block" style="margin-top:6px;" data-testid="submit-clue-btn">
                 Lock In ${snap.slotsPerClueGiver === 2 ? 'Clues' : 'Clue'} ✓
               </button>
             </form>`
      }
    </section>
  `;
}

function renderReviewPhase(snap: ClientSnapshot): string {
  // Guesser, TV, or Waiting sees zero spoilers!
  if (snap.myRole === 'guesser' || snap.myRole === 'tv' || snap.myRole === 'waiting') {
    return `
      <section class="paper-card" style="text-align:center;">
        <span class="eyebrow eyebrow-dark">Collision Check</span>
        <h2 style="font-size:1.75rem; margin-top:6px;">Wiping matching clues off the easels…</h2>
        <p class="helper-note" style="margin:8px auto 0; max-width:44ch;">
          <strong>${escapeHtml(snap.reviewerName || 'A teammate')}</strong> is doing a quick 5-second duplicate check before revealing the surviving clues to <strong>${escapeHtml(snap.guesserName || 'Guesser')}</strong>.
        </p>
      </section>
    `;
  }

  const canReview = snap.myRole === 'reviewer';
  const validCount = snap.reviewClues.filter((c) => c.status === 'valid').length;
  const flaggedCount = snap.reviewClues.filter((c) => c.status === 'flagged').length;

  return `
    <section class="paper-card">
      <div class="row-between">
        <div>
          <span class="eyebrow eyebrow-dark">Quick Table Check · ${canReview ? 'You Are Reviewer' : `${escapeHtml(snap.reviewerName || 'Reviewer')} Checking`}</span>
          <h2 style="font-size:1.65rem; margin-top:4px;">Mystery Word: ${escapeHtml(snap.mysteryWord || '')}</h2>
        </div>
        <span class="seat-badge" style="font-size:0.85rem; padding:6px 12px;">
          ${validCount} surviving
        </span>
      </div>

      <p class="helper-note" style="margin:8px 0 0;">
        ${
          canReview
            ? flaggedCount > 0
              ? 'Exact duplicates are already wiped. Tap any amber word-family suggestion to Clash or Keep, then reveal!'
              : 'Exact duplicates are automatically wiped. Tap any clue to override, or hit Reveal right away!'
            : `Waiting for ${escapeHtml(snap.reviewerName || 'the reviewer')} to reveal the surviving clues to ${escapeHtml(snap.guesserName || 'Guesser')}.`
        }
      </p>

      <div class="easel-grid">
        ${snap.reviewClues
          .map(
            (clue) => `
            <div class="easel-card ${clue.status === 'clash' ? 'clashed' : clue.status === 'invalid' ? 'invalid' : clue.status === 'flagged' ? 'flagged' : ''}" style="border-top-color:${escapeHtml(clue.colorHex)};">
              <div>
                <div class="easel-word">${escapeHtml(clue.text)}</div>
                <div style="margin-top:6px;">
                  <span class="easel-status-pill ${clue.status}">
                    ${
                      clue.status === 'valid'
                        ? 'Keep'
                        : clue.status === 'clash'
                          ? clue.reason || 'Clashed'
                          : clue.status === 'flagged'
                            ? clue.reason || 'Check family'
                            : 'Invalid'
                    }
                  </span>
                </div>
              </div>
              <div class="easel-author">
                <span class="seat-dot" style="background:${escapeHtml(clue.colorHex)};"></span>
                ${escapeHtml(clue.authorName)}
              </div>
              ${
                canReview
                  ? `<div class="review-toggles">
                       <button type="button" class="mini-toggle ${clue.status === 'valid' ? 'active-valid' : ''}" data-action="set-clue-status" data-clue-id="${escapeHtml(clue.id)}" data-status="valid">Keep</button>
                       <button type="button" class="mini-toggle ${clue.status === 'clash' ? 'active-clash' : ''}" data-action="set-clue-status" data-clue-id="${escapeHtml(clue.id)}" data-status="clash">Clash</button>
                       <button type="button" class="mini-toggle ${clue.status === 'invalid' ? 'active-invalid' : ''}" data-action="set-clue-status" data-clue-id="${escapeHtml(clue.id)}" data-status="invalid">Invalid</button>
                     </div>`
                  : ''
              }
            </div>
          `
          )
          .join('')}
      </div>

      ${
        canReview
          ? `<button type="button" class="btn btn-primary btn-block" data-action="approve-review" data-testid="approve-clues-btn">
               Looks Good · Reveal ${validCount} ${validCount === 1 ? 'Clue' : 'Clues'} to ${escapeHtml(snap.guesserName || 'Guesser')} →
             </button>`
          : ''
      }
    </section>
  `;
}

function renderEaselCard(clue: ClueEntryPublic, showStatus = false): string {
  const cls =
    clue.status === 'clash'
      ? 'clashed'
      : clue.status === 'invalid'
        ? 'invalid'
        : '';
  return `
    <div class="easel-card ${cls}" style="border-top-color:${escapeHtml(clue.colorHex)};">
      <div class="easel-word">${escapeHtml(clue.text)}</div>
      <div class="stack-sm" style="gap:6px; align-items:center;">
        ${
          showStatus && clue.status !== 'valid'
            ? `<span class="easel-status-pill ${clue.status}">${clue.status === 'clash' ? 'Matched · Erased' : 'Invalid'}</span>`
            : ''
        }
        <div class="easel-author">
          <span class="seat-dot" style="background:${escapeHtml(clue.colorHex)};"></span>
          ${escapeHtml(clue.authorName)}
        </div>
      </div>
    </div>
  `;
}

function renderGuessingPhase(snap: ClientSnapshot): string {
  const isGuesser = snap.myRole === 'guesser';
  const totalRemoved = snap.clashedCount + snap.invalidCount;
  const guessWarning =
    snap.settings.sessionMode === 'endless'
      ? 'Miss costs 1 life'
      : snap.settings.ruleset === 'cozy'
        ? 'Cozy · miss discards this card'
        : snap.isFinalCard
          ? 'Final card · miss loses 1 banked card'
          : 'Miss also burns the next card';

  return `
    <section class="paper-card">
      <div class="row-between">
        <div>
          <span class="eyebrow eyebrow-dark">
            ${isGuesser ? 'Your Turn to Guess!' : `${escapeHtml(snap.guesserName || 'Guesser')} Is Guessing`}
          </span>
          <h2 style="font-size:1.7rem; margin-top:4px;">
            ${snap.survivingClues.length === 1 ? 'Just ONE clue survived!' : `${snap.survivingClues.length} Clues Survived`}
          </h2>
        </div>
        ${
          totalRemoved > 0
            ? `<span class="clash-count-pill">✨ ${totalRemoved} ${totalRemoved === 1 ? 'clue' : 'clues'} vanished</span>`
            : ''
        }
      </div>

      <div class="easel-grid" aria-label="Surviving clues">
        ${snap.survivingClues.map((c) => renderEaselCard(c, false)).join('')}
      </div>

      ${
        isGuesser
          ? `<form data-form="submit-guess" style="margin-top:14px;">
               <label class="field-label" for="guess-input">What's the Mystery Word? (You get 1 shot)</label>
               <input
                 id="guess-input"
                 data-field-id="guess-input"
                 data-testid="guess-input"
                 class="text-input"
                 type="text"
                 maxlength="48"
                 placeholder="Type your guess…"
                 autocomplete="off"
                 value="${escapeHtml(state.guessDraft)}"
               />
               <div class="guess-actions">
                 <button type="submit" class="btn btn-primary" data-testid="submit-guess-btn">
                   <span>
                     Lock In Guess
                     <span class="choice-caption">${escapeHtml(guessWarning)}</span>
                   </span>
                 </button>
                 <button type="button" class="btn btn-secondary" data-action="pass-guess" data-testid="pass-guess-btn">
                   <span>
                     Pass Card
                     <span class="choice-caption">Discard this card safely</span>
                   </span>
                 </button>
               </div>
             </form>`
          : `<div class="paper-card-warm" style="text-align:center;">
               <strong>${escapeHtml(snap.guesserName || 'Guesser')}</strong> is thinking it over — keep a poker face!
               ${
                 snap.mysteryWord
                   ? `<div class="helper-note" style="margin-top:6px;">Secret word: <strong>${escapeHtml(snap.mysteryWord)}</strong></div>`
                   : ''
               }
             </div>`
      }
    </section>
  `;
}

function renderJudgingPhase(snap: ClientSnapshot): string {
  return `
    <section class="paper-card" style="text-align:center;">
      <span class="eyebrow eyebrow-dark">Close-Call Table Check</span>
      <h2 style="font-size:1.7rem; margin-top:4px;">
        ${escapeHtml(snap.guesserName || 'Guesser')} guessed “${escapeHtml(snap.submittedGuess || '')}”
      </h2>

      ${
        snap.mysteryWord
          ? `<div class="mystery-box" style="margin-top:16px;">
               <div class="field-label" style="margin:0;">Mystery Word</div>
               <div class="mystery-word-text">${escapeHtml(snap.mysteryWord)}</div>
             </div>`
          : `<p class="helper-note" style="margin:14px 0;">Teammates are confirming if your guess counts (typos &amp; close forms welcome)…</p>`
      }

      ${
        snap.pendingJudgeCanAct
          ? `<div class="guess-actions" style="max-width:460px; margin:16px auto 0;">
               <button type="button" class="btn btn-primary" data-action="judge-accept" data-testid="judge-accept-btn">
                 ✓ Count It! (Close / Typo)
               </button>
               <button type="button" class="btn btn-danger" data-action="judge-reject" data-testid="judge-reject-btn">
                 ✕ Nope, It's a Miss
               </button>
             </div>`
          : `<p class="helper-note">Waiting for ${escapeHtml(snap.reviewerName || 'the reviewer')} to confirm…</p>`
      }
    </section>
  `;
}

function renderResolutionPhase(snap: ClientSnapshot): string {
  const outcome = snap.outcome || 'pass';
  let title = 'Card Resolved';
  let subtitle = '';
  if (outcome === 'correct') {
    title = snap.oneClueSave ? '🌟 One-Clue Save! Nailed It!' : '🎉 Nailed It! +1 Card Banked';
    subtitle = `${snap.guesserName || 'Guesser'} guessed “${snap.submittedGuess || snap.mysteryWord}”.`;
  } else if (outcome === 'pass') {
    title = '🛡️ Passed Safely';
    subtitle = 'Smart caution — only this card was discarded.';
  } else if (outcome === 'all_clashed') {
    title = '💥 Total Mind-Meld Wipeout!';
    subtitle = 'Every clue clashed! Only this card is discarded — laugh it off and deal the next one.';
  } else {
    title =
      snap.cardsBurned >= 2
        ? '😬 Missed! Extra Card Burned'
        : '😬 Missed! Card Discarded';
    subtitle = `${snap.guesserName || 'Guesser'} guessed “${snap.submittedGuess || '—'}”.`;
  }

  const surviving = snap.allCluesRevealed.filter((c) => c.status === 'valid');
  const clashed = snap.allCluesRevealed.filter((c) => c.status === 'clash');
  const invalid = snap.allCluesRevealed.filter((c) => c.status === 'invalid');

  // Group clashed clues by match key so multiple pairs scan effortlessly
  const clashGroupsMap = new Map<string, ClueEntryPublic[]>();
  for (const c of clashed) {
    const key = (c.clashGroupKey || c.text.trim().toLowerCase()).toUpperCase();
    const list = clashGroupsMap.get(key) ?? [];
    list.push(c);
    clashGroupsMap.set(key, list);
  }
  const clashGroups = Array.from(clashGroupsMap.entries());

  return `
    <section class="paper-card">
      <div class="outcome-banner ${outcome}">
        <h2 style="font-size:1.65rem;">${escapeHtml(title)}</h2>
        <p style="margin:6px 0 0; font-weight:600;">${escapeHtml(subtitle)}</p>
      </div>

      <div class="mystery-box">
        <div class="field-label" style="margin:0;">The Mystery Word Was</div>
        <div class="mystery-word-text">${escapeHtml(snap.mysteryWord || '')}</div>
      </div>

      ${
        clashGroups.length > 0 || invalid.length > 0
          ? `<div style="margin-top:16px;">
               <span class="eyebrow" style="color:var(--crimson);">The Punchline · Clashed &amp; Erased Clues (${clashed.length + invalid.length})</span>
               ${clashGroups
                 .map(([groupKey, items]) => {
                   const labelWord = items[0]?.text?.toUpperCase() || groupKey;
                   return `
                     <div class="clash-group-box">
                       <div class="clash-group-header">
                         <span>✕ Matched: “${escapeHtml(labelWord)}” ×${items.length}</span>
                         <span>Erased</span>
                       </div>
                       <div class="easel-grid">
                         ${items.map((c) => renderEaselCard(c, true)).join('')}
                       </div>
                     </div>
                   `;
                 })
                 .join('')}
               ${
                 invalid.length > 0
                   ? `<div class="clash-group-box">
                        <div class="clash-group-header">
                          <span>Invalid Clues ×${invalid.length}</span>
                          <span>Removed</span>
                        </div>
                        <div class="easel-grid">
                          ${invalid.map((c) => renderEaselCard(c, true)).join('')}
                        </div>
                      </div>`
                   : ''
               }
             </div>`
          : ''
      }

      ${
        surviving.length > 0
          ? `<div style="margin-top:14px;">
               <span class="eyebrow eyebrow-dark">Surviving Clues (${surviving.length})</span>
               <div class="easel-grid">
                 ${surviving.map((c) => renderEaselCard(c, false)).join('')}
               </div>
             </div>`
          : ''
      }

      <div style="margin-top:18px;">
        ${
          snap.canAdvance
            ? `<button type="button" class="btn btn-primary btn-block" data-action="next-round" data-testid="next-round-btn">
                 ${snap.cardsLeft <= 0 && snap.settings.sessionMode !== 'endless' ? 'See Final Score & Highlights →' : 'Next Card →'}
               </button>`
            : `<p class="helper-note" style="text-align:center;">Waiting for Host or Guesser to deal the next card…</p>`
        }
      </div>
    </section>
  `;
}

function renderGameOverPhase(snap: ClientSnapshot): string {
  const isEndless = snap.settings.sessionMode === 'endless';
  return `
    <section class="paper-card">
      <div style="text-align:center;">
        <span class="eyebrow eyebrow-dark">Match Complete</span>
        <h2 style="font-size:clamp(1.9rem, 5vw, 2.6rem); margin-top:4px;">
          ${escapeHtml(snap.rankTitle || 'Great Game!')}
        </h2>
        <p class="helper-note" style="margin:6px auto 0; max-width:48ch; font-size:1rem;">
          ${escapeHtml(snap.rankSubtitle || '')}
        </p>

        <div class="mystery-box" style="max-width:340px; margin:18px auto;">
          <div class="field-label" style="margin:0;">Final Co-op Score</div>
          <div class="mystery-word-text" style="color:var(--jade);">
            ${snap.score}${isEndless ? ' Words' : ` / ${snap.deckStartSize}`}
          </div>
          ${
            snap.roomBest
              ? `<div class="helper-note">Room Best: <strong>${snap.roomBest.bestScore}${isEndless ? '' : `/${snap.roomBest.deckSize}`}</strong></div>`
              : ''
          }
        </div>
      </div>

      ${
        snap.highlights.length > 0
          ? `<div style="margin-top:20px;">
               <span class="eyebrow eyebrow-dark">Best Moments From This Table</span>
               <div class="highlights-grid">
                 ${snap.highlights
                   .map(
                     (h) => `
                     <div class="highlight-card">
                       <span class="seat-badge" style="background:var(--jade-soft); color:var(--jade);">${escapeHtml(h.badge)}</span>
                       <h3 style="font-size:1.2rem; margin-top:8px;">${escapeHtml(h.word)}</h3>
                       <p class="helper-note" style="margin:4px 0 0;">${escapeHtml(h.detail)}</p>
                     </div>
                   `
                   )
                   .join('')}
               </div>
             </div>`
          : ''
      }

      ${
        snap.superlatives.length > 0
          ? `<div style="margin-top:18px;">
               <span class="eyebrow eyebrow-dark">Table Awards</span>
               <div class="highlights-grid">
                 ${snap.superlatives
                   .map(
                     (sup) => `
                     <div class="highlight-card">
                       <div class="field-label" style="margin:0;">${escapeHtml(sup.title)}</div>
                       <h3 style="font-size:1.15rem; margin-top:4px;">${escapeHtml(sup.winner)}</h3>
                       <p class="helper-note" style="margin:4px 0 0;">${escapeHtml(sup.detail)}</p>
                     </div>
                   `
                   )
                   .join('')}
               </div>
             </div>`
          : ''
      }

      <div class="home-actions" style="justify-content:center; margin-top:24px;">
        <button type="button" class="btn btn-primary" data-action="play-again" data-testid="play-again-btn">
          ↻ Play Again (Same Room)
        </button>
        ${
          snap.isHost
            ? `<button type="button" class="btn btn-secondary" data-action="return-lobby">
                 Back to Lobby Settings
               </button>`
            : ''
        }
      </div>
    </section>
  `;
}

function renderRoom(snap: ClientSnapshot): string {
  if (snap.phase === 'lobby') {
    return renderLobby(snap);
  }
  let body = '';
  switch (snap.phase) {
    case 'writing':
      body = renderWritingPhase(snap);
      break;
    case 'review':
      body = renderReviewPhase(snap);
      break;
    case 'guessing':
      body = renderGuessingPhase(snap);
      break;
    case 'judging':
      body = renderJudgingPhase(snap);
      break;
    case 'resolution':
      body = renderResolutionPhase(snap);
      break;
    case 'gameover':
      body = renderGameOverPhase(snap);
      break;
  }

  return `
    <main class="stage">
      ${renderHud(snap)}
      ${body}
    </main>
  `;
}

function renderRulesModal(): string {
  if (!state.showRulesModal) return '';
  return `
    <div class="modal-backdrop" data-action="close-modals" role="dialog" aria-modal="true" aria-label="How to Play Just One">
      <div class="modal-box" data-stop-prop="true">
        <div class="row-between">
          <h2 style="font-size:1.55rem;">How to Play Just One</h2>
          <button type="button" class="btn btn-secondary btn-sm" data-action="close-modals">Close</button>
        </div>
        <ol style="padding-left:20px; line-height:1.6; color:var(--ink-dark); margin:14px 0;">
          <li><strong>One Guesser, Everyone Else Writes:</strong> Each round, one teammate is the Guesser. Everyone else secretly writes a <strong>single-word clue</strong> for the mystery word.</li>
          <li><strong>Matching Clues Vanish!</strong> Before the Guesser sees the easels, any identical or same-root clues collide and are wiped away.</li>
          <li><strong>One Shot or Pass:</strong> The Guesser sees only the surviving clues and makes <strong>one guess</strong>—or plays it safe by choosing <strong>Pass</strong>.</li>
          <li><strong>Classic Scoring:</strong> Correct guess banks <strong>+1 card</strong>. Passing discards this card. A wrong guess discards this card <strong>plus burns the next card</strong> (or 1 banked card on the final card). Cozy mode disables the extra burn.</li>
          <li><strong>Small Groups (3–4 Players):</strong> Every clue-giver writes <strong>2 clues</strong> per round so the table stays lively!</li>
        </ol>
      </div>
    </div>
  `;
}

function renderQrModal(): string {
  if (!state.showQrModal || !state.snapshot) return '';
  const code = state.snapshot.roomCode;
  const qrSvg = state.qrSvgByRoom[code] || '';
  return `
    <div class="modal-backdrop" data-action="close-modals" role="dialog" aria-modal="true" aria-label="Room Invite QR">
      <div class="modal-box" data-stop-prop="true" style="text-align:center;">
        <div class="row-between" style="margin-bottom:12px;">
          <h2 style="font-size:1.45rem;">Invite to Room ${escapeHtml(code)}</h2>
          <button type="button" class="btn btn-secondary btn-sm" data-action="close-modals">Close</button>
        </div>
        <div class="qr-card">
          <div class="room-code-big">${escapeHtml(code)}</div>
          <div class="qr-frame">${qrSvg}</div>
          <p class="helper-note" style="margin:0;">Latecomers join automatically at the start of the next card!</p>
          <button type="button" class="btn btn-primary btn-block" data-action="copy-invite">📋 Copy Invite Link</button>
        </div>
      </div>
    </div>
  `;
}

function render(): void {
  // Preserve focused input & cursor position across live WebSocket updates
  const activeEl = document.activeElement as HTMLInputElement | null;
  const activeFieldId = activeEl?.getAttribute?.('data-field-id') || null;
  const selStart = activeEl && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
  const selEnd = activeEl && typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;

  const mainHtml = state.screen === 'room' && state.snapshot ? renderRoom(state.snapshot) : renderHome();

  appEl.innerHTML = `
    ${renderTopbar()}
    ${mainHtml}
    ${renderRulesModal()}
    ${renderQrModal()}
    ${state.toastMsg ? `<div class="toast" role="status" aria-live="polite">${escapeHtml(state.toastMsg)}</div>` : ''}
  `;

  if (activeFieldId) {
    const restored = appEl.querySelector<HTMLInputElement>(`[data-field-id="${activeFieldId}"]`);
    if (restored && !restored.disabled) {
      restored.focus();
      if (selStart !== null && selEnd !== null) {
        try {
          restored.setSelectionRange(selStart, selEnd);
        } catch {
          // ignore
        }
      }
    }
  }
}

/* ================= DELEGATED EVENT LISTENERS ================= */

appEl.addEventListener('input', (e) => {
  const target = e.target as HTMLInputElement;
  if (!target) return;
  const fid = target.getAttribute('data-field-id');
  if (!fid) return;

  if (fid === 'join-code-input') {
    state.joinCodeDraft = target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    target.value = state.joinCodeDraft;
  } else if (fid === 'player-name-input') {
    state.joinNameDraft = target.value;
  } else if (fid === 'lobby-name-input') {
    state.lobbyNameDraft = target.value;
    state.lobbyNameDirty = true;
  } else if (fid === 'custom-word-input') {
    state.customWordDraft = target.value;
  } else if (fid === 'guess-input') {
    state.guessDraft = target.value;
  } else if (fid.startsWith('clue-input-')) {
    const idx = Number(fid.replace('clue-input-', ''));
    state.clueDrafts[idx] = target.value;
    if (state.clueErrors[idx]) {
      delete state.clueErrors[idx];
    }
  }
});

appEl.addEventListener('toggle', (e) => {
  const el = e.target as HTMLDetailsElement;
  if (el?.getAttribute('data-details') === 'lobby-options') {
    state.lobbyOptionsOpen = el.open;
  }
}, true);

appEl.addEventListener('submit', (e) => {
  const form = e.target as HTMLFormElement;
  const formKind = form.getAttribute('data-form');
  if (!formKind) return;
  e.preventDefault();

  if (formKind === 'join-room') {
    handleJoinRoom();
    return;
  }

  const snap = state.snapshot;
  if (!snap) return;

  if (formKind === 'custom-word') {
    const w = state.customWordDraft.trim();
    if (!w) return;
    audio.playClick();
    send({ type: 'add_custom_word', word: w });
    state.customWordDraft = '';
    render();
    return;
  }

  if (formKind === 'submit-clues') {
    state.clueErrors = {};
    const clues = Array.from({ length: snap.slotsPerClueGiver }, (_, slotIndex) => ({
      slotIndex,
      text: (state.clueDrafts[slotIndex] || '').trim(),
      skipped: Boolean(state.clueSkipped[slotIndex]),
    }));

    // Client-side nudge if every slot is blank & not explicitly skipped
    const anyTypedOrSkipped = clues.some((c) => c.text.length > 0 || c.skipped);
    if (!anyTypedOrSkipped) {
      state.clueErrors[0] = 'Type a single-word clue or tap Skip slot.';
      render();
      return;
    }

    audio.playClueLock();
    send({ type: 'submit_clues', roundId: snap.roundId, clues });
    return;
  }

  if (formKind === 'submit-guess') {
    const g = state.guessDraft.trim();
    if (!g) {
      showToast('Type your guess or tap Pass Card.');
      return;
    }
    audio.playClick();
    send({ type: 'submit_guess', roundId: snap.roundId, guess: g });
  }
});

appEl.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (target.closest('[data-stop-prop="true"]') && !target.closest('[data-action]')) {
    return;
  }
  const btn = target.closest<HTMLElement>('[data-action]');
  if (!btn) return;
  const action = btn.getAttribute('data-action');

  if (action === 'close-modals') {
    state.showRulesModal = false;
    state.showQrModal = false;
    render();
    return;
  }

  if (action === 'open-rules') {
    audio.playClick();
    state.showRulesModal = true;
    render();
    return;
  }

  if (action === 'open-qr-modal') {
    audio.playClick();
    state.showQrModal = true;
    render();
    return;
  }

  if (action === 'toggle-mute') {
    audio.toggleMute();
    render();
    return;
  }

  if (action === 'go-home') {
    if (state.screen === 'room') {
      leaveRoom(true);
    }
    return;
  }

  if (action === 'leave-room') {
    audio.playClick();
    leaveRoom(true);
    return;
  }

  if (action === 'host-game') {
    handleHostGame();
    return;
  }

  if (action === 'focus-join') {
    audio.playClick();
    const input = appEl.querySelector<HTMLInputElement>('[data-testid="join-code-input"]');
    input?.focus();
    input?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }

  const snap = state.snapshot;
  if (!snap) return;

  if (action === 'copy-invite' || action === 'copy-tv-link') {
    audio.playClick();
    const link = getInviteUrl(snap.roomCode, action === 'copy-tv-link');
    navigator.clipboard
      ?.writeText(link)
      .then(() => showToast(action === 'copy-tv-link' ? 'Big-Screen TV link copied!' : 'Invite link copied!'))
      .catch(() => showToast(`Share: ${link}`));
    return;
  }

  if (action === 'save-profile') {
    const clean = state.lobbyNameDraft.trim();
    if (!clean) return;
    audio.playClick();
    saveName(clean);
    state.lobbyNameDirty = false;
    send({ type: 'update_name', name: clean });
    showToast('Name updated!');
    return;
  }

  if (action === 'pick-color') {
    const hex = btn.getAttribute('data-color');
    if (!hex) return;
    audio.playClick();
    send({ type: 'update_name', name: state.lobbyNameDraft.trim() || 'Player', colorHex: hex });
    return;
  }

  if (action === 'set-mode') {
    const mode = btn.getAttribute('data-mode') as ClientSnapshot['settings']['sessionMode'];
    audio.playClick();
    send({ type: 'update_settings', settings: { sessionMode: mode } });
    return;
  }

  if (action === 'set-ruleset') {
    const ruleset = btn.getAttribute('data-ruleset') as ClientSnapshot['settings']['ruleset'];
    audio.playClick();
    send({ type: 'update_settings', settings: { ruleset } });
    return;
  }

  if (action === 'set-twists') {
    const on = btn.getAttribute('data-value') === 'true';
    audio.playClick();
    send({ type: 'update_settings', settings: { spicyTwists: on } });
    return;
  }

  if (action === 'set-host-plays') {
    const hostPlays = btn.getAttribute('data-value') === 'true';
    audio.playClick();
    send({ type: 'update_settings', settings: { hostPlays } });
    return;
  }

  if (action === 'toggle-pack') {
    const pid = btn.getAttribute('data-pack') as PackId;
    const current = snap.settings.packs;
    const next = current.includes(pid) ? current.filter((p) => p !== pid) : [...current, pid];
    if (next.length === 0) {
      showToast('Keep at least one word pack selected.');
      return;
    }
    audio.playClick();
    send({ type: 'update_settings', settings: { packs: next } });
    return;
  }

  if (action === 'toggle-lock') {
    audio.playClick();
    send({ type: 'toggle_room_lock' });
    return;
  }

  if (action === 'add-bot') {
    audio.playClick();
    send({ type: 'add_bot' });
    return;
  }

  if (action === 'remove-bot') {
    const seatId = btn.getAttribute('data-seat-id');
    if (seatId) {
      audio.playClick();
      send({ type: 'remove_bot', seatId });
    }
    return;
  }

  if (action === 'kick-seat') {
    const seatId = btn.getAttribute('data-seat-id');
    if (seatId) {
      audio.playClick();
      send({ type: 'kick_seat', seatId });
    }
    return;
  }

  if (action === 'start-game') {
    audio.playClick();
    send({ type: 'start_game' });
    return;
  }

  if (action === 'swap-word') {
    audio.playCardFlip();
    send({ type: 'swap_word', roundId: snap.roundId });
    return;
  }

  if (action === 'toggle-skip-slot') {
    const slot = Number(btn.getAttribute('data-slot'));
    state.clueSkipped[slot] = !state.clueSkipped[slot];
    if (state.clueSkipped[slot]) {
      state.clueDrafts[slot] = '';
      delete state.clueErrors[slot];
    }
    render();
    return;
  }

  if (action === 'close-writing') {
    audio.playClick();
    send({ type: 'close_writing', roundId: snap.roundId });
    return;
  }

  if (action === 'set-clue-status') {
    const clueId = btn.getAttribute('data-clue-id');
    const status = btn.getAttribute('data-status') as ClueEntryPublic['status'];
    if (clueId && status) {
      audio.playClick();
      send({ type: 'set_clue_status', roundId: snap.roundId, clueId, status });
    }
    return;
  }

  if (action === 'approve-review') {
    audio.playClick();
    send({ type: 'approve_review', roundId: snap.roundId });
    return;
  }

  if (action === 'pass-guess') {
    audio.playClick();
    send({ type: 'pass_guess', roundId: snap.roundId });
    return;
  }

  if (action === 'judge-accept') {
    audio.playClick();
    send({ type: 'judge_guess', roundId: snap.roundId, accepted: true });
    return;
  }

  if (action === 'judge-reject') {
    audio.playClick();
    send({ type: 'judge_guess', roundId: snap.roundId, accepted: false });
    return;
  }

  if (action === 'next-round') {
    audio.playClick();
    send({ type: 'next_round', roundId: snap.roundId });
    return;
  }

  if (action === 'play-again') {
    audio.playClick();
    send({ type: 'play_again' });
    return;
  }

  if (action === 'return-lobby') {
    audio.playClick();
    send({ type: 'return_lobby' });
  }
});

/* ================= BOOTSTRAP ================= */

function bootstrap(): void {
  const params = new URLSearchParams(window.location.search);
  const urlRoom = (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  const urlTv = params.get('tv') === '1';

  const saved = loadSession();

  if (urlRoom && urlTv) {
    connectToRoom({ roomCode: urlRoom, isTv: true });
    render();
    return;
  }

  if (urlRoom) {
    state.joinCodeDraft = urlRoom;
    // Auto-reconnect seamlessly if this tab already holds a seat token for this exact room
    if (saved && saved.roomCode === urlRoom) {
      connectToRoom({
        roomCode: saved.roomCode,
        seatId: saved.seatId,
        token: saved.token,
        isTv: saved.isTv,
      });
    }
    render();
    return;
  }

  if (saved && saved.roomCode) {
    // Verify room still exists silently before rejoining
    fetch(`/api/rooms/${saved.roomCode}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        if (info && (info as { exists?: boolean }).exists) {
          connectToRoom({
            roomCode: saved.roomCode,
            seatId: saved.seatId,
            token: saved.token,
            isTv: saved.isTv,
          });
        } else {
          saveSession(null);
        }
      })
      .catch(() => {});
  }

  render();
}

bootstrap();
