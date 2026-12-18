# Just One — Final Build Specification

## Feedback Decision Matrix (Gemini + Codex Synthesis)

| Proposal / Source | Decision | Rationale |
| :--- | :--- | :--- |
| **Two-beat reveal: surviving clues + clash count first, then grouped erased clues + "One-Clue Save" & round highlights in recap** (Codex) | **Accepted** | Delivers the biggest comedic payoff ("we all wrote HONEY?!") without slowing down the guesser phase. |
| **One-person clue review (rotating designated reviewer) instead of group ready-check vote** (Codex) | **Accepted** | Cuts review friction from ~25s to ~3s; auto-cancels normalized exact matches, suggests curated root/plural clashes, and gives 1 reviewer (or Host fallback) instant `Keep / Clash / Invalid` + `Reveal`. |
| **Server-side role-filtered state views (zero spoilers to Guesser or TV display)** (Codex) | **Accepted** | Critical integrity safeguard: Durable Object serializes per-seat snapshots so mystery word and unrevealed clues never reach the Guesser or TV client before resolution. |
| **Clear point-of-choice Pass/Guess copy + official last-card Classic miss rule** (Codex) | **Accepted** | Uses `Pass · discard this card` vs. `Guess · miss burns next card` (or `burns 1 banked card` on the final card); prevents confusing `-1 / -2` math and avoids phantom finales via `Cards Left`. |
| **3–4 player automatic 2-clue-per-player mode (2026 official rules)** (Codex + Gemini) | **Accepted** | Keeps 3- and 4-player tables rich with 4–6 clues and real clash tension; 5+ players write 1 clue each. |
| **Visible team target (`5/7` Quick, `9/13` Classic) + same-room best tracking + final-card brass lamp glow** (Codex + Gemini) | **Accepted** | Gives score-driven groups an organic climax without forcing arbitrary loss conditions; removed "zero passes left" wording. |
| **Inline 10-second collision mini-demo on Home screen (`BEE` -> `HONEY`/`HONEY` clash -> `STING`)** (Codex) | **Accepted** | Teaches the entire game in 3 seconds above the fold without a mandatory rules popup. |
| **Exact + alias auto-accept with quick Reviewer/Host `Count It / Miss` override for close guesses** (Codex) | **Accepted** | Prevents unfair typo misses while avoiding false positives from aggressive Levenshtein fuzzy matching. |
| **Durable Object storage + idempotent `roundId`/phase command guards** (Codex) | **Accepted** | Guarantees double-clicks, phone reconnects, or hibernation restarts never double-burn cards or soft-lock the room. |
| **Default to Classic 13 with Quick 7 & Endless Streak options + Optional Spicy Twists + Lobby Secret Word** (Gemini / User) | **Modified (Kept User Choices, Opt-In)** | User explicitly requested configurable Quick 7 / Classic 13 (default) / Endless, optional Spicy Twists, and lobby custom word toss-in. Kept Quick 7 / Classic 13 / Endless as 1-tap lobby pills, with Spicy Twists & Secret Word cleanly tucked in collapsible/secondary lobby options so default couch onboarding stays 1-tap fast. |
| **Optional AI Teammate Bots (`+ Add Bot`)** (Gemini / User) | **Modified (Kept Opt-In & Small-Group Helper)** | User approved optional AI bots, and bots let 1–2 human players (plus automated 2-tab QA) play full 3+ clue-giver rounds immediately while keeping 3+ human tables 100% human by default. |
| **Interactive Guesser wait screen (Confidence Meter vs. Live Progress)** (Codex + Gemini) | **Modified** | Replaced distracting confidence slider with animated masked dry-erase cards showing who is scribbling vs. `Locked ✓` (`3 of 5 clues locked`) — keeps anticipation high with zero clutter. |
| **240+ hand-curated words across 4 toggleable packs + 1/session `Swap Unknown Word` button** (Codex + Gemini) | **Accepted** | Prioritizes quality over filler: 240 crisp, playtested all-ages words across 4 packs (with rich hand-authored AI clue pools for every word), zero repeats within a room, and 1 free swap before the first clue locks. |
| **High-contrast flat clue typography on warm tabletop easels + TV-first audio** (Codex + Gemini) | **Accepted** | Keeps cozy cream-cardstock + walnut-wood tabletop charm and rainbow marker ink accents while ensuring every clue is razor-sharp from across a living room. |
| **Post-launch "Fresh Ink" comeback token** (Codex) | **Deferred** | Deferred per Codex's own recommendation so core vanilla/cozy flow stays super crisp and focused. |

