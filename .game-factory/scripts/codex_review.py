#!/usr/bin/env python3
"""Stage 2 Bridge: Send Gemini's game plan to OpenAI (ChatGPT/Codex) for independent
online research, player sentiment analysis, and mechanical/UX recommendations.

Uses the OpenAI Responses API with the built-in `web_search` tool via Python stdlib.
Requires OPENAI_API_KEY in the environment (never logged or printed).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

API_BASE = "https://api.openai.com/v1"
DEFAULT_REVIEW_MODELS = [
    "gpt-6.2-sol",
    "gpt-6.3-astra",
    "gpt-6.1-terra",
    "gpt-4.1",
]

SYSTEM_PROMPT = """You are a Senior Game Designer, UX Researcher, and Codex Technical Reviewer.
You have received an initial web game plan written by another AI team (Gemini).
Your job is to perform INDEPENDENT live web research and deliver a candid, high-signal
Markdown design review that will make this game dramatically more fun, replayable,
and effortless to play.

Required Research Steps (use your web_search tool):
1. Search for top-rated games in this genre and real player discussions (Reddit, BoardGameGeek,
   itch.io, app reviews, game design postmortems).
2. Identify what players LOVE (memorable moments, tension, comeback mechanics, social hooks)
   and what players HATE ("fun killers", dead downtime, confusing rules, snowballing leaders,
   clunky mobile controls, multiplayer drop-off).
3. Look for clever, proven game mechanics that fit a browser-based web game without
   ballooning scope.

Output Requirements (STRICT Markdown with these exact H2 headings):
# <Game Title> — Codex Independent Research & Design Review

## Player Sentiment & Research Findings
Summarize concrete insights from real player feedback and similar hit games, citing URLs inline.

## High-Impact Mechanical Upgrades
Rank 5–8 specific, actionable game mechanic recommendations by Fun Impact vs. Implementation Effort.
Be concrete (exact rules, twists, timers, comeback mechanics, scoring hooks — not vague advice).

## Potential Failure Modes & Edge Cases
List the biggest ways this game could break, bore players, stall in multiplayer, or confuse first-timers,
along with concrete fixes.

## UI/UX & Onboarding Recommendations
Specific layout, first-10-seconds onboarding, mobile thumb ergonomics, feedback/juice, and (if applicable)
Host + Join / QR code lobby recommendations.

