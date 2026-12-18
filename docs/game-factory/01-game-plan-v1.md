# Just One — Game Plan v1

## Game Overview
- **Slug:** `just-one`
- **Genre / Category:** `Party` (Cooperative Word Clue Game)
- **Elevator Pitch:** A cozy tabletop cooperative word-clue party game for friends and family. Every round, one teammate is the Guesser while everyone else secretly writes a single-word clue for the mystery word on their dry-erase easel—except any duplicate or root-matching clues collide and vanish before the Guesser sees them, creating hilarious mind-meld tension and clever lateral thinking.
- **Target Audience & Session Length:** All-ages clever party mix (friends, families, game nights). Configurable session length: **Quick 7** (~5 min), **Classic 13** (~10–15 min, default), or **Endless Streak** (play until 3 strikes or custom stop).

## Player Modes & Multiplayer
- **Supported Modes:**
  - **Multi-Device Host + Join (3–10 Players ideal, playable from 2+ with AI Teammates):** One device hosts a room on a shared TV/laptop/tablet OR plays alongside the group (**"TV Display Mode"** vs. **"Host Also Plays"** toggle). Players scan the on-screen QR code or enter a 4-letter Room Code on their phones with zero accounts or login.
  - **Small-Group 3-Player Official Rule:** When exactly 3 players are active (2 clue-givers), each clue-giver automatically gets **2 easel slots** (4 clues total) just like the tabletop rules, keeping clue variety rich and duplicate-clash tension alive.
  - **Optional AI Teammate Bots:** Hosts can add 1–3 clever AI clue-givers (using curated semantic word-association tables per word) so 1–2 players or quick demos can immediately play a lively full table.
- **Host + Join Flow:**
  - Clicking **Host Game** creates a room on Cloudflare Durable Objects with an unambiguous 4-letter Room Code (alphabet `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`) and a locally rendered crisp SVG **QR code** encoding `https://just-one.carpediem007.workers.dev/?room=XXXX`.
  - Scanning the QR code or visiting `/?room=XXXX` auto-fills the room code; the player enters a nickname, picks a signature dry-erase marker color, and taps **Join Room**.
  - `sessionStorage` stores `{ roomCode, playerId, playerToken }` so accidental phone locks or browser refreshes seamlessly reconnect the player to their seat.
  - Mid-game **Drop-In / Drop-Out**: Latecomers can scan the always-accessible room code pill in the header to join at the start of the next round, and disconnected players never soft-lock the room.
- **Player Count Buckets (`jengames.com`):** `["1", "2", "3+"]` (primary experience 3–10 multi-device, with AI teammates enabling 1–2 player tryouts).

## Core Game Loop & Win Conditions
1. **Onboarding & Lobby:**
   - Clean tabletop title screen with **Host Game**, **Join Room**, and a concise 10-second visual **How to Play** overlay.
   - Lobby lets Host pick **Host Mode** (Host Plays vs. Big Screen TV), **Session Length** (Quick 7 / Classic 13 / Endless), **Ruleset** (Classic Risk/Reward vs. Cozy Gentle), **Spicy Twist Cards** (Off / Occasional), and toggle **Word Packs** (*Everyday Classics*, *Pop Culture & Movies*, *Food & Places*, *Clever & Tricky*), plus optional **Slip in a Secret Word** (each player can secretly toss 1 custom word into the deck).