## Locked Scope & Mechanics

### 1. Room Architecture & Player Seats
- **Cloudflare Worker + Durable Object (`GameRoom`)** keyed by 4-character uppercase code from unambiguous alphabet `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`.
- **Host Modes:**
  - **Host Also Plays (Default):** Host enters nickname (or gets default `"Host"`), sits at the table as a player AND gets room controls (Start, Settings, Reveal fallback, Next Card, Play Again).
  - **Big-Screen TV Display:** Host toggles **TV Display Mode** (or opens the dedicated display link `/?room=XXXX&tv=1`) to turn the laptop/TV into a spoiler-free shared tabletop stage that never receives the secret word during Writing/Review!
- **Auto-Scaling Clue Slots:**
  - When total active seats (humans + bots) = 3 or 4 → **2 clue slots per clue-giver** (3p: 4 clues; 4p: 6 clues).
  - When total active seats ≥ 5 → **1 clue slot per clue-giver**.
  - If a room has only 1–2 humans when Host hits **Start Game**, the room can either let Host click `+ Add AI Bot` in lobby OR automatically adds enough friendly AI teammates (up to 3 total seats) with a clear badge so play never blocks!
- **Reconnect & Drop-In:**
  - Every player gets an opaque `playerToken` stored in `sessionStorage` (`justone_session_<roomCode>`). Refreshing or unlocking a phone automatically resumes the exact seat.
  - Joining mid-game seats the player cleanly as `Waiting for next card` (`"You're in! You'll join on the next card."`) and activates them on the next round boundary.
  - Periodic 20s WebSocket ping/pong + automatic client exponential-backoff reconnect.

### 2. Core Round State Machine (Authoritative Server-Side)
Phases: `lobby` → `writing` → `review` → `guessing` → `judging` (only when guess is not an exact match) → `resolution` → (`writing` | `gameover`)

