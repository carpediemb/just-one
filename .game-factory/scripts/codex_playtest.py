#!/usr/bin/env python3
"""Stage 4 Bridge: Live Browser Playtester & UX Auditor powered by Playwright + OpenAI Vision.

Opens the deployed web game in real headless Chromium (desktop + mobile, plus optional 2-tab
Host + Join multiplayer session), plays through the game using an OpenAI vision/action loop,
captures console/network/layout telemetry and screenshots, and produces a comprehensive
Markdown QA report (`04-codex-qa-report.md`) with a machine-parseable `qa-verdict` JSON block.
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from PIL import Image
from playwright.sync_api import Page, sync_playwright

API_BASE = "https://api.openai.com/v1"
DEFAULT_QA_MODELS = [
    "gpt-6.1-terra",
    "gpt-6.2-sol",
    "gpt-6.3-astra",
    "gpt-4.1",
]

EXTRACT_UI_JS = """() => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const overflowX = Math.max(0, document.documentElement.scrollWidth - vw);
  const selectors = 'button, a[href], input, textarea, select, [role="button"], [tabindex], canvas';
  const nodes = Array.from(document.querySelectorAll(selectors));
  const elements = [];
  let idx = 0;
  for (const el of nodes) {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) continue;
    if (rect.width < 4 || rect.height < 4) continue;
    if (rect.bottom < 0 || rect.top > vh + 200) continue;
    idx += 1;
    el.setAttribute('data-qa-id', String(idx));
    const tag = el.tagName.toLowerCase();
    const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('value') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
    elements.push({
      id: idx,
      tag,
      type: el.getAttribute('type') || '',
      testid: el.getAttribute('data-testid') || '',
      text,
      disabled: !!el.disabled,
      bbox: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)]
    });
    if (elements.length >= 45) break;
  }
  const bodyText = (document.body ? document.body.innerText : '').trim().replace(/\\s+/g, ' ').slice(0, 1200);
  const hasQr = !!document.querySelector('[data-testid*="qr" i], svg[aria-label*="qr" i], canvas[aria-label*="qr" i], img[alt*="qr" i]');
  return {
    url: window.location.href,
    title: document.title,
    viewport: { width: vw, height: vh },
    overflowX,
    hasQr,
    bodyText,
    elements
  };
}"""

ACTION_SYSTEM_PROMPT = """You are an expert QA playtester testing a live web game in a real browser.
At each step you receive:
- A screenshot of the current screen
- A list of visible interactive DOM elements (each with an integer `id`, `tag`, `testid`, `text`, and `bbox [x,y,w,h]`)
- Recent console/network errors and previous actions taken
- A summary of the game specification

Your goal is to ACTUALLY PLAY THE GAME like a real user:
1. Explore onboarding/start, enter a name if prompted, start a game, make real moves/guesses/clicks across multiple turns, test edge cases (e.g., invalid input or rules modal), and try reaching a round end or game-over/rematch screen.
2. Also check mobile responsiveness at least once using `switch_viewport` ("mobile") if you haven't yet.
3. For HTML5 `<canvas>` games, use `click_xy` or `press_key` as needed.

Reply with ONLY a single valid JSON object (no markdown fences) matching one of these actions:
- {"action": "click", "target_id": <int>, "note": "<brief reason>"}
- {"action": "click_xy", "x": <int>, "y": <int>, "note": "<brief reason>"}
- {"action": "type", "target_id": <int>, "text": "<string>", "press_enter": <bool>, "note": "<brief reason>"}
- {"action": "press_key", "key": "<Playwright key e.g. Enter, Space, ArrowRight, a>", "note": "<brief reason>"}
- {"action": "wait", "ms": <int 500..3000>, "note": "<brief reason>"}
- {"action": "switch_viewport", "viewport": "mobile" | "desktop", "note": "<brief reason>"}
- {"action": "done", "note": "<what you tested and observed>"}
"""

REPORT_SYSTEM_PROMPT = """You are a Senior Game QA Lead and UX Designer writing a comprehensive,
actionable Markdown QA report (`04-codex-qa-report.md`) based on a live browser playtest of a deployed web game.

You are given:
- Real screenshots captured during desktop, mobile, and (if applicable) 2-player Host+Join playtesting
- Exact console errors, uncaught page exceptions, failed network/WebSocket requests, and horizontal overflow measurements
- The step-by-step playtest log and original game specification

