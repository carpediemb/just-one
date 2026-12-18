import { DurableObject } from 'cloudflare:workers';
import {
  evaluateClueCollisions,
  isExactGuessMatch,
  normalizeWord,
  validateClueDraft,
} from './shared/collision';
import {
  MARKER_COLORS,
  type ClientMessage,
  type ClientSnapshot,
  type ClueEntryPublic,
  type ClueStatus,
  type GamePhase,
  type MaskedAuthorStatus,
  type PackId,
  type RoomBestRecord,
  type RoomSettings,
  type RoundHighlight,
  type RoundOutcome,
  type SeatPublic,
  type ServerMessage,
  type TeamSuperlative,
  type TwistCard,
} from './shared/types';
import { SPICY_TWISTS, UNIQUE_WORD_BANK, type WordItem } from './shared/words';

interface InternalSeat extends SeatPublic {
  token: string;
  joinedAt: number;
  hasGuessedCount: number;
  correctGuesses: number;
  survivingCluesOnWins: number;
}

interface InternalClue extends ClueEntryPublic {
  skipped?: boolean;
}

interface InternalCustomWord {
  word: string;
  addedBySeatId: string;
}

interface RoomState {
  roomCode: string;
  createdAt: number;
  phase: GamePhase;
  roomLocked: boolean;
  settings: RoomSettings;
  seats: InternalSeat[];
  customWords: InternalCustomWord[];
  usedWords: string[];

  // Match progress
  roundId: number;
  roundNumber: number;
  deckStartSize: number;
  cardsLeft: number;
  score: number;
  streak: number;
  bestStreak: number;
  strikes: number;
  wordSwapUsed: boolean;
  guesserRotationIndex: number;
  roomBests: Record<string, RoomBestRecord>;

  // Active round
  guesserId: string | null;
  reviewerId: string | null;
  slotsPerClueGiver: number;
  currentWord: WordItem | null;
  twist: TwistCard | null;
  writingStartedAt: number | null;
  submittedClues: InternalClue[];
  submittedSeats: Record<string, boolean>;
  submittedGuess: string | null;
  outcome: RoundOutcome | null;
  cardsBurned: number;
  oneClueSave: boolean;

  // Match history for recap
  highlights: RoundHighlight[];
  clashPairCounts: Record<string, number>;
}

interface SocketAttachment {
  seatId: string | null;
  isTv: boolean;
  isHostToken: boolean;
  token: string;
}

const BOT_NAMES = ['Pip', 'Milo', 'Zoe', 'Bram', 'Nora'];

function randomId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function sanitizeDisplayName(raw: string, fallback = 'Player'): string {
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 18);
  return cleaned || fallback;
}

function defaultRoomState(roomCode: string): RoomState {
  return {
    roomCode,
    createdAt: Date.now(),
    phase: 'lobby',
    roomLocked: false,
    settings: {
      sessionMode: 'classic13',
      ruleset: 'classic',
      packs: ['classics', 'popculture', 'foodplaces', 'clever'],
      spicyTwists: false,
      hostPlays: true,
    },
    seats: [],
    customWords: [],
    usedWords: [],
    roundId: 0,
    roundNumber: 0,
    deckStartSize: 13,
    cardsLeft: 13,
    score: 0,
    streak: 0,
    bestStreak: 0,
    strikes: 0,
    wordSwapUsed: false,
    guesserRotationIndex: 0,
    roomBests: {},
    guesserId: null,
    reviewerId: null,
    slotsPerClueGiver: 1,
    currentWord: null,
    twist: null,
    writingStartedAt: null,
    submittedClues: [],
    submittedSeats: {},
    submittedGuess: null,
    outcome: null,
    cardsBurned: 0,
    oneClueSave: false,
    highlights: [],
    clashPairCounts: {},
  };
}

export class GameRoom extends DurableObject {
  private room: RoomState | null = null;

  private async ensureLoaded(codeHint?: string): Promise<RoomState> {
    if (this.room) return this.room;
    const stored = await this.ctx.storage.get<RoomState>('room');
    if (stored) {
      this.room = stored;
      this.syncConnectedFlags();
      return this.room;
    }
    this.room = defaultRoomState(codeHint || 'ROOM');
    return this.room;
  }

  private async save(): Promise<void> {
    if (!this.room) return;
    await this.ctx.storage.put('room', this.room);
  }

