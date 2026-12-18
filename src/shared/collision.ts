import type { ClueEntryPublic, ClueStatus, TwistCard } from './types';

/** Normalize word for exact comparison: lowercase, strip diacritics, keep alphanumeric only. */
export function normalizeWord(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** Basic singularization for English plurals so "cat" and "cats" or "berries" and "berry" match cleanly. */
export function singularize(norm: string): string {
  if (norm.length <= 3) return norm;
  if (norm.endsWith('ies') && norm.length > 4) {
    return norm.slice(0, -3) + 'y';
  }
  if (/(ses|xes|zes|ches|shes)$/.test(norm) && norm.length > 4) {
    return norm.slice(0, -2);
  }
  if (norm.endsWith('s') && !norm.endsWith('ss') && !norm.endsWith('us') && !norm.endsWith('is')) {
    return norm.slice(0, -1);
  }
  return norm;
}

/**
 * Curated word-family groups for suggesting probable root clashes in Review
 * (avoids broad stemmer false positives like un- prefix collisions).
 */
const WORD_FAMILIES: string[][] = [
  ['prince', 'princess', 'principality'],
  ['king', 'kingdom', 'kingly'],
  ['queen', 'queendom'],
  ['magic', 'magical', 'magician'],
  ['music', 'musical', 'musician'],
  ['cook', 'cooking', 'cooked', 'cooker', 'kitchen'],
  ['bake', 'baker', 'bakery', 'baking', 'baked'],
  ['swim', 'swimmer', 'swimming', 'swam'],
  ['run', 'runner', 'running', 'ran'],
  ['fly', 'flying', 'flight', 'flier', 'flyer'],
  ['drive', 'driver', 'driving', 'drove'],
  ['paint', 'painter', 'painting', 'painted'],
  ['dance', 'dancer', 'dancing', 'danced'],
  ['sing', 'singer', 'singing', 'song', 'sang'],
  ['sleep', 'sleeping', 'sleepy', 'asleep'],
  ['snow', 'snowy', 'snowing', 'snowman', 'snowball'],
  ['rain', 'rainy', 'raining', 'rainbow', 'raincoat'],
  ['sun', 'sunny', 'sunlight', 'sunshine', 'sunrise', 'sunset'],
  ['fire', 'fiery', 'fireplace', 'firework'],
  ['ice', 'icy', 'icicle', 'iceberg'],
  ['gold', 'golden', 'goldfish'],
  ['hot', 'heat', 'heater', 'heating'],
  ['cold', 'chilly', 'chill'],
  ['fast', 'faster', 'fastest'],
  ['big', 'bigger', 'biggest'],
  ['small', 'smaller', 'smallest'],
  ['sweet', 'sweeter', 'sweetness'],
  ['dark', 'darker', 'darkness'],
  ['light', 'lighter', 'lighting', 'lightning'],
  ['love', 'lover', 'loving', 'lovely'],
  ['play', 'player', 'playing', 'playful'],
  ['write', 'writer', 'writing', 'written'],
  ['read', 'reader', 'reading'],
  ['teach', 'teacher', 'teaching'],
  ['farm', 'farmer', 'farming'],
  ['fish', 'fishing', 'fisherman'],
  ['hunt', 'hunter', 'hunting'],
  ['jump', 'jumper', 'jumping'],
  ['climb', 'climber', 'climbing'],
  ['box', 'boxer', 'boxing'],
  ['act', 'actor', 'actress', 'acting'],
  ['art', 'artist', 'artistic'],
  ['science', 'scientist', 'scientific'],
  ['history', 'historic', 'historical', 'historian'],
  ['nature', 'natural'],
  ['electric', 'electricity', 'electrical'],
  ['ocean', 'oceanic'],
  ['space', 'spaceship', 'spaceman'],
  ['star', 'starry', 'starfish'],
  ['moon', 'moonlight', 'lunar'],
  ['hero', 'heroic', 'heroine'],
  ['laugh', 'laughing', 'laughter'],
  ['smile', 'smiling', 'smiley'],
  ['flower', 'flowery', 'flowering'],
  ['forest', 'forestry'],
  ['mountain', 'mountainous'],
  ['poison', 'poisonous'],
  ['danger', 'dangerous'],
  ['mystery', 'mysterious'],
  ['adventure', 'adventurous', 'adventurer'],
  ['comedy', 'comedian', 'comic', 'comical'],
  ['horror', 'horrible', 'horrifying'],
  ['royal', 'royalty'],
  ['friend', 'friendly', 'friendship'],
  ['child', 'children', 'childhood'],
  ['tooth', 'teeth', 'toothbrush', 'toothpaste'],
  ['foot', 'feet', 'football', 'footprint'],
  ['mouse', 'mice'],
  ['goose', 'geese'],
  ['wolf', 'wolves'],
  ['leaf', 'leaves'],
  ['knife', 'knives'],
  ['thief', 'thieves'],
  ['shelf', 'shelves'],
];

const FAMILY_INDEX = new Map<string, string>();
for (const group of WORD_FAMILIES) {
  const root = group[0];
  for (const w of group) {
    FAMILY_INDEX.set(w, root);
  }
}

export function getWordFamilyKey(raw: string): string {
  const norm = singularize(normalizeWord(raw));
  if (!norm) return '';
  return FAMILY_INDEX.get(norm) ?? norm;
}

/** Check if a clue violates single-word or secret-word rules BEFORE locking in. */
export function validateClueDraft(
  rawClue: string,
  mysteryWord: string,
  twist: TwistCard | null
): { ok: true; cleaned: string } | { ok: false; error: string } {
  const trimmed = rawClue.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    return { ok: false, error: 'Write one word or tap Skip.' };
  }
  if (trimmed.length > 28) {
    return { ok: false, error: 'Keep your clue to a single word (max 28 chars).' };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: 'One word only — no spaces allowed!' };
  }

  const clueNorm = normalizeWord(trimmed);
  if (!clueNorm) {
    return { ok: false, error: 'Use letters or numbers for your clue.' };
  }

  const mysteryParts = mysteryWord
    .split(/[\s-]+/)
    .map((p) => singularize(normalizeWord(p)))
    .filter((p) => p.length >= 3);
  const fullMysteryNorm = singularize(normalizeWord(mysteryWord));
  const clueSing = singularize(clueNorm);

  if (clueSing === fullMysteryNorm || clueNorm === normalizeWord(mysteryWord)) {
    return { ok: false, error: "Can't use the mystery word itself — try another angle!" };
  }

  for (const part of mysteryParts) {
    if (clueSing === part || (part.length >= 4 && (clueSing.includes(part) || part.includes(clueSing)))) {
      return { ok: false, error: `Too close to "${mysteryWord}" — pick a different word family!` };
    }
  }

  if (getWordFamilyKey(trimmed) === getWordFamilyKey(mysteryWord)) {
    return { ok: false, error: `Same word family as "${mysteryWord}" — try another clue!` };
  }

  // Enforce simple deterministic twist rules if active
  if (twist) {
    if (twist.id === 'short5' && clueNorm.length > 5) {
      return { ok: false, error: 'Twist active: clue must be 5 letters or fewer!' };
    }
    if (twist.id === 'no_e' && clueNorm.includes('e')) {
      return { ok: false, error: 'Twist active: clue cannot contain the letter E!' };
    }
    if (twist.id === 'starts_consonant' && /^[aeiou]/.test(clueNorm)) {
      return { ok: false, error: 'Twist active: clue must start with a consonant!' };
    }
  }

  return { ok: true, cleaned: trimmed };
}