2. **Round Structure (4 Crisp Phases):**
   - **Phase 1 — Mystery Word & Secret Clues (45s optional timer / auto-advance when all submitted):** The rotating Guesser sees a masked cozy waiting card with live animated dry-erase scribble indicators (showing who's writing without spoiling clues) and a playful confidence meter. All Clue-Givers see the mystery word on their phone (plus any Spicy Twist constraint badge if active) and write **one single word** in their chosen marker ink.
   - **Phase 2 — Clash & Table Review (Clue-Givers Only; Guesser stays blind):** All submitted clues flip face-up on Clue-Giver phones (and TV screen only after Guesser looks away / kept hidden on Guesser's phone). Smart auto-collision flags exact duplicates, plurals, shared morphological roots (e.g., `prince`/`princess`, `run`/`running`), and clues containing the secret word. Clue-givers get a crisp **1-tap Flag / Unflag** veto toggle for borderline edge cases, then tap **Ready to Reveal** (or Host taps **Reveal to Guesser**).
   - **Phase 3 — Easel Reveal & Guess:** On the Guesser's phone and shared Host easel board, surviving clues flip onto wooden tabletop easels one-by-one while eliminated clues dramatically collide and erase in a dry-erase puff (shown only as "Eliminated ×2" count until after the guess!). The Guesser types/submits **one guess** OR chooses **Pass** to play it safe. Fuzzy/plural-tolerant matching auto-judges the guess, with a 1-tap **"Count It! / Table Override"** button for typos or close variants.
   - **Phase 4 — Round Resolution & Card Stack:** Reveals the mystery word, all eliminated clues (for the big laugh!), and updates the physical card stack score.
3. **Scoring, Risk/Reward & Escalation:**
   - **Correct Guess:** +1 card to the Trophy Stack!
   - **Pass (Safety Valve):** Current card discarded (0 points, deck shrinks by 1).
   - **Wrong Guess (Classic Mode):** Current card discarded **AND** 1 bonus penalty card burned from the deck (-2 cards of potential score!), creating authentic high-stakes tension when only 1–2 clues survive. (In **Cozy Mode**, wrong guesses only lose the current card like a Pass.)
   - **Escalating Finale ("Last-Card Spotlight"):** On the final card of Quick 7 / Classic 13, the tabletop lamp glows golden—if the team nails the final card with zero passes left, they earn a **Clutch Encore** ribbon (and if they have a 0-miss streak, unlock **Perfect Run** celebration).
4. **Victory Condition & Rematch Flow:**
   - Ranked Co-op Trophy Tiers scaled to deck length (e.g., Classic 13: 13 = *Telepathic Legends*, 11–12 = *Master Minds*, 9–10 = *Sharp Squad*, 7–8 = *Good Vibes*, ≤6 = *Warm-Up Round*).
   - Post-game **Team Superlatives** (*Telepathy Twins* — pair who clashed most, *Clutch Lifesaver* — most surviving clues on correct guesses, *Mind Reader* — fastest/perfect guesser, *Perfect Circuit* badge).
   - One-click **Play Again (Same Room)** resets deck & scores without re-scanning QR codes.

## Engagement & Fun Upgrades
All 7 research-backed upgrades approved by the user:
- **Smart Auto-Collision + 1-Tap Table Review:** Automatic detection of exact matches, plurals, common roots/stems, and secret-word substrings, paired with 1-tap human Flag/Unflag override before revealing to the Guesser.
- **Flexible Host Modes + Small-Group 2-Clue Scaling & Optional AI Bots:** Supports both **TV Shared Screen** and **Host Also Plays**, automatically switches 3-player rooms to 2 clues per clue-giver, and lets rooms add 1–3 AI Teammate Bots.
- **Interactive Guesser Wait Screen & Mid-Game Drop-In:** Masked live scribble animation and playful vibe/confidence toggle while waiting, plus drop-in join via persistent room code/QR.
- **Classic Pass (-1) vs. Wrong (-2) Tension + Cozy Toggle & Optional Spicy Twist Cards:** Authentic tabletop risk/reward with optional twists (*≤5 Letters*, *No Proper Nouns*, *Starts With Vowel/Consonant*, *Rhymes Allowed*).
- **Escalating Finale Spotlight & Team Superlatives:** Dramatic final-card lighting/celebration, rank trophies, and hilarious end-of-match player awards.
- **Curated Toggleable Word Packs (500+ words) + Lobby Custom Word Toss-In:** Four all-ages decks (*Everyday Classics*, *Pop Culture & Movies*, *Food & Places*, *Clever & Tricky*) plus secret custom word injection from the lobby.
- **Tactile Rainbow Marker Easels, Clash-Erase Animations & Subtle Web Audio SFX:** Each player picks a vibrant marker color; easels flip with dry-erase wipe animations and procedural Web Audio sound effects (marker scratch, card flip, clash poof, chime) with persistent Mute toggle.

## Visual Direction, Audio & UX
- **Aesthetic:** Cozy tabletop sketchbook — warm cream cardstock (`#FDF8EF`), rich walnut tabletop grain (`#3A261B` / `#4E3426`), brass accents (`#C88A2E`), and signature vibrant dry-erase marker inks (crimson `#C63D2F`, forest jade `#1F6E52`, cobalt `#25588A`, plum `#7B3F8C`, amber `#C7781B`, teal `#197278`, berry `#B83B68`).
- **Hub Card Accent (`jengames.com`):** `#1F6E52` (Cozy Tabletop Jade).
- **Typography:** Expressive hand-crafted display serif/marker feel (`Fraunces` / `Caveat` or clean bundled system/Google fallback stack with crisp sans-serif body `Plus Jakarta Sans` / system UI so words on easels read effortlessly across a living room).
- **Audio:** Lightweight procedural Web Audio API synthesizer (no external audio files) for marker scribble ticks, easel flips, clash swipe-out, correct chime, and fanfare—with a persistent top-bar Mute button.
- **Responsive Layout Priorities:**
  - **Desktop / TV (`1440x900`):** Wide wooden tabletop stage displaying up to 8 tilted cardstock easels, card deck stack counter, room code/QR badge, and dramatic reveal stage.
  - **Mobile Phone (`390x844`):** Zero horizontal overflow, single-column thumb-friendly dry-erase card composer above the keyboard, oversized tap targets (≥48px), crisp Guesser privacy shield, and clear phase banner.

## Technical Architecture
- **Frontend Stack:** Vite + TypeScript + vanilla reactive DOM/CSS (fast, lightweight, zero bloated dependencies, bundled client-side SVG QR code generator via `qrcode` or self-contained QR matrix encoder, Web Audio API SFX).
- **Backend / Realtime Sync:** Cloudflare Workers + Durable Objects (`GameRoom`) with WebSockets (`/api/room/:code/ws`) and room creation/inspection REST endpoints (`/api/rooms`, `/api/rooms/:code`), deployed on Cloudflare Account `3ab8ba861c376f301ac4445ff0777f62`.
- **Word Bank & AI Clue Engine:** Bundled 520+ word curated all-ages dictionary organized across 4 themed decks, with pre-authored rich semantic clue pools for AI Teammate Bots so bots submit witty, non-obvious, rule-legal one-word clues (and occasionally collide realistically!).
- **Deployment Target:** `https://just-one.carpediem007.workers.dev`
- **Repository:** `https://github.com/carpediemb/just-one`

## Research Sources
- [Just One Review: The Most Reliably Entertaining Party Game — ShelfGamer](https://shelfgamer.com/reviews/just-one/) — Highlighted why rainbow dry-erase easels, snappy turn cadence, and effortless drop-in/drop-out play shine, while noting the flat game arc from card 1 to card 13.
- [r/boardgames — "Just One" alternate rules & win condition discussion](https://www.reddit.com/r/boardgames/comments/wxu9ku/just_one_alternate_rules/) — Identified players wanting a stronger climax/goal and replay motivation beyond an arbitrary 13-card tally.
- [r/boardgames — Just One 3-player / 4-player difficulty & wrong-guess penalty](https://www.reddit.com/r/boardgames/comments/eh7tiv/just_one_board_game_question/) — Emphasized how crucial the official 2-card wrong-guess penalty and 3-player 2-clue scaling are to keeping tension high.
- [r/boardgames — Just One duplicate & root-word elimination rules](https://www.reddit.com/r/boardgames/comments/dhs0z6/just_one_rules/) — Showed where groups debate word families/roots vs. synonyms and proper nouns, motivating hybrid auto-collision + 1-tap human table review.
- [Jackbox Games — Multi-Device TV Host & Phone Controller Design Principles](https://www.builtinchicago.org/articles/jackbox-games-design-party-pack) — Informed zero-friction room-code/QR phone onboarding, hidden-information phone screens, and shared tabletop display pacing.
