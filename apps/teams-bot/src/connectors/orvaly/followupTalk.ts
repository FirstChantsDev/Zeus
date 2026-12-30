import type { MeetingAction } from '../../lib/MeetingRecord';
import { followUpWhen } from '../../lib/FollowUps';

/**
 * Follow-ups IN the call (12 Dec, Calvin): before the meeting ends Clarus
 * asks whether it should send the follow-ups - emails and meeting invites -
 * and sends only when the owner says yes. Plain-language matching only; no
 * model call is needed to understand "yes, send them".
 */

/** "Clarus, any follow-ups?", "what should you send?", "send the invites" */
export const asksForFollowUps = (text: string) =>
    /\b(follow[- ]?ups?|next steps?|anything to send|what (?:should|will|would) you send|(?:send|draft) (?:out |round |over )?(?:the |any |those )?(?:emails?|invites?|invitations?|messages?|notes?)|book (?:the |a )?(?:follow[- ]?up|meeting|call))\b/i.test(text);

/** The owner closing the meeting: the moment to offer follow-ups. */
export const wrapsUp = (text: string) =>
    /\b(let'?s (?:wrap(?: it)? up|call it|finish|end (?:it|there|here))|wrap(?:ping)? up|that'?s (?:everything|all(?: for today)?|it for today)|we'?re (?:done|finished)(?: here| for today)?|anything else (?:before we (?:go|finish|end)|you (?:wanna|want to) (?:ask|cover|discuss|add|go through))|i think,? (?:i think )?that'?s it(?=\W*(?:to be honest|for (?:me|now|today)|from (?:me|my side)|really|um|$))|that'?s it from (?:me|my side)|thanks,? everyone)\b/i.test(text);

/** The talk has turned to dates: "next week?", "is Wednesday good?", "the 30th", "how's your diary". */
export const talksOfDates = (text: string) =>
    /\b(next (?:week|month|call|meeting|time|session)|(?:mon|tues|wednes|thurs|fri)day|\d{1,2}(?:st|nd|rd|th)|diary|calendar|catch up again|meet again|speak again|when (?:are you|is) (?:free|good))\b/i.test(text);

export type FollowUpReply = { pick: 'all' } | { pick: 'none' } | { pick: number[] };

const NUMBER_WORDS: Record<string, number> = { one: 1, first: 1, two: 2, second: 2, three: 3, third: 3, four: 4, fourth: 4, five: 5, fifth: 5 };

/**
 * The owner's answer to "shall I send these?". Returns null when the line
 * is not an answer at all (the meeting carries on).
 */
export const readFollowUpReply = (text: string, offered: Array<Pick<MeetingAction, 'type'>>): FollowUpReply | null => {
    // "the second one" names item 2, not items 1 and 2.
    const t = text.toLowerCase().replace(/\b(first|second|third|fourth|fifth|that|this|the|last) ones?\b/g, '$1');
    if (/\b(don'?t|do not|no need to|no,? (?:don'?t|thanks|thank you)|not now|hold off|leave (?:them|it|those)|skip (?:them|it|those|all)|none of (?:them|those)|no thanks)\b/.test(t)
        || /^\W*(?:clarus\W+)?no\W*$/.test(t)) return { pick: 'none' };
    // "send 1 and 3", "just the second one", "only number two"
    const picks = new Set<number>();
    for (const m of t.matchAll(/\b(?:number |no\.? ?|item )?([1-5])\b/g)) picks.add(Number(m[1]));
    for (const [word, n] of Object.entries(NUMBER_WORDS)) if (new RegExp(`\\b${word}\\b`).test(t)) picks.add(n);
    // "only the email(s)" / "just the invite"
    const wantsEmail = /\b(?:only|just) (?:the )?emails?\b/.test(t);
    const wantsInvite = /\b(?:only|just) (?:the )?(?:invites?|invitations?|meetings?|calendar)\b/.test(t);
    const saysSend = /\b(send|book|go ahead|do it|yes|yeah|yep|please do|sounds good|go for it|approved?|confirm(?:ed)?)\b/.test(t);
    if (!saysSend && !picks.size && !wantsEmail && !wantsInvite) return null;
    if (wantsEmail || wantsInvite) {
        const chosen = offered.map((a, i) => ({ a, n: i + 1 }))
            .filter(({ a }) => (wantsEmail && a.type === 'email') || (wantsInvite && a.type === 'calendar'))
            .map(({ n }) => n);
        return chosen.length ? { pick: chosen } : null;
    }
    const valid = [...picks].filter((n) => n >= 1 && n <= offered.length).sort((a, b) => a - b);
    if (valid.length) return { pick: valid };
    if (/\b(send|book|go ahead|do it|yes|yeah|yep|please do|go for it|approved?|confirm(?:ed)?)\b/.test(t)) return { pick: 'all' };
    return null;
};