  private syncConnectedFlags(): void {
    if (!this.room) return;
    const liveSeatIds = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.seatId) liveSeatIds.add(att.seatId);
    }
    for (const seat of this.room.seats) {
      seat.connected = seat.isBot ? true : liveSeatIds.has(seat.id);
    }
  }

  private nextColor(): { hex: string; softBg: string } {
    const used = new Set((this.room?.seats ?? []).map((s) => s.colorHex));
    const pick = MARKER_COLORS.find((c) => !used.has(c.hex)) ?? MARKER_COLORS[(this.room?.seats.length ?? 0) % MARKER_COLORS.length];
    return { hex: pick.hex, softBg: pick.softBg };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const codeHint = (url.searchParams.get('code') || 'ROOM').toUpperCase();

    // REST: initialize room
    if (request.method === 'POST' && url.pathname.endsWith('/init')) {
      const existing = await this.ctx.storage.get<RoomState>('room');
      if (existing) {
        return Response.json({ exists: true, roomCode: existing.roomCode }, { status: 409 });
      }
      const body = (await request.json().catch(() => ({}))) as { hostName?: string; hostPlays?: boolean };
      const room = defaultRoomState(codeHint);
      if (typeof body.hostPlays === 'boolean') {
        room.settings.hostPlays = body.hostPlays;
      }
      const hostSeatId = randomId('seat');
      const hostToken = randomId('tok');
      const color = MARKER_COLORS[0];
      room.seats.push({
        id: hostSeatId,
        name: sanitizeDisplayName(body.hostName || 'Host', 'Host'),
        colorHex: color.hex,
        colorSoftBg: color.softBg,
        isHost: true,
        isBot: false,
        connected: false,
        waitingForNextRound: false,
        token: hostToken,
        joinedAt: Date.now(),
        hasGuessedCount: 0,
        correctGuesses: 0,
        survivingCluesOnWins: 0,
      });
      this.room = room;
      await this.save();
      return Response.json({
        roomCode: room.roomCode,
        seatId: hostSeatId,
        token: hostToken,
      });
    }

    // REST: room status check (zero spoilers!)
    if (request.method === 'GET' && url.pathname.endsWith('/info')) {
      const stored = await this.ctx.storage.get<RoomState>('room');
      if (!stored) {
        return Response.json({ exists: false }, { status: 404 });
      }
      this.room = stored;
      this.syncConnectedFlags();
      return Response.json({
        exists: true,
        roomCode: stored.roomCode,
        phase: stored.phase,
        roomLocked: stored.roomLocked,
        playerCount: stored.seats.filter((s) => !s.isBot && (stored.settings.hostPlays || !s.isHost)).length,
      });
    }

    // WebSocket upgrade
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const stored = await this.ctx.storage.get<RoomState>('room');
      if (!stored) {
        return new Response('Room not found', { status: 404 });
      }
      this.room = stored;
      this.syncConnectedFlags();

      const isTv = url.searchParams.get('tv') === '1';
      const tokenParam = (url.searchParams.get('token') || '').trim();
      const seatIdParam = (url.searchParams.get('seatId') || '').trim();
      const nameParam = sanitizeDisplayName(url.searchParams.get('name') || '', 'Player');

      let attachedSeat: InternalSeat | null = null;
      let isHostToken = false;

      if (!isTv) {
        // Reconnect existing seat by token
        if (tokenParam) {
          const found = this.room.seats.find(
            (s) => !s.isBot && s.token === tokenParam && (!seatIdParam || s.id === seatIdParam)
          );
          if (found) {
            attachedSeat = found;
            isHostToken = found.isHost;
          }
        }

        // New player joining
        if (!attachedSeat) {
          if (this.room.roomLocked) {
            return new Response('Room is locked by host', { status: 403 });
          }
          const humanCount = this.room.seats.filter((s) => !s.isBot).length;
          if (humanCount >= 10) {
            return new Response('Room is full (max 10 players)', { status: 403 });
          }
          const color = this.nextColor();
          const newSeat: InternalSeat = {
            id: randomId('seat'),
            name: nameParam,
            colorHex: color.hex,
            colorSoftBg: color.softBg,
            isHost: false,
            isBot: false,
            connected: true,
            waitingForNextRound: this.room.phase !== 'lobby',
            token: randomId('tok'),
            joinedAt: Date.now(),
            hasGuessedCount: 0,
            correctGuesses: 0,
            survivingCluesOnWins: 0,
          };
          this.room.seats.push(newSeat);
          attachedSeat = newSeat;
        } else {
          attachedSeat.connected = true;
        }
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      const attachment: SocketAttachment = {
        seatId: attachedSeat?.id ?? null,
        isTv,
        isHostToken,
        token: attachedSeat?.token ?? '',
      };

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment(attachment);

      // Send seat credentials header via immediate bootstrap message so client persists token in sessionStorage
      await this.save();
      this.syncConnectedFlags();

      // Send immediate identity + snapshot to joining socket, and broadcast updated roster to everyone
      if (attachedSeat) {
        server.send(
          JSON.stringify({
            type: 'identity',
            seatId: attachedSeat.id,
            token: attachedSeat.token,
            roomCode: this.room.roomCode,
          })
        );
      }
      this.broadcastSnapshots();

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    const room = await this.ensureLoaded();
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att) return;

    let msg: ClientMessage;
    try {
      const text = typeof rawMessage === 'string' ? rawMessage : new TextDecoder().decode(rawMessage);
      msg = JSON.parse(text) as ClientMessage;
    } catch {
      this.sendOne(ws, { type: 'error', message: 'Invalid command payload.' });
      return;
    }

    if (msg.type === 'ping') {
      this.sendOne(ws, { type: 'pong' });
      return;
    }

    const seat = att.seatId ? room.seats.find((s) => s.id === att.seatId) ?? null : null;
    const isHost = Boolean(seat?.isHost || att.isHostToken);

    switch (msg.type) {
      case 'update_name': {
        if (!seat) return;
        seat.name = sanitizeDisplayName(msg.name, seat.name);
        if (msg.colorHex) {
          const found = MARKER_COLORS.find((c) => c.hex === msg.colorHex);
          if (found) {
            seat.colorHex = found.hex;
            seat.colorSoftBg = found.softBg;
          }
        }
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'update_settings': {
        if (!isHost || room.phase !== 'lobby') return;
        const s = msg.settings;
        if (s.sessionMode && ['quick7', 'classic13', 'endless'].includes(s.sessionMode)) {
          room.settings.sessionMode = s.sessionMode;
        }
        if (s.ruleset && ['classic', 'cozy'].includes(s.ruleset)) {
          room.settings.ruleset = s.ruleset;
        }
        if (Array.isArray(s.packs) && s.packs.length > 0) {
          const valid = s.packs.filter((p): p is PackId =>
            ['classics', 'popculture', 'foodplaces', 'clever'].includes(p)
          );
          if (valid.length > 0) room.settings.packs = Array.from(new Set(valid));
        }
        if (typeof s.spicyTwists === 'boolean') {
          room.settings.spicyTwists = s.spicyTwists;
        }
        if (typeof s.hostPlays === 'boolean') {
          room.settings.hostPlays = s.hostPlays;
        }
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'toggle_room_lock': {
        if (!isHost) return;
        room.roomLocked = !room.roomLocked;
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'add_bot': {
        if (!isHost || room.phase !== 'lobby') return;
        const bots = room.seats.filter((s) => s.isBot);
        if (bots.length >= 3) {
          this.sendOne(ws, { type: 'toast', message: 'Max 3 AI teammates per room.' });
          return;
        }
        this.addBotSeat(room);
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'remove_bot': {
        if (!isHost || room.phase !== 'lobby') return;
        room.seats = room.seats.filter((s) => !(s.isBot && s.id === msg.seatId));
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'kick_seat': {
        if (!isHost) return;
        const target = room.seats.find((s) => s.id === msg.seatId && !s.isHost);
        if (!target) return;
        room.seats = room.seats.filter((s) => s.id !== msg.seatId);
        // Close kicked sockets
        for (const sock of this.ctx.getWebSockets()) {
          const sa = sock.deserializeAttachment() as SocketAttachment | null;
          if (sa?.seatId === msg.seatId) {
            try {
              sock.close(4001, 'Removed by host');
            } catch {
              // ignore
            }
          }
        }
        this.repairRoundIfSeatLost(room, msg.seatId);
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'add_custom_word': {
        if (!seat || room.phase !== 'lobby') return;
        const cleaned = msg.word.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 24);
        if (cleaned.length < 2 || cleaned.length > 24) {
          this.sendOne(ws, { type: 'error', message: 'Custom word must be 2–24 characters.' });
          return;
        }
        if (room.customWords.length >= 12) {
          this.sendOne(ws, { type: 'error', message: 'Custom word bowl is full (max 12).' });
          return;
        }
        const already = room.customWords.some((c) => normalizeWord(c.word) === normalizeWord(cleaned));
        if (already) {
          this.sendOne(ws, { type: 'toast', message: 'That word is already in the bowl!' });
          return;
        }
        room.customWords.push({ word: cleaned, addedBySeatId: seat.id });
        await this.save();
        this.sendOne(ws, { type: 'toast', message: 'Secret word slipped into the deck!' });
        this.broadcastSnapshots();
        return;
      }

      case 'start_game': {
        if (!isHost || room.phase !== 'lobby') return;
        this.startNewMatch(room);
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'swap_word': {
        if (room.phase !== 'writing' || msg.roundId !== room.roundId) return;
        if (!seat || seat.id === room.guesserId || seat.waitingForNextRound) return;
        if (room.wordSwapUsed) return;
        const humanLocks = room.submittedClues.some((c) => {
          const author = room.seats.find((s) => s.id === c.seatId);
          return author && !author.isBot;
        });
        if (humanLocks) {
          this.sendOne(ws, { type: 'toast', message: 'Word swap is only available before the first clue locks.' });
          return;
        }
        room.wordSwapUsed = true;
        room.currentWord = this.drawNextWord(room);
        room.submittedClues = [];
        room.submittedSeats = {};
        this.populateBotClues(room);
        await this.save();
        this.broadcastToast(`${seat.name} swapped for a fresh word!`);
        this.broadcastSnapshots();
        return;
      }

      case 'submit_clues': {
        if (room.phase !== 'writing' || msg.roundId !== room.roundId) return;
        if (!seat || seat.id === room.guesserId || seat.waitingForNextRound) return;
        if (seat.isHost && !room.settings.hostPlays) return;
        if (!room.currentWord) return;
        if (room.submittedSeats[seat.id]) return; // idempotent

        const expectedSlots = room.slotsPerClueGiver;
        const validated: InternalClue[] = [];

        for (let slotIndex = 0; slotIndex < expectedSlots; slotIndex++) {
          const item = msg.clues.find((c) => c.slotIndex === slotIndex);
          if (!item || item.skipped || !item.text.trim()) {
            continue;
          }
          const check = validateClueDraft(item.text, room.currentWord.word, room.twist);
          if (!check.ok) {
            this.sendOne(ws, { type: 'clue_rejected', slotIndex, message: check.error });
            return;
          }
          validated.push({
            id: randomId('clue'),
            seatId: seat.id,
            authorName: seat.name,
            colorHex: seat.colorHex,
            colorSoftBg: seat.colorSoftBg,
            slotIndex,
            text: check.cleaned,
            status: 'valid',
          });
        }

        // Remove any previous clues from this seat just in case
        room.submittedClues = room.submittedClues.filter((c) => c.seatId !== seat.id);
        room.submittedClues.push(...validated);
        room.submittedSeats[seat.id] = true;

        this.checkAdvanceFromWriting(room);
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'close_writing': {
        if (room.phase !== 'writing' || msg.roundId !== room.roundId) return;
        if (!isHost && seat?.id !== room.reviewerId) return;
        this.transitionToReviewOrGuessing(room);
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'set_clue_status': {
        if (room.phase !== 'review' || msg.roundId !== room.roundId) return;
        if (!this.canActAsReviewer(room, seat, isHost)) return;
        const target = room.submittedClues.find((c) => c.id === msg.clueId);
        if (!target) return;
        if (!['valid', 'clash', 'invalid'].includes(msg.status)) return;
        target.status = msg.status as ClueStatus;
        target.reason =
          msg.status === 'clash'
            ? 'Marked duplicate'
            : msg.status === 'invalid'
              ? 'Marked invalid'
              : undefined;
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'approve_review': {
        if (room.phase !== 'review' || msg.roundId !== room.roundId) return;
        if (!this.canActAsReviewer(room, seat, isHost)) return;
        this.transitionFromReviewToGuessing(room);
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'submit_guess': {
        if (room.phase !== 'guessing' || msg.roundId !== room.roundId) return;
        if (!seat || (seat.id !== room.guesserId && !isHost)) return;
        if (!room.currentWord) return;
        const cleaned = msg.guess.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 48);
        if (!cleaned) {
          this.sendOne(ws, { type: 'error', message: 'Type a guess or tap Pass Card.' });
          return;
        }
        room.submittedGuess = cleaned;

        if (isExactGuessMatch(cleaned, room.currentWord.word, room.currentWord.aliases ?? [])) {
          this.resolveRound(room, 'correct');
        } else {
          // If there is at least one connected human clue-giver to confirm a close call/typo, enter judging
          const humanClueGivers = this.getActiveClueGivers(room).filter((s) => !s.isBot && s.connected);
          if (humanClueGivers.length > 0) {
            room.phase = 'judging';
          } else {
            this.resolveRound(room, 'wrong');
          }
        }
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'pass_guess': {
        if (room.phase !== 'guessing' || msg.roundId !== room.roundId) return;
        if (!seat || (seat.id !== room.guesserId && !isHost)) return;
        room.submittedGuess = null;
        this.resolveRound(room, 'pass');
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'judge_guess': {
        if (room.phase !== 'judging' || msg.roundId !== room.roundId) return;
        if (!this.canActAsReviewer(room, seat, isHost)) return;
        this.resolveRound(room, msg.accepted ? 'correct' : 'wrong');
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'next_round': {
        if (room.phase !== 'resolution' || msg.roundId !== room.roundId) return;
        if (!isHost && seat?.id !== room.guesserId && seat?.id !== room.reviewerId) return;
        if (this.shouldEndGame(room)) {
          this.finalizeGameOver(room);
        } else {
          this.startNextRound(room);
        }
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'play_again': {
        if (!isHost && room.phase !== 'gameover') return;
        if (room.phase !== 'gameover' && room.phase !== 'resolution') return;
        this.startNewMatch(room);
        await this.save();
        this.broadcastSnapshots();
        return;
      }

      case 'return_lobby': {
        if (!isHost) return;
        room.phase = 'lobby';
        for (const s of room.seats) {
          s.waitingForNextRound = false;
        }
        await this.save();
        this.broadcastSnapshots();
        return;
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const room = await this.ensureLoaded();
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    this.syncConnectedFlags();

    if (att?.seatId) {
      // Reassign reviewer immediately if reviewer disconnected during review
      if (room.phase === 'review' && room.reviewerId === att.seatId) {
        room.reviewerId = this.pickReviewerId(room);
      }
      await this.save();
      this.broadcastSnapshots();
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  private addBotSeat(room: RoomState): InternalSeat {
    const existingBotNames = new Set(room.seats.filter((s) => s.isBot).map((s) => s.name));
    const baseName = BOT_NAMES.find((n) => !existingBotNames.has(`${n} (Bot)`)) ?? `Bot ${room.seats.length + 1}`;
    const color = this.nextColor();
    const bot: InternalSeat = {
      id: randomId('bot'),
      name: `${baseName} (Bot)`,
      colorHex: color.hex,
      colorSoftBg: color.softBg,
      isHost: false,
      isBot: true,
      connected: true,
      waitingForNextRound: false,
      token: '',
      joinedAt: Date.now(),
      hasGuessedCount: 0,
      correctGuesses: 0,
      survivingCluesOnWins: 0,
    };
    room.seats.push(bot);
    return bot;
  }

  private getPlayingSeats(room: RoomState): InternalSeat[] {
    return room.seats.filter((s) => {
      if (s.isHost && !room.settings.hostPlays) return false;
      if (s.waitingForNextRound) return false;
      return s.isBot || s.connected;
    });
  }

  private getActiveClueGivers(room: RoomState): InternalSeat[] {
    return this.getPlayingSeats(room).filter((s) => s.id !== room.guesserId);
  }

  private canActAsReviewer(room: RoomState, seat: InternalSeat | null, isHost: boolean): boolean {
    if (!seat) return false;
    if (seat.id === room.guesserId) return false;
    if (seat.id === room.reviewerId) return true;
    // Host can step in as backup reviewer if host is playing as clue-giver OR reviewer disconnected
    const reviewer = room.seats.find((s) => s.id === room.reviewerId);
    if (isHost && (!reviewer || !reviewer.connected || reviewer.isBot)) return true;
    return false;
  }

  private startNewMatch(room: RoomState): void {
    // Activate everyone seated in lobby
    for (const s of room.seats) {
      s.waitingForNextRound = false;
      s.correctGuesses = 0;
      s.survivingCluesOnWins = 0;
    }

    // Ensure at least 3 active seats (auto-add friendly AI bots if 1-2 humans want to jump right in)
    let active = this.getPlayingSeats(room);
    while (active.length < 3) {
      this.addBotSeat(room);
      active = this.getPlayingSeats(room);
    }

    const deckSize =
      room.settings.sessionMode === 'quick7'
        ? 7
        : room.settings.sessionMode === 'classic13'
          ? 13
          : 999;

    room.deckStartSize = deckSize;
    room.cardsLeft = deckSize;
    room.score = 0;
    room.streak = 0;
    room.bestStreak = 0;
    room.strikes = 0;
    room.roundNumber = 0;
    room.wordSwapUsed = false;
    room.highlights = [];
    room.clashPairCounts = {};

    this.startNextRound(room);
  }

  private pickGuesserSeat(room: RoomState): InternalSeat {
    const active = this.getPlayingSeats(room);
    const humans = active.filter((s) => !s.isBot);
    const bots = active.filter((s) => s.isBot);

    if (humans.length >= 2) {
      // Carry fairness across rematches: sort by fewest turns guessed so far, tie-break by rotation order
      const sorted = [...humans].sort((a, b) => a.hasGuessedCount - b.hasGuessedCount);
      const minCount = sorted[0].hasGuessedCount;
      const eligible = humans.filter((h) => h.hasGuessedCount === minCount);
      const chosen = eligible[room.guesserRotationIndex % eligible.length];
      room.guesserRotationIndex += 1;
      chosen.hasGuessedCount += 1;
      return chosen;
    }

    if (humans.length === 1 && bots.length >= 1) {
      // Solo practice mode: alternate so the human guesses on odd rounds AND writes/reviews clues on even rounds!
      if (room.roundNumber % 2 === 1) {
        humans[0].hasGuessedCount += 1;
        return humans[0];
      }
      const chosenBot = bots[room.guesserRotationIndex % bots.length];
      room.guesserRotationIndex += 1;
      return chosenBot;
    }

    const fallback = active[room.guesserRotationIndex % active.length];
    room.guesserRotationIndex += 1;
    return fallback;
  }

  private pickReviewerId(room: RoomState): string | null {
    const humanClueGivers = this.getActiveClueGivers(room).filter((s) => !s.isBot && s.connected);
    if (humanClueGivers.length === 0) return null;
    const idx = room.roundNumber % humanClueGivers.length;
    return humanClueGivers[idx].id;
  }

  private drawNextWord(room: RoomState): WordItem {
    // 25% chance to draw a secret custom word from the lobby bowl if any remain
    if (room.customWords.length > 0 && (Math.random() < 0.35 || room.roundNumber === 1)) {
      const idx = Math.floor(Math.random() * room.customWords.length);
      const [custom] = room.customWords.splice(idx, 1);
      return {
        word: custom.word,
        pack: 'classics',
        botClues: ['Unique', 'Secret', 'Special', 'Classic', 'Table', 'Bonus', 'Spark'],
      };
    }

    const usedSet = new Set(room.usedWords.map((w) => w.toLowerCase()));
    const selectedPacks = new Set(room.settings.packs);
    let pool = UNIQUE_WORD_BANK.filter((w) => selectedPacks.has(w.pack) && !usedSet.has(w.word.toLowerCase()));
    if (pool.length === 0) {
      // Reset used pool cleanly if all words exhausted
      room.usedWords = [];
      pool = UNIQUE_WORD_BANK.filter((w) => selectedPacks.has(w.pack));
    }
    if (pool.length === 0) {
      pool = UNIQUE_WORD_BANK;
    }
    const chosen = pool[Math.floor(Math.random() * pool.length)];
    room.usedWords.push(chosen.word);
    return chosen;
  }

  private startNextRound(room: RoomState): void {
    // Admit any late joiners at round boundary
    for (const s of room.seats) {
      if (s.connected) s.waitingForNextRound = false;
    }

    room.roundId += 1;
    room.roundNumber += 1;
    room.phase = 'writing';
    room.writingStartedAt = Date.now();
    room.submittedClues = [];
    room.submittedSeats = {};
    room.submittedGuess = null;
    room.outcome = null;
    room.cardsBurned = 0;
    room.oneClueSave = false;

    const active = this.getPlayingSeats(room);
    // 2026 official small-group rule: 3 or 4 total players -> 2 clues per clue-giver
    room.slotsPerClueGiver = active.length <= 4 ? 2 : 1;

    const guesser = this.pickGuesserSeat(room);
    room.guesserId = guesser.id;
    room.reviewerId = this.pickReviewerId(room);
    room.currentWord = this.drawNextWord(room);

    // Optional Spicy Twist (~35% chance when enabled, never on Round 1 so onboarding is always pure)
    if (room.settings.spicyTwists && room.roundNumber > 1 && Math.random() < 0.35) {
      room.twist = SPICY_TWISTS[Math.floor(Math.random() * SPICY_TWISTS.length)];
    } else {
      room.twist = null;
    }

    // Bots submit their clues immediately (weighted toward realistic occasional clashes!)
    this.populateBotClues(room);
    this.checkAdvanceFromWriting(room);
  }

  private populateBotClues(room: RoomState): void {
    if (!room.currentWord) return;
    const botClueGivers = this.getActiveClueGivers(room).filter((s) => s.isBot);
    const pool = room.currentWord.botClues.filter((c) => validateClueDraft(c, room.currentWord!.word, room.twist).ok);
    const fallbackPool = ['Classic', 'Bright', 'Round', 'Quick', 'Warm', 'Wild', 'Bold'].filter(
      (c) => validateClueDraft(c, room.currentWord!.word, room.twist).ok
    );
    const usable = pool.length >= 2 ? pool : [...pool, ...fallbackPool];

    for (const bot of botClueGivers) {
      const usedBySelf = new Set<string>();
      for (let slot = 0; slot < room.slotsPerClueGiver; slot++) {
        // Weighted pick: top 2 clues slightly more popular so bots occasionally mind-meld clash just like real friends!
        const candidates = usable.filter((w) => !usedBySelf.has(w.toLowerCase()));
        if (candidates.length === 0) continue;
        const pickIndex =
          Math.random() < 0.45
            ? Math.floor(Math.random() * Math.min(2, candidates.length))
            : Math.floor(Math.random() * candidates.length);
        const chosen = candidates[pickIndex];
        usedBySelf.add(chosen.toLowerCase());
        room.submittedClues.push({
          id: randomId('clue'),
          seatId: bot.id,
          authorName: bot.name,
          colorHex: bot.colorHex,
          colorSoftBg: bot.colorSoftBg,
          slotIndex: slot,
          text: chosen,
          status: 'valid',
        });
      }
      room.submittedSeats[bot.id] = true;
    }
  }

  private checkAdvanceFromWriting(room: RoomState): void {
    const clueGivers = this.getActiveClueGivers(room);
    const allDone = clueGivers.every((cg) => Boolean(room.submittedSeats[cg.id]));
    if (allDone) {
      this.transitionToReviewOrGuessing(room);
    }
  }

  private transitionToReviewOrGuessing(room: RoomState): void {
    room.submittedClues = evaluateClueCollisions(room.submittedClues);
    const humanClueGivers = this.getActiveClueGivers(room).filter((s) => !s.isBot && s.connected);
    if (humanClueGivers.length === 0) {
      // Solo round where all clue-givers are bots: auto-cancel flagged family clashes too and reveal immediately to Human Guesser!
      room.submittedClues = room.submittedClues.map((c) =>
        c.status === 'flagged' ? { ...c, status: 'clash', reason: 'Same word family' } : c
      );
      this.transitionFromReviewToGuessing(room);
      return;
    }

    if (!room.reviewerId || !humanClueGivers.some((h) => h.id === room.reviewerId)) {
      room.reviewerId = humanClueGivers[0].id;
    }
    room.phase = 'review';
  }

  private transitionFromReviewToGuessing(room: RoomState): void {
    // Any remaining unreviewed 'flagged' clues default to valid unless reviewer marked clash
    room.submittedClues = room.submittedClues.map((c) =>
      c.status === 'flagged' ? { ...c, status: 'valid', reason: undefined } : c
    );

    // Record clash pairs for end-of-game Telepathy Twins superlative
    const clashGroups = new Map<string, InternalClue[]>();
    for (const c of room.submittedClues) {
      if (c.status === 'clash') {
        const key = c.clashGroupKey || normalizeWord(c.text);
        const list = clashGroups.get(key) ?? [];
        list.push(c);
        clashGroups.set(key, list);
      }
    }
    for (const group of clashGroups.values()) {
      const uniqueNames = Array.from(new Set(group.map((g) => g.authorName))).sort();
      for (let i = 0; i < uniqueNames.length; i++) {
        for (let j = i + 1; j < uniqueNames.length; j++) {
          const pairKey = `${uniqueNames[i]} & ${uniqueNames[j]}`;
          room.clashPairCounts[pairKey] = (room.clashPairCounts[pairKey] ?? 0) + 1;
        }
      }
    }

    const surviving = room.submittedClues.filter((c) => c.status === 'valid');
    if (surviving.length === 0) {
      this.resolveRound(room, 'all_clashed');
      return;
    }

    room.phase = 'guessing';

    // If an AI Bot is the Guesser (solo even rounds), have the AI make an intelligent guess right away!
    const guesser = room.seats.find((s) => s.id === room.guesserId);
    if (guesser?.isBot && room.currentWord) {
      // Higher survival count -> higher probability the bot deduces the mystery word
      const solveProb = surviving.length >= 3 ? 0.85 : surviving.length === 2 ? 0.68 : 0.45;
      if (Math.random() < solveProb) {
        room.submittedGuess = room.currentWord.word;
        this.resolveRound(room, 'correct');
      } else {
        room.submittedGuess = `${surviving[0].text}?`;
        this.resolveRound(room, 'wrong');
      }
    }
  }

  private resolveRound(room: RoomState, outcome: RoundOutcome): void {
    const surviving = room.submittedClues.filter((c) => c.status === 'valid');
    const clashed = room.submittedClues.filter((c) => c.status === 'clash');
    const isEndless = room.settings.sessionMode === 'endless';
    const isFinalCardBeforeResolve = !isEndless && room.cardsLeft === 1;

    room.outcome = outcome;
    room.oneClueSave = outcome === 'correct' && surviving.length === 1;
    room.cardsBurned = 0;

    const guesser = room.seats.find((s) => s.id === room.guesserId);

    if (outcome === 'correct') {
      room.score += 1;
      room.streak += 1;
      room.bestStreak = Math.max(room.bestStreak, room.streak);
      if (!isEndless) room.cardsLeft = Math.max(0, room.cardsLeft - 1);
      if (guesser) guesser.correctGuesses += 1;
      for (const c of surviving) {
        const author = room.seats.find((s) => s.id === c.seatId);
        if (author) author.survivingCluesOnWins += 1;
      }
    } else if (outcome === 'pass' || outcome === 'all_clashed') {
      room.streak = 0;
      room.cardsBurned = 1;
      if (isEndless) {
        if (outcome === 'pass') room.strikes += 1;
      } else {
        room.cardsLeft = Math.max(0, room.cardsLeft - 1);
      }
    } else if (outcome === 'wrong') {
      room.streak = 0;
      if (isEndless) {
        room.strikes += 1;
        room.cardsBurned = 1;
      } else if (room.settings.ruleset === 'classic') {
        // Official Just One Classic penalty: discard current card + 1 extra card (or 1 banked card on final card!)
        if (room.cardsLeft >= 2) {
          room.cardsLeft -= 2;
          room.cardsBurned = 2;
        } else {
          room.cardsLeft = 0;
          if (room.score > 0) {
            room.score -= 1;
            room.cardsBurned = 2;
          } else {
            room.cardsBurned = 1;
          }
        }
      } else {
        // Cozy ruleset: only discard current card
        room.cardsLeft = Math.max(0, room.cardsLeft - 1);
        room.cardsBurned = 1;
      }
    }

    // Record notable highlights for end-of-game playback
    if (room.currentWord) {
      if (room.oneClueSave) {
        room.highlights.push({
          roundNumber: room.roundNumber,
          word: room.currentWord.word,
          badge: 'One-Clue Save',
          detail: `${guesser?.name ?? 'Guesser'} solved it from just "${surviving[0].text}"!`,
          survivingClues: surviving.map((c) => c.text),
          clashedClues: clashed.map((c) => c.text),
        });
      } else if (outcome === 'all_clashed') {
        room.highlights.push({
          roundNumber: room.roundNumber,
          word: room.currentWord.word,
          badge: 'Total Mind-Meld',
          detail: 'Every single clue clashed and vanished!',
          survivingClues: [],
          clashedClues: clashed.map((c) => c.text),
        });
      } else if (outcome === 'correct' && isFinalCardBeforeResolve) {
        room.highlights.push({
          roundNumber: room.roundNumber,
          word: room.currentWord.word,
          badge: 'Clutch Finale',
          detail: `${guesser?.name ?? 'Guesser'} nailed the final card under the brass lamp!`,
          survivingClues: surviving.map((c) => c.text),
          clashedClues: clashed.map((c) => c.text),
        });
      } else if (clashed.length >= 2) {
        room.highlights.push({
          roundNumber: room.roundNumber,
          word: room.currentWord.word,
          badge: `${clashed.length}-Clue Clash`,
          detail: `${clashed.length} clues collided on "${room.currentWord.word}"!`,
          survivingClues: surviving.map((c) => c.text),
          clashedClues: clashed.map((c) => c.text),
        });
      }
    }

    room.phase = 'resolution';
  }

  private shouldEndGame(room: RoomState): boolean {
    if (room.settings.sessionMode === 'endless') {
      return room.strikes >= 3;
    }
    return room.cardsLeft <= 0;
  }

  private getRoomBestKey(room: RoomState): string {
    return `${room.settings.sessionMode}:${room.settings.ruleset}`;
  }

  private finalizeGameOver(room: RoomState): void {
    room.phase = 'gameover';
    const key = this.getRoomBestKey(room);
    const prev = room.roomBests[key];
    const metric = room.settings.sessionMode === 'endless' ? room.score : room.score;
    if (!prev || metric > prev.bestScore) {
      room.roomBests[key] = {
        bestScore: metric,
        deckSize: room.deckStartSize,
      };
    }
  }

  private repairRoundIfSeatLost(room: RoomState, lostSeatId: string): void {
    if (room.phase === 'writing' && room.guesserId !== lostSeatId) {
      this.checkAdvanceFromWriting(room);
    } else if (room.phase === 'review' && room.reviewerId === lostSeatId) {
      room.reviewerId = this.pickReviewerId(room);
      if (!room.reviewerId) {
        this.transitionFromReviewToGuessing(room);
      }
    }
  }

  private getTargetScore(room: RoomState): number | null {
    if (room.settings.sessionMode === 'quick7') return 5;
    if (room.settings.sessionMode === 'classic13') return 9;
    return null;
  }

  private computeRank(room: RoomState): { title: string; subtitle: string } {
    if (room.settings.sessionMode === 'endless') {
      if (room.score >= 15) return { title: 'Telepathic Legends', subtitle: 'An unforgettable endless streak!' };
      if (room.score >= 10) return { title: 'Mind-Meld Masters', subtitle: 'Seriously dialed-in table synergy.' };
      if (room.score >= 5) return { title: 'Sharp Squad', subtitle: 'Solid rhythm — ready to beat your streak?' };
      return { title: 'Warm-Up Run', subtitle: 'Now your brains are synced for round two!' };
    }

    const ratio = room.deckStartSize > 0 ? room.score / room.deckStartSize : 0;
    if (room.score === room.deckStartSize) {
      return { title: 'Perfect Telepathy!', subtitle: 'Every single card banked — tabletop immortality!' };
    }
    if (ratio >= 0.84) return { title: 'Master Minds', subtitle: 'Remarkable wavelength across the table.' };
    if (ratio >= 0.68) return { title: 'Sharp Squad', subtitle: 'Cleared the team target with style!' };
    if (ratio >= 0.5) return { title: 'Cozy Crew', subtitle: 'Great laughs and a few wild clashes.' };
    return { title: 'Warm-Up Round', subtitle: 'Shake off the mind-melds and run it back!' };
  }

  private computeSuperlatives(room: RoomState): TeamSuperlative[] {
    const out: TeamSuperlative[] = [];

    // Telepathy Twins (most clashes together)
    const pairs = Object.entries(room.clashPairCounts).sort((a, b) => b[1] - a[1]);
    if (pairs.length > 0 && pairs[0][1] > 0) {
      out.push({
        title: 'Telepathy Twins',
        winner: pairs[0][0],
        detail: `Wrote matching clues ${pairs[0][1]} ${pairs[0][1] === 1 ? 'time' : 'times'}!`,
      });
    }

    // Clutch Lifesaver (most surviving clues on wins)
    const topClueGiver = [...room.seats].sort((a, b) => b.survivingCluesOnWins - a.survivingCluesOnWins)[0];
    if (topClueGiver && topClueGiver.survivingCluesOnWins > 0) {
      out.push({
        title: 'Clutch Lifesaver',
        winner: topClueGiver.name,
        detail: `${topClueGiver.survivingCluesOnWins} winning clues survived without clashing.`,
      });
    }

    // Mind Reader (most correct guesses)
    const topGuesser = [...room.seats].sort((a, b) => b.correctGuesses - a.correctGuesses)[0];
    if (topGuesser && topGuesser.correctGuesses > 0) {
      out.push({
        title: 'Mind Reader',
        winner: topGuesser.name,
        detail: `Nailed ${topGuesser.correctGuesses} mystery ${topGuesser.correctGuesses === 1 ? 'word' : 'words'}.`,
      });
    }

    return out.slice(0, 3);
  }

  /**
   * Build a strictly role-filtered snapshot so Guesser and TV displays NEVER receive
   * the mystery word or unrevealed clues before Resolution!
   */
  private buildSnapshot(room: RoomState, att: SocketAttachment): ClientSnapshot {
    const seat = att.seatId ? room.seats.find((s) => s.id === att.seatId) ?? null : null;
    const isHost = Boolean(seat?.isHost || att.isHostToken);
    const isTv = att.isTv || Boolean(seat?.isHost && !room.settings.hostPlays);

    let myRole: ClientSnapshot['myRole'] = 'waiting';
    if (isTv) {
      myRole = 'tv';
    } else if (seat) {
      if (seat.waitingForNextRound && room.phase !== 'lobby' && room.phase !== 'gameover') {
        myRole = 'waiting';
      } else if (seat.id === room.guesserId) {
        myRole = 'guesser';
      } else if (this.canActAsReviewer(room, seat, isHost) && (room.phase === 'review' || room.phase === 'judging')) {
        myRole = 'reviewer';
      } else {
        myRole = 'clue-giver';
      }
    }

    const canSeeMysteryWord =
      room.phase === 'resolution' ||
      ((room.phase === 'writing' || room.phase === 'review' || room.phase === 'judging') &&
        (myRole === 'clue-giver' || myRole === 'reviewer'));

    const clueGivers = this.getActiveClueGivers(room);
    const maskedStatuses: MaskedAuthorStatus[] = clueGivers.map((cg) => {
      const done = Boolean(room.submittedSeats[cg.id]);
      const lockedCount = room.submittedClues.filter((c) => c.seatId === cg.id).length;
      return {
        seatId: cg.id,
        name: cg.name,
        colorHex: cg.colorHex,
        colorSoftBg: cg.colorSoftBg,
        isBot: cg.isBot,
        connected: cg.connected,
        lockedCount,
        totalSlots: room.slotsPerClueGiver,
        done,
      };
    });

    const mySubmittedClues =
      seat && room.phase === 'writing'
        ? Array.from({ length: room.slotsPerClueGiver }, (_, slotIndex) => {
            const found = room.submittedClues.find((c) => c.seatId === seat.id && c.slotIndex === slotIndex);
            return {
              slotIndex,
              text: found?.text ?? '',
              skipped: Boolean(room.submittedSeats[seat.id] && !found),
            };
          })
        : [];

    const canSeeReviewBoard =
      room.phase === 'review' && (myRole === 'reviewer' || myRole === 'clue-giver');

    const surviving = room.submittedClues.filter((c) => c.status === 'valid');
    const clashedCount = room.submittedClues.filter((c) => c.status === 'clash').length;
    const invalidCount = room.submittedClues.filter((c) => c.status === 'invalid').length;

    const showSurviving =
      room.phase === 'guessing' || room.phase === 'judging' || room.phase === 'resolution';

    const humanLocks = room.submittedClues.some((c) => {
      const a = room.seats.find((s) => s.id === c.seatId);
      return a && !a.isBot;
    });

    const guesserSeat = room.seats.find((s) => s.id === room.guesserId) ?? null;
    const reviewerSeat = room.seats.find((s) => s.id === room.reviewerId) ?? null;

    const rank = room.phase === 'gameover' ? this.computeRank(room) : null;
    const isFinalCard = room.settings.sessionMode !== 'endless' && room.cardsLeft === 1;

    return {
      roomCode: room.roomCode,
      phase: room.phase,
      settings: room.settings,
      seats: room.seats.map((s) => ({
        id: s.id,
        name: s.name,
        colorHex: s.colorHex,
        colorSoftBg: s.colorSoftBg,
        isHost: s.isHost,
        isBot: s.isBot,
        connected: s.connected,
        waitingForNextRound: s.waitingForNextRound,
      })),
      selfSeatId: seat?.id ?? null,
      isHost,
      isTv,
      roomLocked: room.roomLocked,
      customWordsCount: room.customWords.length,

      roundId: room.roundId,
      roundNumber: room.roundNumber,
      deckStartSize: room.deckStartSize,
      cardsLeft: room.cardsLeft,
      score: room.score,
      streak: room.streak,
      strikes: room.strikes,
      targetScore: this.getTargetScore(room),
      isFinalCard,
      roomBest: room.roomBests[this.getRoomBestKey(room)] ?? null,

      guesserId: room.guesserId,
      guesserName: guesserSeat?.name ?? null,
      reviewerId: room.reviewerId,
      reviewerName: reviewerSeat?.name ?? null,
      slotsPerClueGiver: room.slotsPerClueGiver,
      twist: room.twist,
      wordSwapUsed: room.wordSwapUsed,
      canSwapWord:
        room.phase === 'writing' &&
        !room.wordSwapUsed &&
        !humanLocks &&
        (myRole === 'clue-giver' || myRole === 'reviewer'),
      writingStartedAt: room.writingStartedAt,
      canCloseWriting:
        room.phase === 'writing' && (isHost || seat?.id === room.reviewerId),

      mysteryWord: canSeeMysteryWord && room.currentWord ? room.currentWord.word : null,
      mysteryPack: canSeeMysteryWord && room.currentWord ? room.currentWord.pack : null,

      maskedStatuses,
      mySubmittedClues,
      myRole,

      reviewClues: canSeeReviewBoard ? room.submittedClues : [],
      survivingClues: showSurviving ? surviving : [],
      clashedCount: showSurviving ? clashedCount : 0,
      invalidCount: showSurviving ? invalidCount : 0,
      submittedGuess:
        room.phase === 'judging' || room.phase === 'resolution' ? room.submittedGuess : null,
      pendingJudgeCanAct:
        room.phase === 'judging' && this.canActAsReviewer(room, seat, isHost),

      outcome: room.phase === 'resolution' ? room.outcome : null,
      cardsBurned: room.phase === 'resolution' ? room.cardsBurned : 0,
      oneClueSave: room.phase === 'resolution' ? room.oneClueSave : false,
      allCluesRevealed: room.phase === 'resolution' ? room.submittedClues : [],
      canAdvance:
        room.phase === 'resolution' &&
        (isHost || seat?.id === room.guesserId || seat?.id === room.reviewerId),

      rankTitle: rank?.title ?? null,
      rankSubtitle: rank?.subtitle ?? null,
      highlights: room.phase === 'gameover' ? room.highlights.slice(0, 3) : [],
      superlatives: room.phase === 'gameover' ? this.computeSuperlatives(room) : [],
    };
  }

  private sendOne(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // socket already closed
    }
  }

  private broadcastToast(message: string): void {
    const payload = JSON.stringify({ type: 'toast', message } satisfies ServerMessage);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        // ignore
      }
    }
  }

  private broadcastSnapshots(): void {
    if (!this.room) return;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (!att) continue;
      const snapshot = this.buildSnapshot(this.room, att);
      this.sendOne(ws, { type: 'snapshot', snapshot });
    }
  }
}
