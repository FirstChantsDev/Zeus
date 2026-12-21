/**
 * Clarus's own scorecard for one call (16 Dec, Calvin: "eval you and your
 * performance - amount of times you nudge etc."). Built only from the
 * meeting record's events, so it costs nothing and works on any saved
 * record: decisions closed and how fast, nudges, recaps, questions put to
 * Clarus and whether each got a reply, and the follow-ups sent.
 */
type Ev = { at: string, type: string, detail: string, data?: Record<string, unknown> };
type Rec = { meetingName?: string, durationMinutes?: number, scheduledMinutes?: number, briefedAt?: string, endedAt?: string, events?: Ev[], conditions?: Array<Record<string, unknown>> };

/** A question counts as answered when Clarus posts within this long. */
const ANSWER_WINDOW_MS = 90_000;

export type Scorecard = {
    meeting: string,
    minutes: number | null,
    decisions: { briefed: number, added: number, closed: number, open: number, avgMinutesToClose: number | null },
    nudges: number,
    nudgesPer10Min: number | null,
    recaps: number,
    questions: { heard: number, answered: number, missed: string[], avgSecondsToAnswer: number | null },
    followUps: { offered: number, sent: number, cancelled: number, failed: number },
    /** Times Clarus lost its place in the call, and got back in. */
    drops: { count: number, rejoined: number },
    rated: boolean,
};

const t = (iso: string) => new Date(iso).getTime();
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();

export const scorecard = (rec: Rec): Scorecard => {
    const ev = (rec.events ?? []).slice().sort((a, b) => t(a.at) - t(b.at));
    const of = (type: string) => ev.filter((e) => e.type === type);
    const joined = of('meeting-joined')[0]?.at ?? rec.briefedAt ?? ev[0]?.at;
    const minutes = rec.durationMinutes ?? null;

    const briefed = (of('meeting-briefed')[0]?.data?.labels as unknown[] | undefined)?.length ?? 0;
    const added = of('condition-added').length;
    const closedEv = [...of('condition-closed'), ...of('condition-released')];
    const closedIds = new Set(closedEv.map((e) => String(e.data?.id ?? e.detail)));
    const closed = closedIds.size;
    const total = (rec.conditions?.length ?? 0) || briefed + added;
    const toClose = joined ? closedEv.map((e) => (t(e.at) - t(joined)) / 60_000).filter((m) => m >= 0) : [];

    const nudgeEv = of('nudge-sent');
    const recaps = nudgeEv.filter((e) => e.data?.recap === true).length;
    const nudges = nudgeEv.length - recaps;

    // Questions: one per distinct request (the same words heard twice within
    // 30s - Orvaly's address plus the spoken line - count once).
    const heard: Ev[] = [];
    for (const e of of('request-heard')) {
        const text = norm(String(e.data?.text ?? e.detail));
        // "Yes Clarus", "thanks Clarus": an answer or a courtesy, not a question.
        if (/^(?:clarus )?(?:yes|yep|no|ok|okay|thanks|thank you|perfect|great)(?: clarus)?(?: please)?$/.test(text)) continue;
        const same = heard.findIndex((h) => { const was = norm(String(h.data?.text ?? h.detail)); return t(e.at) - t(h.at) < 30_000 && (was.includes(text) || text.includes(was)); });
        if (same >= 0) continue;
        heard.push(e);
    }
    const replies = ev.filter((e) => e.type === 'reply-posted' && !/^\[CLARUS\] On it\.$/.test(e.detail)); // "On it" and nudges are not answers
    const waits: number[] = [];
    const missed: string[] = [];
    const used = new Set<Ev>();
    for (const q of heard) {
        // Timed from when the person started asking (spoken requests are gathered for a few seconds first).
        const asked = typeof q.data?.askedAt === 'string' ? t(q.data.askedAt) : t(q.at);
        const r = replies.find((x) => !used.has(x) && t(x.at) >= t(q.at) && t(x.at) - t(q.at) <= ANSWER_WINDOW_MS);
        if (r) { used.add(r); waits.push((t(r.at) - asked) / 1000); }
        else missed.push(String(q.data?.text ?? q.detail).slice(0, 120));
    }

    const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);
    return {
        meeting: rec.meetingName ?? '(unnamed)',
        minutes,
        decisions: { briefed, added, closed, open: Math.max(0, total - closed), avgMinutesToClose: avg(toClose) },
        nudges,
        nudgesPer10Min: minutes ? Math.round((nudges / minutes) * 100) / 10 : null,
        recaps,
        questions: { heard: heard.length, answered: heard.length - missed.length, missed, avgSecondsToAnswer: avg(waits) },
        followUps: {
            offered: of('action-drafted').length,
            sent: of('action-sent').length,
            cancelled: of('action-send-cancelled').length,
            failed: of('action-send-failed').length,
        },
        drops: { count: of('agent-dropped').length, rejoined: of('agent-rejoined').length },
        // Records from before 16 Dec have no request-heard events: questions can't be rated.
        rated: ev.some((e) => e.type === 'request-heard' || e.type === 'reply-posted'),
    };
};

export const scorecardText = (s: Scorecard) => {
    const q = s.questions;
    const lines = [
        `Scorecard: ${s.meeting}${s.minutes ? ` (${s.minutes} min)` : ''}`,
        `Decisions: ${s.decisions.closed} closed, ${s.decisions.open} still open${s.decisions.added ? ` (${s.decisions.added} added in the call)` : ''}${s.decisions.avgMinutesToClose !== null ? `; closed on average ${s.decisions.avgMinutesToClose} min in` : ''}`,
        `Nudges: ${s.nudges}${s.nudgesPer10Min !== null ? ` (${s.nudgesPer10Min} per 10 min)` : ''}; recaps: ${s.recaps}`,
        s.rated
            ? `Questions to Clarus: ${q.answered} of ${q.heard} answered${q.avgSecondsToAnswer !== null ? `, in ${q.avgSecondsToAnswer}s on average` : ''}${q.missed.length ? `; no reply to: ${q.missed.map((m) => `"${m}"`).join('; ')}` : ''}`
            : 'Questions to Clarus: not recorded for this call (older record)',
        `Follow-ups: ${s.followUps.offered} offered, ${s.followUps.sent} sent${s.followUps.cancelled ? `, ${s.followUps.cancelled} stopped` : ''}${s.followUps.failed ? `, ${s.followUps.failed} failed` : ''}`,
        ...(s.drops.count ? [`Dropped out of the call: ${s.drops.count}, got back in: ${s.drops.rejoined}`] : []),
    ];
    return lines.join('\n');
};