Be honest, rigorous, and constructive:
- Any JavaScript console error, uncaught exception, broken button, soft-lock, failed WebSocket/API call, or broken Host+Join room flow MUST be flagged as P0 or P1.
- Only give `verdict: "PASS"` if `p0_count == 0`, `p1_count == 0`, `ux_score >= 8`, and `fun_clarity_score >= 7`.
- Always include concrete, developer-ready reproduction steps and design/layout/ease-of-use suggestions.

STRICT OUTPUT FORMAT:
Start with the heading `# <Game Title> — Codex Live Playtest & QA Report`, IMMEDIATELY followed by
a fenced JSON block tagged ```json qa-verdict matching this exact schema:
```json qa-verdict
{
  "verdict": "PASS" | "NEEDS_FIXES",
  "p0_count": <int>,
  "p1_count": <int>,
  "p2_count": <int>,
  "ux_score": <int 1..10>,
  "fun_clarity_score": <int 1..10>,
  "mobile_score": <int 1..10>,
  "multiplayer_verified": <bool>,
  "summary": "<1-2 sentence bottom-line verdict>"
}
```
Then include these H2 sections:
## Executive Summary
## Severity-Ranked Bugs
## Design, Layout & Ease-of-Use Suggestions
## Mobile & Multiplayer Observations
## Playtest Action & Telemetry Summary
"""


def _api_request(path: str, api_key: str, payload: dict, timeout: int = 180) -> dict:
    req = urllib.request.Request(
        f"{API_BASE}{path}",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "game-factory-codex-playtest/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _extract_text(resp: dict) -> str:
    if isinstance(resp.get("output_text"), str) and resp["output_text"].strip():
        return resp["output_text"].strip()
    chunks: list[str] = []
    for item in resp.get("output", []) or []:
        if item.get("type") == "message":
            for block in item.get("content", []) or []:
                if block.get("type") in ("output_text", "text") and block.get("text"):
                    chunks.append(block["text"])
    return "\n\n".join(chunks).strip()


def _candidate_models(explicit: str | None) -> list[str]:
    out: list[str] = []
    if explicit:
        out.append(explicit)
    env_m = os.environ.get("OPENAI_QA_MODEL", "").strip()
    if env_m and env_m not in out:
        out.append(env_m)
    for m in DEFAULT_QA_MODELS:
        if m not in out:
            out.append(m)
    return out


def _call_openai(api_key: str, models: list[str], instructions: str, input_items: list[dict], max_tokens: int = 1000) -> tuple[str, str]:
    last_err: Exception | None = None
    for model in models:
        payload = {
            "model": model,
            "instructions": instructions,
            "input": input_items,
            "max_output_tokens": max_tokens,
        }
        for attempt in range(2):
            try:
                resp = _api_request("/responses", api_key, payload, timeout=180)
                return model, _extract_text(resp)
            except urllib.error.HTTPError as exc:
                body = exc.read().decode("utf-8", errors="replace")
                last_err = RuntimeError(f"HTTP {exc.code} ({model}): {body[:400]}")
                if exc.code in (400, 404) and any(
                    k in body.lower() for k in ("model", "not found", "does not exist", "unsupported")
                ):
                    break
                if exc.code in (429, 500, 502, 503, 504) and attempt == 0:
                    time.sleep(4)
                    continue
                raise last_err
            except Exception as exc:
                last_err = exc
                if attempt == 0:
                    time.sleep(3)
                    continue
                break
    raise RuntimeError(f"All OpenAI QA models failed. Last error: {last_err}")


def _screenshot_data_url(page: Page, save_path: Path, max_width: int = 960) -> str:
    raw = page.screenshot(type="png", full_page=False)
    save_path.parent.mkdir(parents=True, exist_ok=True)
    save_path.write_bytes(raw)
    img = Image.open(io.BytesIO(raw)).convert("RGB")
    if img.width > max_width:
        ratio = max_width / float(img.width)
        img = img.resize((max_width, max(1, int(img.height * ratio))), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=78)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/jpeg;base64,{b64}"


def _attach_telemetry(page: Page, telemetry: dict, label: str) -> None:
    page.on(
        "console",
        lambda msg: telemetry["console_errors"].append(f"[{label}] {msg.type}: {msg.text}")
        if msg.type == "error"
        else None,
    )
    page.on(
        "pageerror",
        lambda err: telemetry["page_errors"].append(f"[{label}] {err}"),
    )
    page.on(
        "requestfailed",
        lambda req: telemetry["failed_requests"].append(
            f"[{label}] FAILED {req.method} {req.url} ({req.failure})"
        ),
    )
    page.on(
        "response",
        lambda resp: telemetry["failed_requests"].append(
            f"[{label}] HTTP {resp.status} {resp.url}"
        )
        if resp.status >= 400 and not resp.url.endswith("/favicon.ico")
        else None,
    )


def _parse_action_json(text: str) -> dict:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end != -1:
        cleaned = cleaned[start : end + 1]
    return json.loads(cleaned)


def _run_multiplayer_probe(
    browser,
    url: str,
    screenshots_dir: Path,
    telemetry: dict,
) -> tuple[dict, list[tuple[str, str]]]:
    """Attempt a real 2-context Host + Player join probe and capture screenshots."""
    mp_log: dict = {"attempted": True, "room_code": None, "qr_found": False, "player_joined": False, "notes": []}
    captured: list[tuple[str, str]] = []

    host_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    player_ctx = browser.new_context(viewport={"width": 390, "height": 844})
    host_page = host_ctx.new_page()
    player_page = player_ctx.new_page()
    _attach_telemetry(host_page, telemetry, "mp-host")
    _attach_telemetry(player_page, telemetry, "mp-player")

    try:
        host_page.goto(url, wait_until="networkidle", timeout=30000)
        host_page.wait_for_timeout(1200)

        host_btn = host_page.locator(
            '[data-testid="host-game-btn"], button:has-text("Host"), button:has-text("Create Room"), button:has-text("Create Game")'
        ).first
        if host_btn.count() > 0:
            host_btn.click(timeout=5000)
            host_page.wait_for_timeout(2000)
            mp_log["notes"].append("Clicked Host/Create Room button.")
        else:
            mp_log["notes"].append("No dedicated Host/Create Room button matched standard selectors.")

        code_el = host_page.locator('[data-testid="room-code"]').first
        room_code = None
        if code_el.count() > 0:
            room_code = re.sub(r"[^A-Z0-9]", "", (code_el.inner_text() or "").upper())[:8]
        else:
            body_text = host_page.inner_text("body")
            m = re.search(r"\b(?:ROOM|CODE)\s*[:#-]?\s*([A-Z0-9]{4,6})\b", body_text, re.I)
            if m:
                room_code = m.group(1).upper()

        mp_log["room_code"] = room_code
        qr_el = host_page.locator('[data-testid="room-qr"], svg[aria-label*="qr" i], canvas[aria-label*="qr" i], img[alt*="qr" i]').first
        mp_log["qr_found"] = qr_el.count() > 0

        host_shot = _screenshot_data_url(host_page, screenshots_dir / "mp_host_lobby.png")
        captured.append(("Multiplayer Host Lobby (1440x900)", host_shot))

        if room_code:
            join_url = f"{url.rstrip('/')}/?room={room_code}"
            player_page.goto(join_url, wait_until="networkidle", timeout=30000)
            player_page.wait_for_timeout(1200)

            code_in = player_page.locator('[data-testid="join-code-input"], input[placeholder*="code" i]').first
            if code_in.count() > 0 and not (code_in.input_value() or "").strip():
                code_in.fill(room_code)

            name_in = player_page.locator('[data-testid="player-name-input"], input[placeholder*="name" i]').first
            if name_in.count() > 0:
                name_in.fill("CodexQA")

            join_btn = player_page.locator(
                '[data-testid="join-submit-btn"], button:has-text("Join"), button[type="submit"]'
            ).first
            if join_btn.count() > 0:
                join_btn.click(timeout=5000)
                player_page.wait_for_timeout(2200)
                host_page.wait_for_timeout(1000)

            host_text_after = host_page.inner_text("body")
            player_text_after = player_page.inner_text("body")
            if "codexqa" in host_text_after.lower() or room_code.lower() in player_text_after.lower():
                mp_log["player_joined"] = True
                mp_log["notes"].append(f"Player 'CodexQA' joined room {room_code} and synced with host.")
            else:
                mp_log["notes"].append("Join submitted, but 'CodexQA' was not detected on host screen.")

            player_shot = _screenshot_data_url(player_page, screenshots_dir / "mp_player_joined.png")
            captured.append(("Multiplayer Player Phone View (390x844)", player_shot))
            host_after_shot = _screenshot_data_url(host_page, screenshots_dir / "mp_host_after_join.png")
            captured.append(("Multiplayer Host After Player Join", host_after_shot))
        else:
            mp_log["notes"].append("Could not detect a 4-6 char room code on host screen.")
    except Exception as exc:
        mp_log["notes"].append(f"Multiplayer probe exception: {exc}")
    finally:
        host_ctx.close()
        player_ctx.close()

    return mp_log, captured


def main() -> int:
    parser = argparse.ArgumentParser(description="Stage 4: OpenAI + Playwright live game playtester")
    parser.add_argument("--url", required=True, help="Live URL of the deployed game")
    parser.add_argument("--spec", type=Path, required=True, help="Path to 03-final-build-spec.md")
    parser.add_argument("--out", type=Path, required=True, help="Output path for 04-codex-qa-report.md")
    parser.add_argument("--screenshots-dir", type=Path, required=True, help="Directory to save QA screenshots")
    parser.add_argument("--max-steps", type=int, default=12, help="Max interactive playtest turns")
    parser.add_argument("--multiplayer", action="store_true", help="Also run 2-tab Host + Join multiplayer probe")
    parser.add_argument("--model", type=str, default=None, help="Override OpenAI QA model ID")
    args = parser.parse_args()

    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        print("ERROR: OPENAI_API_KEY is not set in the environment.", file=sys.stderr)
        return 2

    spec_text = args.spec.read_text(encoding="utf-8")[:12000] if args.spec.exists() else "(Spec not provided)"
    args.screenshots_dir.mkdir(parents=True, exist_ok=True)
    models = _candidate_models(args.model)

    telemetry: dict = {
        "console_errors": [],
        "page_errors": [],
        "failed_requests": [],
        "overflow_checks": [],
        "steps": [],
    }
    key_screenshots: list[tuple[str, str]] = []
    used_model = models[0]

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        page = context.new_page()
        _attach_telemetry(page, telemetry, "main")

        resp = page.goto(args.url, wait_until="networkidle", timeout=35000)
        http_status = resp.status if resp else 0
        page.wait_for_timeout(1200)

        desktop_state = page.evaluate(EXTRACT_UI_JS)
        telemetry["overflow_checks"].append({"viewport": "desktop-initial", "overflowX": desktop_state["overflowX"]})
        key_screenshots.append(
            ("Initial Desktop Load (1440x900)", _screenshot_data_url(page, args.screenshots_dir / "00_desktop_initial.png"))
        )

        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(600)
        mobile_state = page.evaluate(EXTRACT_UI_JS)
        telemetry["overflow_checks"].append({"viewport": "mobile-initial", "overflowX": mobile_state["overflowX"]})
        key_screenshots.append(
            ("Initial Mobile Load (390x844)", _screenshot_data_url(page, args.screenshots_dir / "01_mobile_initial.png"))
        )

        page.set_viewport_size({"width": 1440, "height": 900})
        page.wait_for_timeout(400)

        for step in range(1, args.max_steps + 1):
            ui = page.evaluate(EXTRACT_UI_JS)
            shot_url = _screenshot_data_url(page, args.screenshots_dir / f"step_{step:02d}.png")

            prompt_text = (
                f"Step {step}/{args.max_steps} | HTTP status: {http_status}\n"
                f"Game Spec Summary:\n{spec_text[:3000]}\n\n"
                f"Current Page State:\n"
                f"- URL: {ui['url']}\n"
                f"- Viewport: {ui['viewport']}\n"
                f"- Horizontal Overflow: {ui['overflowX']}px\n"
                f"- Visible Text: {ui['bodyText']}\n"
                f"- Interactive Elements:\n{json.dumps(ui['elements'], indent=1)}\n\n"
                f"Previous Steps:\n{json.dumps(telemetry['steps'][-6:], indent=1)}\n"
                f"Errors so far: console={len(telemetry['console_errors'])}, "
                f"pageerror={len(telemetry['page_errors'])}, failed_net={len(telemetry['failed_requests'])}\n"
                "Choose your next single JSON action."
            )

            used_model, raw_reply = _call_openai(
                api_key,
                models,
                ACTION_SYSTEM_PROMPT,
                [
                    {
                        "role": "user",
                        "content": [
                            {"type": "input_text", "text": prompt_text},
                            {"type": "input_image", "image_url": shot_url},
                        ],
                    }
                ],
                max_tokens=300,
            )

            try:
                act = _parse_action_json(raw_reply)
            except Exception as exc:
                telemetry["steps"].append({"step": step, "error": f"Unparseable model action: {exc}", "raw": raw_reply[:200]})
                break

            action_type = act.get("action")
            step_record = {"step": step, **act, "result": "ok"}

            try:
                if action_type == "done":
                    telemetry["steps"].append(step_record)
                    key_screenshots.append((f"Final Playtest State (Step {step})", shot_url))
                    break
                elif action_type == "click":
                    tid = act.get("target_id")
                    page.locator(f'[data-qa-id="{tid}"]').first.click(timeout=5000)
                    page.wait_for_timeout(900)
                elif action_type == "click_xy":
                    page.mouse.click(float(act["x"]), float(act["y"]))
                    page.wait_for_timeout(900)
                elif action_type == "type":
                    tid = act.get("target_id")
                    loc = page.locator(f'[data-qa-id="{tid}"]').first
                    loc.click(timeout=5000)
                    loc.fill(str(act.get("text", "")), timeout=5000)
                    if act.get("press_enter"):
                        loc.press("Enter")
                    page.wait_for_timeout(900)
                elif action_type == "press_key":
                    page.keyboard.press(str(act.get("key", "Space")))
                    page.wait_for_timeout(700)
                elif action_type == "wait":
                    page.wait_for_timeout(min(3000, max(500, int(act.get("ms", 1000)))))
                elif action_type == "switch_viewport":
                    vp = act.get("viewport", "mobile")
                    if vp == "mobile":
                        page.set_viewport_size({"width": 390, "height": 844})
                    else:
                        page.set_viewport_size({"width": 1440, "height": 900})
                    page.wait_for_timeout(600)
                    ov = page.evaluate("() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth)")
                    telemetry["overflow_checks"].append({"viewport": f"step-{step}-{vp}", "overflowX": ov})
                else:
                    step_record["result"] = f"unknown action: {action_type}"
            except Exception as exc:
                step_record["result"] = f"action error: {str(exc)[:220]}"

            telemetry["steps"].append(step_record)
            if step in (3, 7, args.max_steps):
                after_url = _screenshot_data_url(page, args.screenshots_dir / f"key_step_{step:02d}.png")
                key_screenshots.append((f"Gameplay Snapshot (After Step {step})", after_url))

        context.close()

        mp_log: dict = {"attempted": False}
        if args.multiplayer:
            mp_log, mp_shots = _run_multiplayer_probe(browser, args.url, args.screenshots_dir, telemetry)
            key_screenshots.extend(mp_shots)

        browser.close()

    selected_shots = key_screenshots[:7]
    report_content: list[dict] = [
        {
            "type": "input_text",
            "text": (
                f"Live URL Tested: {args.url}\n"
                f"Initial HTTP Status: {http_status}\n"
                f"Multiplayer Mode Tested: {args.multiplayer}\n\n"
                f"=== TELEMETRY ===\n"
                f"Console Errors ({len(telemetry['console_errors'])}):\n{json.dumps(telemetry['console_errors'][:25], indent=2)}\n\n"
                f"Uncaught Page Errors ({len(telemetry['page_errors'])}):\n{json.dumps(telemetry['page_errors'][:25], indent=2)}\n\n"
                f"Failed Network/WebSocket Requests ({len(telemetry['failed_requests'])}):\n{json.dumps(telemetry['failed_requests'][:25], indent=2)}\n\n"
                f"Horizontal Overflow Checks:\n{json.dumps(telemetry['overflow_checks'], indent=2)}\n\n"
                f"Multiplayer Probe Result:\n{json.dumps(mp_log, indent=2)}\n\n"
                f"Interactive Playtest Action Trace:\n{json.dumps(telemetry['steps'], indent=2)}\n\n"
                f"=== ORIGINAL BUILD SPEC (03-final-build-spec.md) ===\n{spec_text}\n\n"
                "Below are the captured screenshots in chronological order. "
                "Write the comprehensive Markdown QA report (`04-codex-qa-report.md`) with the required `json qa-verdict` block."
            ),
        }
    ]
    for label, data_url in selected_shots:
        report_content.append({"type": "input_text", "text": f"Screenshot: {label}"})
        report_content.append({"type": "input_image", "image_url": data_url})

    used_model, report_md = _call_openai(
        api_key,
        models,
        REPORT_SYSTEM_PROMPT,
        [{"role": "user", "content": report_content}],
        max_tokens=4500,
    )

    header = (
        f"<!-- Generated by codex_playtest.py | model: {used_model} | url: {args.url} | "
        f"console_errors: {len(telemetry['console_errors'])} | page_errors: {len(telemetry['page_errors'])} | "
        f"failed_requests: {len(telemetry['failed_requests'])} -->\n\n"
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(header + report_md.strip() + "\n", encoding="utf-8")

    print(
        json.dumps(
            {
                "ok": True,
                "model": used_model,
                "report_path": str(args.out),
                "steps_executed": len(telemetry["steps"]),
                "console_errors": len(telemetry["console_errors"]),
                "page_errors": len(telemetry["page_errors"]),
                "failed_requests": len(telemetry["failed_requests"]),
                "multiplayer": mp_log,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