## Consulted Web Sources
Bulleted markdown list of the key web sources you consulted (`- [Title](https://...) — takeaway`).
"""


def _api_request(method: str, path: str, api_key: str, payload: dict | None = None, timeout: int = 180) -> dict:
    url = f"{API_BASE}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "game-factory-codex-bridge/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _extract_response_text(resp: dict) -> tuple[str, list[str]]:
    """Extract assistant markdown text and any consulted web search URLs from a Responses API payload."""
    parts: list[str] = []
    sources: list[str] = []

    if isinstance(resp.get("output_text"), str) and resp["output_text"].strip():
        parts.append(resp["output_text"].strip())

    for item in resp.get("output", []) or []:
        itype = item.get("type")
        if itype == "web_search_call":
            action = item.get("action") or {}
            for src in action.get("sources") or []:
                u = src.get("url") if isinstance(src, dict) else None
                if u and u not in sources:
                    sources.append(u)
        elif itype == "message" and not parts:
            for block in item.get("content", []) or []:
                if block.get("type") in ("output_text", "text") and block.get("text"):
                    parts.append(block["text"])
                for ann in block.get("annotations", []) or []:
                    u = ann.get("url")
                    if u and u not in sources:
                        sources.append(u)
        elif itype == "message":
            for block in item.get("content", []) or []:
                for ann in block.get("annotations", []) or []:
                    u = ann.get("url")
                    if u and u not in sources:
                        sources.append(u)

    return "\n\n".join(p.strip() for p in parts if p.strip()).strip(), sources


def _candidate_models(explicit: str | None) -> list[str]:
    models: list[str] = []
    if explicit:
        models.append(explicit)
    env_model = os.environ.get("OPENAI_REVIEW_MODEL", "").strip()
    if env_model and env_model not in models:
        models.append(env_model)
    for m in DEFAULT_REVIEW_MODELS:
        if m not in models:
            models.append(m)
    return models


def call_responses_with_fallback(
    api_key: str,
    payload_builder,
    models: list[str],
    timeout: int = 240,
) -> tuple[str, dict]:
    last_err: Exception | None = None
    for model in models:
        payload = payload_builder(model)
        for attempt in range(2):
            try:
                resp = _api_request("POST", "/responses", api_key, payload, timeout=timeout)
                return model, resp
            except urllib.error.HTTPError as exc:
                body = exc.read().decode("utf-8", errors="replace")
                last_err = RuntimeError(f"HTTP {exc.code} for model {model}: {body[:500]}")
                if exc.code in (400, 404) and any(
                    k in body.lower() for k in ("model", "not found", "does not exist", "unsupported")
                ):
                    if "include" in body.lower() and "include" in payload:
                        payload.pop("include", None)
                        continue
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
    raise RuntimeError(f"All OpenAI candidate models failed. Last error: {last_err}")


def test_connection(api_key: str, explicit_model: str | None) -> int:
    models = _candidate_models(explicit_model)
    used_model, resp = call_responses_with_fallback(
        api_key,
        lambda m: {
            "model": m,
            "input": "Reply with the exact string: CODEX_BRIDGE_OK",
            "max_output_tokens": 32,
        },
        models,
        timeout=45,
    )
    text, _ = _extract_response_text(resp)
    print(json.dumps({"ok": True, "model": used_model, "reply": text[:100]}))
    return 0


def run_review(plan_path: Path, out_path: Path, explicit_model: str | None, strict_retry: bool) -> int:
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        print("ERROR: OPENAI_API_KEY is not set in the environment.", file=sys.stderr)
        return 2

    plan_text = plan_path.read_text(encoding="utf-8")
    extra_note = (
        "\n\nIMPORTANT: Ensure EVERY required H2 heading is included verbatim and include "
        "real https:// citations from your web searches."
        if strict_retry
        else ""
    )

    user_prompt = (
        "Here is Gemini's initial web game plan (`01-game-plan-v1.md`). "
        "Search the web for real player feedback and engaging mechanics in this genre, "
        "then produce the comprehensive Markdown design review.\n\n"
        "--- BEGIN 01-game-plan-v1.md ---\n"
        f"{plan_text}\n"
        "--- END 01-game-plan-v1.md ---"
        f"{extra_note}"
    )

    models = _candidate_models(explicit_model)

    def build_payload(model: str) -> dict:
        return {
            "model": model,
            "instructions": SYSTEM_PROMPT,
            "input": user_prompt,
            "tools": [{"type": "web_search"}],
            "include": ["web_search_call.action.sources"],
            "max_output_tokens": 6000,
        }

    used_model, resp = call_responses_with_fallback(api_key, build_payload, models, timeout=240)
    md, sources = _extract_response_text(resp)
    if not md:
        print("ERROR: OpenAI returned an empty review.", file=sys.stderr)
        return 1

    if "## Consulted Web Sources" not in md:
        md += "\n\n## Consulted Web Sources\n"
        if sources:
            for u in sources:
                md += f"- {u}\n"
        else:
            md += "- (No external source URLs returned in tool metadata)\n"
    elif sources and "http" not in md.split("## Consulted Web Sources", 1)[1]:
        md += "\n" + "\n".join(f"- {u}" for u in sources) + "\n"

    header_comment = f"<!-- Generated by codex_review.py | model: {used_model} | sources: {len(sources)} -->\n\n"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(header_comment + md.strip() + "\n", encoding="utf-8")

    print(
        json.dumps(
            {
                "ok": True,
                "model": used_model,
                "output_path": str(out_path),
                "chars": len(md),
                "sources_found": len(sources),
            }
        )
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Stage 2: OpenAI/Codex independent game design review")
    parser.add_argument("--plan", type=Path, help="Path to 01-game-plan-v1.md")
    parser.add_argument("--out", type=Path, help="Output path for 02-codex-design-review.md")
    parser.add_argument("--model", type=str, default=None, help="Override OpenAI model ID")
    parser.add_argument("--strict-retry", action="store_true", help="Reinforce strict heading & citation requirements")
    parser.add_argument("--test-connection", action="store_true", help="Verify OPENAI_API_KEY connectivity only")
    args = parser.parse_args()

    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        print("ERROR: OPENAI_API_KEY is not set in the environment.", file=sys.stderr)
        return 2

    if args.test_connection:
        return test_connection(api_key, args.model)

    if not args.plan or not args.out:
        parser.error("--plan and --out are required unless --test-connection is used.")
    if not args.plan.exists():
        print(f"ERROR: Plan file not found: {args.plan}", file=sys.stderr)
        return 2

    return run_review(args.plan, args.out, args.model, args.strict_retry)


if __name__ == "__main__":
    raise SystemExit(main())
