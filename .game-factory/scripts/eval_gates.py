#!/usr/bin/env python3
"""Deterministic Eval Gates for the Game Factory pipeline.

Subcommands:
  plan              Eval Gate 1A: Verify 01-game-plan-v1.md completeness & research citations
  review            Eval Gate 1B: Verify 02-codex-design-review.md completeness & web citations
  smoke             Eval Gate 2:  Headless Chromium smoke, console/network, mobile overflow & QR check
  qa                Eval Gate 3:  Parse `json qa-verdict` from 04-codex-qa-report.md against ship thresholds
  jengames-backup   Backup live jengames.com KV catalog JSON before publishing
  jengames-verify   Eval Gate 4:  Verify jengames.com KV integrity, game URL 200, cover 200 (auto-rollback optional)

Exit code 0 = PASS, Exit code 1 = FAIL.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

CLOUDFLARE_ACC_ID = "3ab8ba861c376f301ac4445ff0777f62"
JENGAMES_KV_NS_ID = "90500e69ef034733bc0810c559c3db79"
JENGAMES_KV_GAMES_URL = (
    f"https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACC_ID}"
    f"/storage/kv/namespaces/{JENGAMES_KV_NS_ID}/values/games"
)

PLAN_REQUIRED_HEADINGS = [
    "## Game Overview",
    "## Player Modes & Multiplayer",
    "## Core Game Loop & Win Conditions",
    "## Engagement & Fun Upgrades",
    "## Visual Direction, Audio & UX",
    "## Technical Architecture",
    "## Research Sources",
]

REVIEW_REQUIRED_HEADINGS = [
    "## Player Sentiment & Research Findings",
    "## High-Impact Mechanical Upgrades",
    "## Potential Failure Modes & Edge Cases",
    "## UI/UX & Onboarding Recommendations",
    "## Consulted Web Sources",
]


def _print_result(passed: bool, details: dict) -> int:
    print(json.dumps({"pass": passed, **details}, indent=2))
    return 0 if passed else 1


def eval_plan(path: Path) -> int:
    if not path.exists():
        return _print_result(False, {"error": f"File not found: {path}"})
    text = path.read_text(encoding="utf-8")
    missing = [h for h in PLAN_REQUIRED_HEADINGS if h.lower() not in text.lower()]
    urls = re.findall(r"https?://[^\s\)\]>]+", text)
    failures: list[str] = []
    if len(text) < 800:
        failures.append(f"Plan too short ({len(text)} chars; expected >= 800).")
    if missing:
        failures.append(f"Missing required headings: {missing}")
    if len(urls) < 1:
        failures.append("No research citation URLs found.")
    return _print_result(len(failures) == 0, {"gate": "plan", "chars": len(text), "urls": len(urls), "failures": failures})


def eval_review(path: Path) -> int:
    if not path.exists():
        return _print_result(False, {"error": f"File not found: {path}"})
    text = path.read_text(encoding="utf-8")
    missing = [h for h in REVIEW_REQUIRED_HEADINGS if h.lower() not in text.lower()]
    urls = re.findall(r"https?://[^\s\)\]>]+", text)
    failures: list[str] = []
    if len(text) < 1000:
        failures.append(f"Codex review too short ({len(text)} chars; expected >= 1000).")
    if missing:
        failures.append(f"Missing required headings: {missing}")
    if len(urls) < 1:
        failures.append("No cited web research URLs found in Codex review.")
    return _print_result(len(failures) == 0, {"gate": "review", "chars": len(text), "urls": len(urls), "failures": failures})


def eval_smoke(url: str, multiplayer: bool) -> int:
    from playwright.sync_api import sync_playwright

    console_errors: list[str] = []
    page_errors: list[str] = []
    failed_requests: list[str] = []
    failures: list[str] = []
    qr_detected = False
    room_code = None

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        for label, vp in (("desktop", {"width": 1440, "height": 900}), ("mobile", {"width": 390, "height": 844})):
            ctx = browser.new_context(viewport=vp)
            page = ctx.new_page()
            page.on("console", lambda m: console_errors.append(f"[{label}] {m.text}") if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(f"[{label}] {e}"))
            page.on("requestfailed", lambda r: failed_requests.append(f"[{label}] {r.method} {r.url} ({r.failure})"))
            page.on(
                "response",
                lambda r: failed_requests.append(f"[{label}] HTTP {r.status} {r.url}")
                if r.status >= 400 and not r.url.endswith("/favicon.ico")
                else None,
            )

            resp = page.goto(url, wait_until="networkidle", timeout=30000)
            status = resp.status if resp else 0
            page.wait_for_timeout(1000)
            if status != 200:
                failures.append(f"{label}: HTTP status {status} (expected 200)")

            body_len = page.evaluate("() => (document.body?.innerText || '').trim().length")
            has_canvas = page.evaluate("() => !!document.querySelector('canvas, svg')")
            if body_len < 15 and not has_canvas:
                failures.append(f"{label}: Page appears blank (text length={body_len}, no canvas/svg).")

            overflow_x = page.evaluate("() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth)")
            if overflow_x > 4:
                failures.append(f"{label}: Horizontal overflow detected ({overflow_x}px > 4px).")

            if multiplayer and label == "desktop":
                host_btn = page.locator(
                    '[data-testid="host-game-btn"], button:has-text("Host"), button:has-text("Create Room"), button:has-text("Create Game")'
                ).first
                if host_btn.count() > 0:
                    host_btn.click(timeout=5000)
                    page.wait_for_timeout(1800)
                code_el = page.locator('[data-testid="room-code"]').first
                if code_el.count() > 0:
                    room_code = re.sub(r"[^A-Z0-9]", "", (code_el.inner_text() or "").upper())[:8]
                else:
                    m = re.search(r"\b(?:ROOM|CODE)\s*[:#-]?\s*([A-Z0-9]{4,6})\b", page.inner_text("body"), re.I)
                    if m:
                        room_code = m.group(1).upper()
                qr_el = page.locator(
                    '[data-testid="room-qr"], svg[aria-label*="qr" i], canvas[aria-label*="qr" i], img[alt*="qr" i]'
                ).first
                qr_detected = qr_el.count() > 0
                if not room_code:
                    failures.append("multiplayer: Could not detect room code after hosting.")
                if not qr_detected:
                    failures.append("multiplayer: Could not detect QR code element on host lobby.")
            ctx.close()
        browser.close()

    if console_errors:
        failures.append(f"{len(console_errors)} console error(s).")
    if page_errors:
        failures.append(f"{len(page_errors)} uncaught page error(s).")
    if failed_requests:
        failures.append(f"{len(failed_requests)} failed network/WebSocket request(s).")

    return _print_result(
        len(failures) == 0,
        {
            "gate": "smoke",
            "url": url,
            "console_errors": console_errors[:10],
            "page_errors": page_errors[:10],
            "failed_requests": failed_requests[:10],
            "room_code": room_code,
            "qr_detected": qr_detected,
            "failures": failures,
        },
    )


def eval_qa(path: Path, min_ux: int, min_fun: int) -> int:
    if not path.exists():
        return _print_result(False, {"error": f"QA report not found: {path}"})
    text = path.read_text(encoding="utf-8")
    m = re.search(r"```json\s+qa-verdict\s*(\{.*?\})\s*```", text, re.DOTALL | re.IGNORECASE)
    if not m:
        return _print_result(False, {"gate": "qa", "failures": ["Missing ```json qa-verdict``` block in report."]})

    try:
        verdict_obj = json.loads(m.group(1))
    except json.JSONDecodeError as exc:
        return _print_result(False, {"gate": "qa", "failures": [f"Invalid JSON in qa-verdict block: {exc}"]})

    failures: list[str] = []
    if str(verdict_obj.get("verdict", "")).upper() != "PASS":
        failures.append(f"QA verdict is {verdict_obj.get('verdict')!r} (expected 'PASS').")
    if int(verdict_obj.get("p0_count", 1)) != 0:
        failures.append(f"P0 blockers found: {verdict_obj.get('p0_count')}")
    if int(verdict_obj.get("p1_count", 1)) != 0:
        failures.append(f"P1 functional bugs found: {verdict_obj.get('p1_count')}")
    if int(verdict_obj.get("ux_score", 0)) < min_ux:
        failures.append(f"UX score {verdict_obj.get('ux_score')} < threshold {min_ux}.")
    if int(verdict_obj.get("fun_clarity_score", 0)) < min_fun:
        failures.append(f"Fun/clarity score {verdict_obj.get('fun_clarity_score')} < threshold {min_fun}.")

    return _print_result(len(failures) == 0, {"gate": "qa", "verdict": verdict_obj, "failures": failures})


def _http_status(url: str) -> int:
    req = urllib.request.Request(url, method="GET", headers={"User-Agent": "game-factory-eval/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status
    except urllib.error.HTTPError as exc:
        return exc.code
    except Exception:
        return 0


def _kv_url(target: str) -> str:
    kv_key = "factory_games" if target == "factory" else "games"
    return (
        f"https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACC_ID}"
        f"/storage/kv/namespaces/{JENGAMES_KV_NS_ID}/values/{kv_key}"
    )


def jengames_backup(out_path: Path, target: str) -> int:
    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    if not token:
        return _print_result(False, {"error": "CLOUDFLARE_API_TOKEN is not set."})
    req = urllib.request.Request(
        _kv_url(target),
        headers={"Authorization": f"Bearer {token}"},
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read().decode("utf-8")
        games = json.loads(raw)
    except urllib.error.HTTPError as exc:
        if exc.code == 404 and target == "factory":
            games = []
        else:
            return _print_result(False, {"error": f"KV backup HTTP {exc.code}"})
    if not isinstance(games, list):
        return _print_result(False, {"error": "KV value is not a JSON array."})
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(games, indent=2) + "\n", encoding="utf-8")
    return _print_result(True, {"gate": "jengames-backup", "target": target, "count": len(games), "backup_path": str(out_path)})


def jengames_verify(game_id: str, backup_path: Path | None, rollback: bool, target: str) -> int:
    failures: list[str] = []
    feed_url = "https://jengames.com/factory/games.json" if target == "factory" else "https://jengames.com/games.json"
    page_url = "https://jengames.com/factory/" if target == "factory" else "https://jengames.com/"

    req = urllib.request.Request(feed_url, headers={"User-Agent": "game-factory-eval/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            live_games = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        return _print_result(False, {"gate": "jengames-verify", "target": target, "failures": [f"Failed to fetch {feed_url}: {exc}"]})

    if not isinstance(live_games, list) or not live_games:
        failures.append(f"Live {feed_url} is empty or not an array.")
        live_games = []

    if backup_path and backup_path.exists():
        prev_games = json.loads(backup_path.read_text(encoding="utf-8"))
        prev_ids = {g.get("id") for g in prev_games if isinstance(g, dict)}
        live_ids = {g.get("id") for g in live_games if isinstance(g, dict)}
        dropped = sorted(i for i in (prev_ids - live_ids) if i)
        if dropped:
            failures.append(f"Existing games unexpectedly dropped from {target} catalog: {dropped}")

    entry = next((g for g in live_games if isinstance(g, dict) and g.get("id") == game_id), None)
    if not entry:
        failures.append(f"Game id {game_id!r} not found in live {feed_url}.")
    else:
        g_url = entry.get("url", "")
        if not g_url.startswith("https://"):
            failures.append(f"Invalid game url: {g_url!r}")
        else:
            st = _http_status(g_url)
            if st != 200:
                failures.append(f"Live game URL {g_url} returned HTTP {st} (expected 200).")
        if not (entry.get("description") or "").strip():
            failures.append("Game entry is missing a clear description.")
        cover = entry.get("coverImage", "")
        if not cover:
            failures.append("Game entry is missing custom coverImage artwork.")
        else:
            cover_url = cover if cover.startswith("https://") else f"https://jengames.com{cover}"
            cst = _http_status(cover_url)
            if cst != 200:
                failures.append(f"Cover image {cover_url} returned HTTP {cst} (expected 200).")

    page_status = _http_status(page_url)
    if page_status != 200:
        failures.append(f"{page_url} returned HTTP {page_status}.")

    rolled_back = False
    if failures and rollback and backup_path and backup_path.exists():
        token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
        if token:
            rb_req = urllib.request.Request(
                _kv_url(target),
                data=backup_path.read_bytes(),
                method="PUT",
                headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            )
            with urllib.request.urlopen(rb_req, timeout=20):
                rolled_back = True

    return _print_result(
        len(failures) == 0,
        {
            "gate": "jengames-verify",
            "target": target,
            "page_url": page_url,
            "game_id": game_id,
            "total_games": len(live_games),
            "rolled_back": rolled_back,
            "failures": failures,
        },
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Game Factory deterministic eval gates")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_plan = sub.add_parser("plan")
    p_plan.add_argument("path", type=Path)

    p_rev = sub.add_parser("review")
    p_rev.add_argument("path", type=Path)

    p_smoke = sub.add_parser("smoke")
    p_smoke.add_argument("--url", required=True)
    p_smoke.add_argument("--multiplayer", action="store_true")

    p_qa = sub.add_parser("qa")
    p_qa.add_argument("path", type=Path)
    p_qa.add_argument("--min-ux", type=int, default=8)
    p_qa.add_argument("--min-fun", type=int, default=7)

    p_bak = sub.add_parser("jengames-backup")
    p_bak.add_argument("--out", type=Path, required=True)
    p_bak.add_argument("--target", choices=["factory", "main"], default="factory")

    p_ver = sub.add_parser("jengames-verify")
    p_ver.add_argument("--game-id", required=True)
    p_ver.add_argument("--backup", type=Path, default=None)
    p_ver.add_argument("--target", choices=["factory", "main"], default="factory")
    p_ver.add_argument("--rollback", action="store_true")

    args = parser.parse_args()
    if args.cmd == "plan":
        return eval_plan(args.path)
    if args.cmd == "review":
        return eval_review(args.path)
    if args.cmd == "smoke":
        return eval_smoke(args.url, args.multiplayer)
    if args.cmd == "qa":
        return eval_qa(args.path, args.min_ux, args.min_fun)
    if args.cmd == "jengames-backup":
        return jengames_backup(args.out, args.target)
    if args.cmd == "jengames-verify":
        return jengames_verify(args.game_id, args.backup, args.rollback, args.target)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
