/**
 * Shared shapes for the Clarus test bench (see eval/README.md).
 *
 * A Transcript is a meeting as Clarus would have heard it, line by line.
 * An AnswerKey is what a perfect Clarus ledger for that meeting contains,
 * written (or checked) by a person. The bench briefs Clarus with each
 * key decision's TOPIC (never its outcome), replays the transcript and
 * compares the ledger Clarus produces with the key.
 */

export type TranscriptLine = {
    speaker: string;
    text: string;
    /** Seconds from the start of the meeting (0 when the source has no timings) */
    t: number;
};

export type Transcript = {
    id: string;
    source: 'ami' | 'meetingbank' | 'own';
    title: string;
    /** Meeting length in minutes (from timings, or estimated from word count) */
    minutes: number;
    lines: TranscriptLine[];
    /** Where the material came from, for attribution */
    attribution: string;
};

/** The ledger statuses Clarus uses (lib/Ledger.ts) */
export type KeyStatus = 'decided' | 'needs-approval' | 'conditional' | 'not-agreed' | 'unclear';

export type KeyDecision = {
    /** Stable id inside this key, e.g. "d1" */
    id: string;
    /** What Clarus is briefed with: a neutral topic that does NOT give the outcome
     *  ("Selling price of the remote"). Empty until drafted. */
    topic: string;
    /** What actually happened, in one line ("The remote will sell for 25 Euro") */
    statement: string;
    /** What a perfect ledger records for this topic */
    status: KeyStatus;
    /** What a conditional / needs-approval entry is waiting on ('' otherwise) */
    condition?: string;
    owner?: string;
    reason?: string;
    /** A DECOY: a real topic from a different meeting that was NOT settled in
     *  this one. Clarus must leave it open; logging it is a false entry. */
    decoy?: boolean;
    /** Where this decision comes from in the source data (MeetingBank item uid) */
    ref?: string;
};

export type AnswerKey = {
    meetingId: string;
    source: Transcript['source'];
    /** false = machine draft, not yet checked by a person */
    reviewed: boolean;
    reviewedBy?: string;
    /** How the draft was made, so nobody mistakes a guess for a label */
    draftedBy: string;
    decisions: KeyDecision[];
    /** Real decisions in this meeting that were left out of the brief (Clarus
     *  takes at most 5 topics). Kept for a future "unbriefed decisions" score. */
    unbriefed?: string[];
    notes?: string;
};
