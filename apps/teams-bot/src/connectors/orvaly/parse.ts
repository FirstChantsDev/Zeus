import { createHash } from "node:crypto";
import type { TranscriptChunk } from "./types";

/** Pull text out of an MCP tool result (content blocks). */
export function resultText(result: any): string {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  return blocks.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n");
}

function hash(s: string) {
  return createHash("sha1").update(s).digest("hex").slice(0, 16);
}

/** Orvaly's `from` marks WHERE a line came from (a guest), not who said it. */
const ORIGIN_MARKERS = new Set(["guest", "team", "agent", "member"]);

function fromObject(o: any): TranscriptChunk | null {
  const text = o?.text ?? o?.message ?? o?.content ?? o?.utterance;
  if (typeof text !== "string" || !text.trim()) return null;
  // `who` is Orvaly's documented speaker field (listen_call / read_call).
  const from = typeof o?.from === "string" && !ORIGIN_MARKERS.has(o.from.toLowerCase()) ? o.from : undefined;
  const speaker = o?.who ?? o?.speaker ?? o?.speakerName ?? o?.name ?? o?.author ?? from;
  // Orvaly's `at` is epoch milliseconds (live, 4 Dec); the cockpit and the
  // record expect an ISO time, so a bare number must be converted.
  const rawTs = o?.ts ?? o?.timestamp ?? o?.time ?? o?.at;
  const ts = typeof rawTs === "number" || (typeof rawTs === "string" && /^\d{12,}$/.test(rawTs))
    ? new Date(Number(rawTs)).toISOString()
    : rawTs;
  const id = o?.id ?? o?.seq ?? hash(`${speaker ?? ""}|${ts ?? ""}|${text}`);
  const origin = typeof o?.from === "string" ? o.from.toLowerCase() : undefined;
  const line = typeof o?.line === "string" ? o.line : undefined;
  const agentOwner = typeof o?.agent?.owner === "string" ? o.agent.owner : undefined;
  return { id: String(id), speaker: speaker ? String(speaker) : undefined, text: text.trim(), ts: ts ? String(ts) : undefined, origin, line, agentOwner };
}

/**
 * ASSUMPTION: Orvaly's real output format is unpublished. This parser accepts
 * (1) JSON array, (2) JSON object with segments/messages/transcript/events/lines,
 * (3) plain lines like "Name: text". Replace once docs/orvaly-tools.md is real.
 */
export function parseTranscript(result: any): TranscriptChunk[] {
  const raw = resultText(result).trim();
  if (!raw) return [];
  try {
    const j = JSON.parse(raw);
    // listen_call returns "the talk and chat since your last listen" - so
    // gather EVERY known list, not just the first: taking only one (or none,
    // for unrecognised names) leaves Clarus silently deaf to half the room.
    const keys = ["talk", "chat", "lines", "segments", "messages", "transcript", "events", "items"];
    const arr = Array.isArray(j)
      ? j
      : keys.flatMap((k) => (Array.isArray(j?.[k]) ? j[k] : []));
    const list = arr.length || Array.isArray(j) ? arr : [j];
    return (list as any[]).map(fromObject).filter((x): x is TranscriptChunk => !!x);
  } catch {
    /* plain text */
  }
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const m = line.match(/^(?:\[([^\]]+)\]\s*)?([^:]{1,40}):\s+(.+)$/);
    const speaker = m?.[2];
    const text = m ? m[3] : line;
    return { id: hash(line), speaker, text, ts: m?.[1] };
  });
}

/**
 * Pull one named field out of a tool result. Orvaly answers with a JSON
 * object in a text block; the regex is the fallback for a wrapped or
 * prose-padded answer.
 */
export function readField(result: any, name: string): string | undefined {
  const raw = resultText(result).trim();
  if (!raw) return undefined;
  try {
    const j = JSON.parse(raw);
    const direct = j?.[name];
    if (typeof direct === 'string' && direct) return direct;
    if (typeof direct === 'number') return String(direct);
  } catch {
    /* fall through to the regex */
  }
  const m = raw.match(new RegExp(`"${name}"\\s*:\\s*"([^"]+)"`));
  return m?.[1];
}

/**
 * How many talk/chat lines a JSON reply carries, read or not - so "lines
 * came but none could be read" counts real lines only. A bare text match
 * also hit the `addressed` object's "text" and cried wolf (live, 4 Dec).
 */
export function rawLineCount(result: any): number {
  try {
    const j = JSON.parse(resultText(result).trim());
    if (Array.isArray(j)) return j.length;
    return ["talk", "chat", "lines", "segments", "messages", "transcript", "events", "items"]
      .reduce((n, k) => n + (Array.isArray(j?.[k]) ? j[k].length : 0), 0);
  } catch {
    return 0;
  }
}

/**
 * Orvaly's own "this was said to the agent" signal. Orvaly stitches the
 * address back together across transcript lines (live, 4 Dec: talk had
 * "Clarus." and "Can you recap all the decisions..." as two lines, while
 * `addressed.text` held the whole sentence). The `id` is what say_in_call's
 * reply_to expects.
 */
export function readAddressed(result: any): { id: string; by?: string; text: string } | null {
  try {
    const a = JSON.parse(resultText(result).trim())?.addressed;
    if (a && typeof a.id === "string" && typeof a.text === "string" && a.text.trim()) {
      return { id: a.id, by: typeof a.by === "string" ? a.by : undefined, text: a.text.trim() };
    }
  } catch {
    /* plain-text reply: no address */
  }
  return null;
}

/** The seat join_call hands back, to pass to every other call tool. */
export const readSeat = (result: any) => readField(result, 'seat');

/** The marker listen_call returns, so the next listen asks only for new lines. */
export const readSince = (result: any) => readField(result, 'since');

/** Does the text say the call is over / not being transcribed? */
/**
 * The status fields of a JSON reply, or null for a plain-text one. The real
 * listen_call answers with `state`, `transcription` and `end_reason` (seen
 * live on 4 Dec: {"state":"admitted","transcription":"off","end_reason":null,...}).
 */
function statusOf(result: any): { state?: string; transcription?: string; end_reason?: unknown; next?: string } | null {
  try {
    const j = JSON.parse(resultText(result).trim());
    return j && typeof j === "object" && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}

/**
 * The phrase match is only for plain-text replies. On a JSON reply it would
 * also scan the TALK - so someone saying "the meeting has ended" would make
 * Clarus walk out mid-call. Trust the status fields instead.
 */
export function isCallEnded(result: any): boolean {
  const s = statusOf(result);
  // Live end of call, 4 Dec: {"state":"ended","end_reason":"call_ended","next":"stop"}.
  // `next: "stop"` is Orvaly telling the agent outright to stop listening.
  if (s) return s.state === "ended" || s.state === "left" || s.next === "stop"
    || (s.end_reason != null && s.end_reason !== "");
  return /call (has )?ended|meeting (has )?ended|not in a call/i.test(resultText(result));
}
export function isNotTranscribing(result: any): boolean {
  const s = statusOf(result);
  if (s) return typeof s.transcription === "string" && s.transcription.toLowerCase() !== "on";
  return /not (being )?transcrib|transcription (has )?not started|recording (is )?paused/i.test(resultText(result));
}
