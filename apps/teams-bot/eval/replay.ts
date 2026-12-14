/**
 * M1: replay mode - Clarus hears a saved transcript as if it were live.
 *
 * Uses the REAL product code: the same Nudger (the brain that judges each
 * condition as the conversation goes) and the same ledger-core step that
 * turns the final board into ledger entries. Nothing is posted anywhere
 * and the company ledger file is NOT touched: entries are built in memory.
 *
 * Differences from a live call, by design:
 *   - Clarus judges every `every` lines (live: every caption line), always
 *     with the same 40-line window the live bot uses. Fewer calls = cheaper.
 *   - Nobody answers Clarus's nudges, so this measures how well it LISTENS
 *     and RECORDS, not how much its nudges change the meeting.
 */
import { Nudger } from '../src/lib/Nudger';
import type { Condition } from '../src/conditions';
import type { LedgerEntry } from '../src/lib/Ledger';
import { AnswerKey, Transcript } from './types';

// Plain CommonJS module shared with the hosted hub (see lib/Ledger.ts)
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ledgerCore = require('../src/lib/ledger-core.js') as {
    entriesFromRecord(record: unknown, recordFile: string | null): LedgerEntry[];
};

/** The live bot judges against the last 40 caption lines (gate.ts) */
export const WINDOW = 40;

export type ReplayResult = {
    meetingId: string;
    /** key decision id -> the ledger entry Clarus produced for its topic */
    entries: Record<string, LedgerEntry>;
    /** The board as it ended (status, note, evidence...) per key decision id */
    board: Record<string, Condition>;
    judgeCalls: number;
    seconds: number;
};

export const replayMeeting = async (args: {
    transcript: Transcript,
    key: AnswerKey,
    apiKey: string,
    every: number,
    onProgress?: (done: number, total: number) => void,
}): Promise<ReplayResult> => {
    const { transcript, key, apiKey } = args;
    const every = Math.max(1, Math.floor(args.every));
    const started = Date.now();

    // Brief Clarus exactly as an owner would: one condition per TOPIC.
    const conditions: Condition[] = key.decisions.map((d, i) => ({ id: `c${i}`, label: d.topic, status: 'open', nudges: 0 }));
    const keyIdFor = new Map(conditions.map((c, i) => [c.id, key.decisions[i].id]));
    const nudger = new Nudger({ botId: `eval-${transcript.id}`.slice(0, 60), apiKey, conditions });
    nudger.setContext(`Recorded meeting: ${transcript.title}.`);

    const lines = transcript.lines;
    let judgeCalls = 0;
    const checkpoints: number[] = [];
    for (let i = every - 1; i < lines.length; i += every) checkpoints.push(i);
    if (checkpoints[checkpoints.length - 1] !== lines.length - 1) checkpoints.push(lines.length - 1);

    for (const [n, i] of checkpoints.entries()) {
        const window = lines.slice(Math.max(0, i + 1 - WINDOW), i + 1).map((l) => ({ speaker: l.speaker, text: l.text }));
        const elapsedMinutes = (lines[i].t - lines[0].t) / 60;
        await nudger.decide({
            transcript: window,
            time: { scheduledMinutes: transcript.minutes, remainingMinutes: Math.round(transcript.minutes - elapsedMinutes) },
        });
        judgeCalls++;
        args.onProgress?.(n + 1, checkpoints.length);
    }

    // The same step the product runs when a meeting ends (no model wording,
    // no write to the company ledger).
    const record = {
        id: transcript.id,
        meetingName: transcript.title,
        project: 'Test bench',
        conditions,
        events: [],
        endedAt: new Date().toISOString(),
    };
    const built = ledgerCore.entriesFromRecord(record, null);
    const entries: Record<string, LedgerEntry> = {};
    const board: Record<string, Condition> = {};
    for (const entry of built) {
        const conditionId = entry.id.slice(`${transcript.id}-`.length);
        const keyId = keyIdFor.get(conditionId);
        if (keyId) entries[keyId] = entry;
    }
    for (const c of conditions) {
        const keyId = keyIdFor.get(c.id);
        if (keyId) board[keyId] = c;
    }
    return { meetingId: transcript.id, entries, board, judgeCalls, seconds: (Date.now() - started) / 1000 };
};
