// Claude Code Stop hook. When a slide deck that claude/bin/deck-view has shown changed since
// its last render, and this session's transcript names it, the hook blocks the stop once
// (exit 2) and asks for a new render, so the user sees each deck edit without asking. The
// user asked for this on 2026-11-19 after asking "slides" after every deck edit. It is a
// reminder, not a gate: a stop that continues from a Stop hook passes. A deck no session has
// shown with deck-view is not watched. It fails open: a state or transcript it cannot read
// lets the stop through, with the reason on stderr.
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { sha256, shown } from "../bin/deck-view.js";

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `transcript` names `deck`: its file name after a path separator, quote, space or
 * line start, and not followed by more of a name, so old-talk.pptx does not name talk.pptx.
 * A deck of the same name in another folder still matches; the hook then asks for one render. */
export const names = (transcript, deck) => {
  const base = basename(deck);
  if (!transcript.includes(base)) return false;
  return new RegExp(`(?:^|[/\\s"'\`])${escape(base)}(?![\\w.-])`, "m").test(transcript);
};

/** The shown decks that changed since their last render and that `transcript` names. */
export function staleDecks(state, transcript) {
  return Object.entries(state).filter(([deck, hash]) =>
    existsSync(deck) && names(transcript, deck) && sha256(deck) !== hash).map(([deck]) => deck);
}

/** Evaluates a Stop hook payload in-process. Returns `{ block: boolean, reason?: string }`. */
export function checkDeckView(input) {
  if (!input || input.stop_hook_active || typeof input.transcript_path !== "string" || !existsSync(input.transcript_path)) {
    return { block: false };
  }
  let stale;
  try {
    const state = shown();
    const existing = Object.entries(state).filter(([deck]) => existsSync(deck));
    // Most sessions never render a deck (or no shown deck still exists): skip reading the transcript.
    stale = existing.length === 0
      ? []
      : staleDecks(Object.fromEntries(existing), readFileSync(input.transcript_path, "utf8"));
  } catch (error) {
    process.stderr.write(`deck-view hook skipped: ${error.message}\n`);
    return { block: false };
  }
  if (stale.length > 0) {
    return {
      block: true,
      reason:
        `A slide deck changed since it was last shown (deck-view hook):\n${stale.map((deck) => `- ${deck}`).join("\n")}\n`
        + "For each, run `deck-view '<path>'` and show the page it prints with the T3 html_render tool "
        + "(path argument, height 474). Then end the turn as planned.",
    };
  }
  return { block: false };
}

if (import.meta.main) {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const result = checkDeckView(input);
  if (result.block) {
    process.stderr.write(`${result.reason}\n`);
    process.exit(2);
  }
}