/** "Clarus, stop" / "cancel that" / "don't send" during the 30-second hold. */
export const cancelsSend = (text: string) =>
    /\b(stop|cancel|hold on|wait|don'?t send|do not send|abort|hang on)\b/i.test(text);

/** Who an action goes to, readable in the call. */
const who = (a: MeetingAction) => {
    const people = a.recipients ?? [];
    if (!people.length) return 'no one named';
    return people.map((r) => r.email ? r.name.split(' ')[0] : `${r.name.split(' ')[0]} (no email)`).join(', ');
};

/** A decision about WHEN the next meeting is: closing it means an invite can go now. */
export const aboutNextMeeting = (label: string) =>
    /\b(dates?|times?|when|day|schedul\w*)\b/i.test(label)
    && /\b(meet\w*|call|session|catch[- ]?up|sync|check[- ]?in|demo)\b/i.test(label)
    && !/\b(cover|agenda|about|discuss|whether|(?:in|on|during) (?:this|today'?s) (?:call|meeting|session))\b/i.test(label);

/** Two drafts of the same follow-up (same title, or invites for the same time). */
export const sameFollowUp = (a: Pick<MeetingAction, 'type' | 'title' | 'when'>, b: Pick<MeetingAction, 'type' | 'title' | 'when'>) =>
    a.title.trim().toLowerCase() === b.title.trim().toLowerCase()
    || (a.type === 'calendar' && b.type === 'calendar' && Boolean(a.when) && Boolean(b.when)
        && Math.abs(new Date(a.when!).getTime() - new Date(b.when!).getTime()) < 60 * 60_000);

/** Why an action can't be sent from the call, or null when it can. */
export const notSendableWhy = (a: MeetingAction): string | null => {
    if (a.type !== 'email' && a.type !== 'calendar') return 'it stays in the cockpit';
    if (!(a.recipients ?? []).some((r) => r.email)) return 'I have no email address - it stays in the cockpit for you to fill in';
    if (a.type === 'calendar' && !a.when) return 'no time was agreed - pick one in the cockpit';
    return null;
};

/** The offer posted in the call: numbered, so "send 2" is unambiguous. */
export const offerText = (actions: MeetingAction[], ownerName: string, sender: string | null, lead?: string) => {
    const lines = actions.map((a, i) => {
        const why = notSendableWhy(a);
        const what = a.type === 'email'
            ? `Email to ${who(a)}: "${a.title}"`
            : a.type === 'calendar'
                ? `${a.when ? `Meeting invite for ${followUpWhen(a.when)}` : 'Meeting (no time agreed)'}, ${a.suggestedDurationMinutes || 30} min: "${a.title}" - invite ${who(a)}`
                : `Share the decision record: "${a.title}"`;
        return `${i + 1}. ${what}${why ? ` (${why})` : ''}`;
    });
    const from = sender ? `from ${ownerName || 'your'}'s Outlook` : '';
    const head = lead
        ? `[CLARUS] ${lead}${from ? ` Shall I send it ${from}?` : ''}`
        : `[CLARUS] Before we finish - shall I send these follow-ups${from ? ` ${from}` : ''}?`;
    const tail = sender
        ? `Say "Clarus, send them", "send 1", or "no thanks". You'll have 30 seconds to stop it.`
        : `I can't send yet: ${ownerName || 'the organiser'} needs to press "Allow Clarus to send from Outlook" in the cockpit once. They'll be waiting there as drafts.`;
    return [head, ...lines, tail].join('\n');
};

/** A short, plain yes or no, with or without Clarus's name. Anything longer is conversation, not an answer. */
export const readYesNo = (text: string): 'yes' | 'no' | null => {
    const t = text.toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\b(clarus|clarice|please|pls|thanks|thank you)\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || t.split(' ').length > 7) return null;
    if (/^(no|nope|nah|not now|don't|do not|leave it|skip it|ignore that)\b/.test(t)) return 'no';
    if (/^(yes|yeah|yep|yup|sure|ok|okay|correct|go ahead|do it|track it|track that|add it|add that|that's right|sounds good)\b/.test(t)) return 'yes';
    return null;
};

export type Heard = { speaker: string, text: string, heardAt?: number };
/**
 * Is this the owner answering CLARUS, or just nodding along? "Exactly." to
 * someone else closed a decision, and a passing "Yeah." a minute and a half
 * later put something on the list (30 Dec). A bare yes counts only when nobody
 * else has spoken since Clarus asked, within half a minute. Otherwise they
 * say Clarus's name.
 */
export const answersClarus = (text: string, askedAt: number, since: Heard[], owner: string, now = Date.now()): boolean => {
    const first = (n: string) => n.trim().split(/\s+/)[0].toLowerCase();
    if (/\b(?:clarus|clarice|claris|klaus|clara)\b/i.test(text)) return true;
    if (now - askedAt > 30_000) return false;
    return !since.some((l) => (l.heardAt ?? 0) > askedAt && first(l.speaker) !== first(owner));
};
