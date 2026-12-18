export type SessionMode = 'quick7' | 'classic13' | 'endless';
export type Ruleset = 'classic' | 'cozy';
export type PackId = 'classics' | 'popculture' | 'foodplaces' | 'clever';

export type GamePhase =
  | 'lobby'
  | 'writing'
  | 'review'
  | 'guessing'
  | 'judging'
  | 'resolution'
  | 'gameover';

export type ClueStatus = 'valid' | 'clash' | 'flagged' | 'invalid';

export type RoundOutcome =
  | 'correct'
  | 'wrong'
  | 'pass'
  | 'all_clashed';

export interface MarkerColor {
  id: string;
  name: string;
  hex: string;
  softBg: string;
}

export const MARKER_COLORS: MarkerColor[] = [
  { id: 'jade', name: 'Forest Jade', hex: '#1F6E52', softBg: '#E6F3EE' },
  { id: 'crimson', name: 'Crimson Ink', hex: '#C43E2F', softBg: '#FCECE9' },
  { id: 'cobalt', name: 'Cobalt Blue', hex: '#24588A', softBg: '#E8F0F8' },
  { id: 'plum', name: 'Royal Plum', hex: '#7A3E8C', softBg: '#F3EAF7' },
  { id: 'amber', name: 'Warm Ochre', hex: '#B86A14', softBg: '#FAF0E1' },
  { id: 'teal', name: 'Studio Teal', hex: '#156E78', softBg: '#E5F3F5' },
  { id: 'berry', name: 'Mulberry', hex: '#AE3663', softBg: '#F9E9F0' },
  { id: 'slate', name: 'Graphite', hex: '#3D4852', softBg: '#ECEFF2' },
];

export interface RoomSettings {
  sessionMode: SessionMode;
  ruleset: Ruleset;
  packs: PackId[];
  spicyTwists: boolean;
  hostPlays: boolean;
}

export interface SeatPublic {
  id: string;
  name: string;
  colorHex: string;
  colorSoftBg: string;
  isHost: boolean;
  isBot: boolean;
  connected: boolean;
  waitingForNextRound: boolean;
}

export interface ClueEntryPublic {
  id: string;
  seatId: string;
  authorName: string;
  colorHex: string;
  colorSoftBg: string;
  slotIndex: number;
  text: string;
  status: ClueStatus;
  reason?: string;
  clashGroupKey?: string;
}

export interface MaskedAuthorStatus {
  seatId: string;
  name: string;
  colorHex: string;
  colorSoftBg: string;
  isBot: boolean;
  connected: boolean;
  lockedCount: number;
  totalSlots: number;
  done: boolean;
}

export interface TwistCard {
  id: string;
  label: string;
  description: string;
}

export interface RoundHighlight {
  roundNumber: number;
  word: string;
  badge: string;
  detail: string;
  survivingClues: string[];
  clashedClues: string[];
}

export interface TeamSuperlative {
  title: string;
  winner: string;
  detail: string;
}

export interface RoomBestRecord {
  bestScore: number;
  deckSize: number;
}

export interface ClientSnapshot {
  roomCode: string;
  phase: GamePhase;
  settings: RoomSettings;
  seats: SeatPublic[];
  selfSeatId: string | null;
  isHost: boolean;
  isTv: boolean;
  roomLocked: boolean;
  customWordsCount: number;

  // Progress & scoring
  roundId: number;
  roundNumber: number;
  deckStartSize: number;
  cardsLeft: number;
  score: number;
  streak: number;
  strikes: number;
  targetScore: number | null;
  isFinalCard: boolean;
  roomBest: RoomBestRecord | null;

  // Current round metadata (role-filtered for zero spoilers!)
  guesserId: string | null;
  guesserName: string | null;
  reviewerId: string | null;
  reviewerName: string | null;
  slotsPerClueGiver: number;
  twist: TwistCard | null;
  wordSwapUsed: boolean;
  canSwapWord: boolean;
  writingStartedAt: number | null;
  canCloseWriting: boolean;

  // Only sent to eligible Clue-Givers during writing/review/judging, or to everyone in resolution
  mysteryWord: string | null;
  mysteryPack: PackId | null;

  // Writing phase data
  maskedStatuses: MaskedAuthorStatus[];
  mySubmittedClues: { slotIndex: number; text: string; skipped: boolean }[];
  myRole: 'guesser' | 'clue-giver' | 'reviewer' | 'tv' | 'waiting';

  // Review phase data (ONLY sent to reviewer & host-if-clue-giver; NEVER to guesser or TV)
  reviewClues: ClueEntryPublic[];

  // Guessing / Judging / Resolution data
  survivingClues: ClueEntryPublic[];
  clashedCount: number;
  invalidCount: number;
  submittedGuess: string | null;
  pendingJudgeCanAct: boolean;

  // Resolution only
  outcome: RoundOutcome | null;
  cardsBurned: number;
  oneClueSave: boolean;
  allCluesRevealed: ClueEntryPublic[];
  canAdvance: boolean;

  // Game Over summary
  rankTitle: string | null;
  rankSubtitle: string | null;
  highlights: RoundHighlight[];
  superlatives: TeamSuperlative[];
}

export type ClientMessage =
  | { type: 'ping' }
  | { type: 'update_name'; name: string; colorHex?: string }
  | { type: 'update_settings'; settings: Partial<RoomSettings> }
  | { type: 'toggle_room_lock' }
  | { type: 'add_bot' }
  | { type: 'remove_bot'; seatId: string }
  | { type: 'kick_seat'; seatId: string }
  | { type: 'add_custom_word'; word: string }
  | { type: 'start_game' }
  | { type: 'swap_word'; roundId: number }
  | { type: 'submit_clues'; roundId: number; clues: { slotIndex: number; text: string; skipped?: boolean }[] }
  | { type: 'close_writing'; roundId: number }
  | { type: 'set_clue_status'; roundId: number; clueId: string; status: ClueStatus }
  | { type: 'approve_review'; roundId: number }
  | { type: 'submit_guess'; roundId: number; guess: string }
  | { type: 'pass_guess'; roundId: number }
  | { type: 'judge_guess'; roundId: number; accepted: boolean }
  | { type: 'next_round'; roundId: number }
  | { type: 'play_again' }
  | { type: 'return_lobby' };

export type ServerMessage =
  | { type: 'snapshot'; snapshot: ClientSnapshot }
  | { type: 'error'; message: string; code?: string }
  | { type: 'clue_rejected'; slotIndex: number; message: string }
  | { type: 'toast'; message: string }
  | { type: 'pong' };