1. **`writing` (Secret Clues):**
   - Server picks next unused word from selected packs (mixing in any lobby custom words).
   - Rotates Guesser seat cleanly (carrying rotation into rematches so everyone gets turns).
   - If `Spicy Twists` is enabled, ~35% of rounds attach a clear twist badge (e.g., `Short Clue: ≤ 5 letters`, `No Proper Nouns`, `Starts With Consonant`).
   - **Clue-Givers** receive `{ mysteryWord, packName, slotsRequired, twist, canSwapWord }`.
     - Submitting a clue that exactly matches the mystery word (or contains it) is **privately rejected inline** with a friendly hint so they can fix it before locking!
     - Each slot can be submitted (`Lock Clue`) or explicitly skipped (`Skip Slot`).
     - Before the first clue locks, any clue-giver can tap **Swap Unknown Word** (1 per match) to deal a fresh word on the same card.
   - **AI Bots** automatically submit curated, witty single-word clues (from each word's authored semantic pool, with realistic slight chance of overlapping common associations!) ~1.5s after round start.
   - **Guesser & TV Display** receive ONLY `{ guesserId, maskedStatuses: [{ playerId, name, color, lockedCount, totalSlots }], cardsLeft, score }` — **zero secret word or clue text!**
   - Once all slots are locked/skipped (or Host taps **Close Submissions** after 20s / optional timer expires), server runs **Smart Collision Check** and moves to `review` (or straight to `guessing` if 0 clues need human review and host enabled fast-flow — actually always brief `review` for human reviewer so they can catch root/synonym clashes, OR if all clue-givers are bots, auto-advance to `guessing` after 0.8s!).
2. **`review` (One-Person Table Check):**
   - Server auto-marks:
     - **Exact normalized matches** (case/accent/whitespace-insensitive, including plural `-s`/`-es` pairs and matches across a player's 2 slots) → status `clash` (auto-canceled).
     - **Curated word-family / secret-word stem leaks** → status `flagged` (suggested clash, highlighted in amber for reviewer).
   - Server assigns **1 Designated Reviewer** (the next connected human clue-giver after the Guesser; if none because only 1 human is playing as Guesser with bots, auto-advances straight to `guessing`!).
   - **Reviewer** (and Host fallback if Reviewer disconnects) sees all clues grouped cleanly with 1-tap `Keep` / `Clash` / `Invalid` chips and a big primary **`Looks Good · Reveal to Guesser`** button (`data-testid="approve-clues-btn"`).
   - **Guesser & TV Display** still see **zero clues and zero secret word** (`"Checking for matching clues…"`).
3. **`guessing` (Easel Reveal & One Shot):**
   - **All seats + TV Display** now see the **surviving clues** in high-contrast tabletop easels (each styled with its author's marker ink stripe & author name), plus a clean pill if any vanished (e.g., `2 clues clashed & vanished` — without revealing the canceled words yet!).
   - If **0 clues survive**, the server immediately marks the card `all_clashed` (discards only this card, no extra penalty) and transitions to `resolution` so everyone can laugh at the wiped board!
   - **Guesser** sees the surviving clues prominently above the guess input (`data-testid="guess-input"`), with two clear buttons:
     - Primary: **`Lock In Guess`** (`data-testid="submit-guess-btn"`) — caption: `Miss burns next card too` (Classic) / `Miss discards this card` (Cozy) / `Miss burns 1 banked card` (Classic final card).
     - Secondary: **`Pass Card`** (`data-testid="pass-guess-btn"`) — caption: `Discard this card safely`.
4. **`judging` (Close-Call Table Confirmation — only on non-exact guesses):**
   - If Guesser's submitted text matches the mystery word (exact normalized, plural/singular variant, or curated alias), server **auto-accepts** immediately → `resolution` (`outcome: "correct"`).
   - If it does NOT match automatically, server freezes the guess and shows it side-by-side with the Mystery Word to the **Reviewer / Clue-Givers** (and Host): **`Count It! (Typo / Close)`** (`data-testid="judge-accept-btn"`) vs. **`Nope, It's a Miss`** (`data-testid="judge-reject-btn"`). (If only AI bots are clue-givers, auto-resolves as `wrong` immediately.)
5. **`resolution` (Two-Beat Payoff Recap):**
   - Everyone (including Guesser & TV!) sees:
     - Outcome banner (`Nailed It!`, `One-Clue Save!`, `Passed Safely`, `Missed! Extra Card Burned`, or `Total Wipeout!`).
     - The **Mystery Word** revealed in bold display type.
     - **The Punchline Grid:** Surviving clues alongside the **Erased / Clashed Clues** grouped by match (`Matched: "HONEY" ×2` / `Invalid`).
     - Updated Score Stack, Target Progress, and immediate **`Next Card →`** (`data-testid="next-round-btn"`) button (Host or Guesser can advance).
6. **`gameover` (Trophy Rank, Round Highlights & 1-Tap Rematch):**
   - Displays final score (`X / 13` or `X / 7` or `X Streak`), **Co-op Rank Badge**, **Room Best comparison**, up to **3 Actual Round Highlights** (e.g., *One-Clue Save*, *Biggest Mind-Meld Clash*, *Clutch Finale*), and fun **Team Superlatives** (*Telepathy Twins*, *Clutch Lifesaver*).
   - **`Play Again (Same Room)`** (`data-testid="play-again-btn"`) resets the deck (avoiding already-played words!) and starts a fresh match while keeping everyone seated and rotating the starting Guesser.

### 3. Visual & Audio Polish
- **Theme:** Cozy tabletop easel — warm linen cream cards (`#FDF8EF`), walnut desk background (`#2E1E16` with subtle wood-grain radial gradient & soft tabletop lamp glow), brass accents (`#D4963A`), emerald jade primary actions (`#1F6E52`), warm terracotta danger/clash (`#C43E2F`), and 7 rainbow dry-erase marker colors.
- **Audio (`src/audio.ts`):** Procedural Web Audio API SFX (soft marker stroke, paper card flip, dry-erase clash swoosh, warm marimba correct chord, gentle low woodblock miss, brass finale fanfare) with a persistent Mute toggle (`data-testid="mute-btn"`). Respects `prefers-reduced-motion`.

## UI Screens & Interactive Test Hooks
1. **Home Screen:**
   - `data-testid="host-game-btn"` — "Host Game" (creates room immediately and opens Lobby)
   - `data-testid="join-game-btn"` — toggles/focuses Join panel
   - `data-testid="join-code-input"` — 4-letter room code input (auto-filled when `?room=XXXX`)
   - `data-testid="player-name-input"` — nickname input
   - `data-testid="join-submit-btn"` — "Join Room" submit button
   - `data-testid="how-to-play-btn"` — concise rules & scoring modal
   - Inline 3-easel collision demo (`BEE` -> `HONEY` clash -> `STING`) visible above/near fold.
2. **Lobby Screen:**
   - `data-testid="room-code"` — large bold 4-letter Room Code
   - `data-testid="room-qr"` — locally rendered SVG QR code (`aria-label="Room QR Code"`)
   - `data-testid="copy-invite-btn"` — copies `https://<origin>/?room=XXXX`
   - `data-testid="add-bot-btn"` — adds an AI teammate bot (up to 3 bots)
   - `data-testid="mode-quick-btn"`, `data-testid="mode-classic-btn"`, `data-testid="mode-endless-btn"`
   - `data-testid="tv-mode-toggle"` — toggles Host Plays vs. TV Display Mode
   - `data-testid="start-game-btn"` — starts the match (works even with 1–2 humans by auto-filling friendly bots to 3 seats if needed!)
3. **Active Play Screens (`writing`, `review`, `guessing`, `judging`, `resolution`, `gameover`):**
   - `data-testid="clue-input-0"`, `data-testid="clue-input-1"` — single-word clue fields
   - `data-testid="submit-clue-btn"` — locks in clue(s)
   - `data-testid="swap-word-btn"` — 1/session Unknown Word swap
   - `data-testid="approve-clues-btn"` — reviewer approves/reveals surviving clues
   - `data-testid="guess-input"` — guesser's answer box
   - `data-testid="submit-guess-btn"` — lock in guess
   - `data-testid="pass-guess-btn"` — safe pass
   - `data-testid="judge-accept-btn"`, `data-testid="judge-reject-btn"` — close-call override
   - `data-testid="next-round-btn"` — advance to next card
   - `data-testid="play-again-btn"` — 1-tap rematch in same room
   - `data-testid="mute-btn"` — persistent audio mute toggle

## Verification Checklist
1. **Desktop (1440×900) & Mobile (390×844) Zero-Overflow Check:** Home, Lobby, Writing, Review, Guessing, Resolution, and Game Over screens have ≤ 4px horizontal overflow and ≥ 48px touch targets.
2. **Host + QR Code + Phone Join Sync:** Host clicks `Host Game`, gets a 4-letter code + locally rendered SVG QR (`data-testid="room-qr"`). Second browser context opens `/?room=XXXX`, sees code prefilled, enters nickname `"CodexQA"`, joins, and appears live on Host's roster.
3. **Full End-to-End Playable Round (including Solo/Small-Group Start):** Clicking `Start Game` transitions cleanly into `writing`, accepts clues (with private rejection of secret word), runs collision check + review, reveals surviving clues + clash count to Guesser, accepts Guess or Pass, shows the Two-Beat Recap with erased clues revealed, and advances cleanly to the next card.
4. **Zero Console / Network / WebSocket Errors:** Clean execution with zero unhandled exceptions or failed API/WS calls.
5. **Spoiler Isolation:** Guesser and TV Display payloads never contain `mysteryWord` or unrevealed clues during `writing` or `review`.
