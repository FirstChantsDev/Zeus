/**
 * M4: the scorer - compares what Clarus logged with the answer key.
 *
 * Statuses are compared in three groups, because the ledger's first,
 * model-free step cannot tell a plain condition from a named approver:
 *   settled   = decided
 *   held      = conditional, needs-approval
 *   open      = not-agreed, unclear (nothing logged as agreed)
 *
 * Scores (all 0-1, higher is better):
 *   caught        real decisions (settled or held in the key) that Clarus did not leave open
 *   precision     of everything Clarus logged as settled/held, the share that really was
 *   statusRight   decisions whose group matches the key exactly
 *   proofReal     logged entries whose every quote really appears in the transcript
 *   deciderReal   named deciders who actually spoke in the meeting
 */
import type { LedgerEntry } from '../src/lib/Ledger';
import { AnswerKey, KeyStatus, Transcript } from './types';
import { ReplayResult } from './replay';

export type Group = 'settled' | 'held' | 'open';
export const groupOf = (status: string): Group =>
    status === 'decided' ? 'settled' : (status === 'conditional' || status === 'needs-approval') ? 'held' : 'open';

export type DecisionRow = {
    id: string;
    topic: string;
    decoy: boolean;
    expected: KeyStatus;
    got: string;
    correct: boolean;
    /** What went wrong, in words, for the misses list */
    miss: '' | 'missed decision' | 'false entry' | 'wrong status';
    proofReal: boolean | null;
    deciderReal: boolean | null;
    note: string;
    quotes: string[];
};

export type MeetingScore = {
    meetingId: string;
    rows: DecisionRow[];
    counts: { real: number, caught: number, logged: number, falseEntries: number, statusRight: number, scored: number, proofChecked: number, proofReal: number, deciderChecked: number, deciderReal: number };
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Does this quote really appear in the transcript (allowing small caption differences)? */
export const quoteInTranscript = (quote: string, transcript: Transcript): boolean => {
    const q = norm(quote);
    if (!q) return false;
    const lines = transcript.lines.map((l) => norm(l.text));
    const joined = lines.join(' ');
    if (joined.includes(q)) return true;
    const qTokens = q.split(' ');
    if (qTokens.length < 3) return false;
    // 85% of the quote's words, in a window of up to six consecutive lines
    for (let i = 0; i < lines.length; i++) {
        const windowTokens = new Set(lines.slice(i, i + 6).join(' ').split(' '));
        const hit = qTokens.filter((t) => windowTokens.has(t)).length;
        if (hit / qTokens.length >= 0.85) return true;
    }
    return false;
};

export const scoreMeeting = (key: AnswerKey, replay: ReplayResult, transcript: Transcript): MeetingScore => {
    const speakers = new Set(transcript.lines.map((l) => norm(l.speaker)));
    const anonymous = speakers.size <= 1; // MeetingBank: no names to check against
    const counts = { real: 0, caught: 0, logged: 0, falseEntries: 0, statusRight: 0, scored: 0, proofChecked: 0, proofReal: 0, deciderChecked: 0, deciderReal: 0 };
    const rows: DecisionRow[] = [];

    for (const d of key.decisions) {
        if (!d.topic.trim()) continue; // not briefed
        if (!d.decoy && d.status === 'unclear' && !key.reviewed) continue; // draft key could not tell
        const entry: LedgerEntry | undefined = replay.entries[d.id];
        const got = entry ? entry.status : 'not-agreed';
        const expectedGroup = d.decoy ? 'open' : groupOf(d.status);
        const gotGroup = groupOf(got);
        const isReal = !d.decoy && expectedGroup !== 'open';
        const logged = gotGroup !== 'open';
        counts.scored++;
        if (isReal) counts.real++;
        if (isReal && logged) counts.caught++;
        if (logged) counts.logged++;
        if (logged && !isReal) counts.falseEntries++;
        const correct = expectedGroup === gotGroup;
        if (correct) counts.statusRight++;

        const quotes = (entry?.proof || []).filter((p) => p.source === 'meeting').map((p) => p.quote);
        let proofReal: boolean | null = null;
        if (logged && quotes.length) {
            proofReal = quotes.every((q) => quoteInTranscript(q, transcript));
            counts.proofChecked++;
            if (proofReal) counts.proofReal++;
        }
        let deciderReal: boolean | null = null;
        if (logged && entry?.decider && !anonymous) {
            deciderReal = speakers.has(norm(entry.decider));
            counts.deciderChecked++;
            if (deciderReal) counts.deciderReal++;
        }
        const miss: DecisionRow['miss'] = correct ? ''
            : isReal && !logged ? 'missed decision'
            : !isReal && logged ? 'false entry'
            : 'wrong status';
        rows.push({
            id: d.id, topic: d.topic, decoy: Boolean(d.decoy), expected: d.decoy ? 'not-agreed' : d.status, got, correct, miss,
            proofReal, deciderReal, note: replay.board[d.id]?.note || '', quotes,
        });
    }
    return { meetingId: key.meetingId, rows, counts };
};

export type Totals = MeetingScore['counts'] & { meetings: number, judgeCalls: number, seconds: number, inputTokens: number, outputTokens: number };

export const ratio = (a: number, b: number) => (b ? a / b : NaN);

export const summarise = (t: Totals) => ({
    caught: ratio(t.caught, t.real),
    precision: ratio(t.caught, t.caught + t.falseEntries),
    statusRight: ratio(t.statusRight, t.scored),
    proofReal: ratio(t.proofReal, t.proofChecked),
    deciderReal: ratio(t.deciderReal, t.deciderChecked),
});