/**
 * Run automatic collision detection across all submitted clues for a round:
 * 1. Exact normalized + singularized matches -> status: 'clash' (auto-canceled)
 * 2. Curated word-family matches (or shared >=5 char suffix-only inflections like -ing/-ed/-er) -> status: 'flagged' (suggested clash for reviewer)
 */
export function evaluateClueCollisions(clues: ClueEntryPublic[]): ClueEntryPublic[] {
  const exactGroups = new Map<string, string[]>();
  const familyGroups = new Map<string, string[]>();

  for (const c of clues) {
    const exactKey = singularize(normalizeWord(c.text));
    if (!exactKey) continue;
    const list = exactGroups.get(exactKey) ?? [];
    list.push(c.id);
    exactGroups.set(exactKey, list);

    const famKey = getWordFamilyKey(c.text);
    const famList = familyGroups.get(famKey) ?? [];
    famList.push(c.id);
    familyGroups.set(famKey, famList);
  }

  return clues.map((c) => {
    const exactKey = singularize(normalizeWord(c.text));
    const exactMatches = exactGroups.get(exactKey) ?? [];
    if (exactMatches.length > 1) {
      return {
        ...c,
        status: 'clash' as ClueStatus,
        reason: 'Exact match',
        clashGroupKey: exactKey,
      };
    }

    const famKey = getWordFamilyKey(c.text);
    const famMatches = familyGroups.get(famKey) ?? [];
    if (famMatches.length > 1) {
      return {
        ...c,
        status: 'flagged' as ClueStatus,
        reason: 'Same word family?',
        clashGroupKey: famKey,
      };
    }

    return {
      ...c,
      status: 'valid' as ClueStatus,
      reason: undefined,
      clashGroupKey: undefined,
    };
  });
}

/** Check if a guess is an authoritative auto-accept match against the mystery word & its authored aliases. */
export function isExactGuessMatch(guessRaw: string, mysteryWord: string, aliases: string[] = []): boolean {
  const gNorm = normalizeWord(guessRaw);
  if (!gNorm) return false;
  const gSing = singularize(gNorm);

  const targets = [mysteryWord, ...aliases];
  for (const target of targets) {
    const tNorm = normalizeWord(target);
    const tSing = singularize(tNorm);
    if (gNorm === tNorm || gSing === tSing) {
      return true;
    }
  }
  return false;
}
