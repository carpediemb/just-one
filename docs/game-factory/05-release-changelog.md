# Just One — Release Changelog (Game Factory v1.0)

## Live Links
- **Play Live:** https://just-one.carpediem007.workers.dev
- **Jen Games Factory Shelf:** https://jengames.com/factory/
- **GitHub Repository:** https://github.com/carpediemb/just-one
- **Custom Box Cover Art:** `https://jengames.com/assets/cover-just-one.webp` (800×450 WebP)

## Top Mechanics Adopted (Gemini Research + Codex Independent Review)
- **Cozy Tabletop Easel Multi-Device Experience:** Cloudflare Workers + Durable Objects (`GameRoom`) with unambiguous 4-letter Room Codes, locally rendered SVG QR codes (`/?room=XXXX`), automatic `sessionStorage` reconnect on phone lock/refresh, and mid-game drop-in join.
- **Zero-Spoiler Server-Side Role Filtering:** Per-seat snapshot serialization guarantees the Guesser and Big-Screen TV Display never receive the mystery word or unrevealed clues before Resolution.
- **Two-Beat Comedic Reveal:** Shows surviving clues cleanly alongside a vanished-clue count during guessing, then reveals the mystery word and grouped clashed clues (`Matched: "WORD" ×2`) in the post-round recap.
- **One-Person Rotating Clue Review:** Auto-cancels normalized exact matches & plurals, flags curated word-family pairs, rejects secret-word leaks privately while editing, and gives one designated reviewer 1-tap `Keep / Clash / Invalid` + `Reveal` controls.
- **Authentic Tabletop Scoring & Configurable Modes:** Quick 7, Classic 13 (default), and Endless Streak; Classic Pass vs. Wrong Guess (burns next card, or 1 banked card on the final card) plus a Cozy Gentle toggle, visible Team Targets + Room Best tracking, and a warm brass lamp spotlight on the final card.
- **Smart Small-Group Scaling & Optional AI Teammates:** Official 3–4 player 2-clues-per-player rule, Host Plays vs. TV Display Only modes, and optional AI teammates (powered by 235+ curated words across 4 toggleable packs with hand-authored semantic clue pools).
- **10-Second Inline Collision Demo & Procedural Tabletop Audio:** Interactive-free above-the-fold `BEE` → `HONEY`/`HONEY` clash → `STING` example on the home screen, plus procedural Web Audio SFX with persistent Mute toggle.

## Issues Caught & Polished From Stage 4 Codex QA
- **P2-01 (Fixed):** Grouped clashed clues in the Resolution recap inside distinct match-group boxes with explicit `✕ Matched: "WORD" ×N` headers so multi-pair collisions scan cleanly on both desktop and mobile.
- **Mobile QR Join Priority (Polished):** When opening a `?room=XXXX` invite/QR link on mobile (`≤780px`), the prefilled Join card now elevates above the fold ahead of the intro copy.
- **Lobby Hierarchy (Polished):** Tucked the optional Secret Word Bowl into a tidy collapsible drawer so the QR invite, roster, mode selector, and `Start Game` CTA remain front-and-center.

## Final Eval Gate Results
| Gate | Status | Details |
| :--- | :--- | :--- |
| **Eval Gate 1A (`plan`)** | **PASS** | 11,481 chars, 8 research citations |
| **Eval Gate 1B (`review`)** | **PASS** | Codex (`gpt-6.2-sol`) review, 21,885 chars, 48 cited web sources |
| **Eval Gate 2 (`smoke --multiplayer`)** | **PASS** | HTTP 200, 0 console/page/network errors, 0px desktop & mobile overflow, Room Code + SVG QR verified (re-verified post-polish) |
| **Eval Gate 3 (`qa`)** | **PASS** | Codex (`gpt-6.1-terra`) live browser playtest: `PASS`, 0 P0, 0 P1, UX **8/10**, Fun/Clarity **7/10**, Mobile **8/10**, Host + QR Join verified |
| **Eval Gate 4 (`jengames-verify`)** | **PASS** | Published to `https://jengames.com/factory/` (`factory_games` KV), live game URL 200, cover WebP 200, 0 dropped games |
