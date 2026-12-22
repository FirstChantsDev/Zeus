/**
 * Clarus cloud bot - Phase 6, Milestone 3.
 *
 * The hosted twin of apps/teams-bot/src/gate.ts. Instead of serving its own
 * cockpit, it talks to the hosted cockpit server (the hub) over HTTPS:
 *
 *   1. Polls GET /bot/brief until someone briefs an agent on the website.
 *   2. Joins that meeting and runs the exact same procedures as local
 *      (join, greeting, captions, Nudger decisions).
 *   3. Pushes its state (board, transcript, nudges, mentions) to the hub
 *      every couple of seconds - the website renders from those pushes -
 *      and collects any queued steers in the same breath.
 *   4. When the meeting ends, resets the hub (fresh briefing screen) and
 *      goes back to polling. One shared bot, one meeting at a time.
 *
 * Safety: MAX_DAILY_DECISIONS caps the number of paid API calls per
 * calendar day (UTC). The kill switch is Railway's Stop button on this
 * service - documented in NOTES.md.
 *
 * Env: HUB_URL, BOT_TOKEN, ANTHROPIC_API_KEY, MAX_DAILY_DECISIONS (500)
 */
import { chromium, Browser } from 'playwright';
import { randomUUID } from 'crypto';
import { JoinProcedure } from '../../../apps/teams-bot/src/procedures/join-procedure';
import { ChatProcedure } from '../../../apps/teams-bot/src/procedures/chat-procedure';
import { CaptionsProcedure } from '../../../apps/teams-bot/src/procedures/captions-procedure';
import { Nudger, TimeState, LineDecision } from '../../../apps/teams-bot/src/lib/Nudger';
import { MeetingRecord, MeetingAction } from '../../../apps/teams-bot/src/lib/MeetingRecord';
import { Ledger, LedgerEntry } from '../../../apps/teams-bot/src/lib/Ledger';
import { Condition, MAX_CONDITIONS } from '../../../apps/teams-bot/src/conditions';
import { asksForFollowUps, wrapsUp, readFollowUpReply, cancelsSend, notSendableWhy, offerText } from '../../../apps/teams-bot/src/connectors/orvaly/followupTalk';
import { followUpWhen } from '../../../apps/teams-bot/src/lib/FollowUps';
import { isOwner } from '../../../apps/teams-bot/src/connectors/orvaly/instruction';
import { namesAgent } from '../../../apps/teams-bot/src/connectors/orvaly/recap';

const HUB_URL = (process.env.HUB_URL ?? '').replace(/\/$/, '');
const BOT_TOKEN = process.env.BOT_TOKEN ?? '';
const API_KEY = process.env.ANTHROPIC_API_KEY ?? '';
const MAX_DAILY_DECISIONS = Number(process.env.MAX_DAILY_DECISIONS) || 500;

/** How long the meeting can be lost (not in-meeting/lobby) before we call it over */
const MEETING_LOST_MS = 90000;
/** Hard stop: leave once this far past the scheduled end, whatever happens */
const OVERTIME_LIMIT_MINUTES = 60;

if (!HUB_URL || !BOT_TOKEN || !API_KEY) {
    console.error('cloud-gate needs HUB_URL, BOT_TOKEN and ANTHROPIC_API_KEY set.');
    process.exit(1);
}

/** Same one-place greeting as gate.ts */
const greetingFor = (ownerName: string) => ownerName
    ? `Hi, I'm ${ownerName}'s meeting assistant. I'll help keep us on track.`
    : `Hi, I'm the meeting assistant. I'll help keep us on track.`;

/** A live board change queued on the website, applied by the bot (the state owner) */
type BoardEdit = { op: 'edit', id: string, label: string } | { op: 'add', label: string };

type BriefFromHub = {
    /** Phase 7c: which drawer of hub state this meeting lives in */
    meetingId: string;
    meetingName: string;
    labels: string[];
    context: string;
    lengthMinutes: number;
    ownerName: string;
    /** Phase 18 M2: ask the room for the reason behind EVERY decision */
    reasonsRequired?: boolean;
    /** Phase 18 M3: the ledger project these decisions are filed under */
    project?: string;
    meetingUrl: string;
    /** ISO start time from the calendar pick - null when unknown (pasted link) */
    meetingStart?: string | null;
    /** Phase 14: the event's attendee list (empty for pasted links) */
    attendees?: Array<{ name: string, email: string | null }>;
    /** Milestone 3: set when this meeting was born from an approved
     *  follow-up action - carried into the child's record. */
    parent?: { meetingId: string, recordFile: string, actionId: string, meetingName?: string } | null;
};

/** How long before the scheduled start the bot actually heads for the lobby */
const JOIN_EARLY_MS = 2 * 60000;

/**
 * ================================================
 * The hub client - every call carries the shared secret
 * ================================================
 */
const hub = {
    async call(pathname: string, options: { method?: string, body?: unknown } = {}): Promise<Record<string, unknown> | null> {
        try {
            const response = await fetch(`${HUB_URL}${pathname}`, {
                method: options.method ?? 'GET',
                headers: {
                    'x-bot-token': BOT_TOKEN,
                    'content-type': 'application/json',
                },
                body: options.body === undefined ? undefined : JSON.stringify(options.body),
            });
            if (!response.ok) {
                console.error(`hub ${pathname} answered ${response.status}`);
                return null;
            }
            return await response.json() as Record<string, unknown>;
        } catch (error) {
            console.error(`hub ${pathname} unreachable:`, error instanceof Error ? error.message : error);
            return null;
        }
    },
    async getBrief(): Promise<BriefFromHub | null> {
        const answer = await this.call('/bot/brief');
        return (answer && answer.brief) ? answer.brief as BriefFromHub : null;
    },
    /** Pushes one meeting's snapshot; returns steers, board edits, any kill
     *  request, and the CURRENT calendar start (the hub tracks moved events) */
    async pushState(meetingId: string, snapshot: object): Promise<{ steers: string[], edits: BoardEdit[], kill: boolean, killReason: string | null, meetingStart: string | null }> {
        const answer = await this.call(`/bot/state/${meetingId}`, { method: 'POST', body: snapshot });
        return {
            steers: (answer && Array.isArray(answer.steers)) ? answer.steers as string[] : [],
            edits: (answer && Array.isArray(answer.edits)) ? answer.edits as BoardEdit[] : [],
            kill: Boolean(answer && answer.kill),
            killReason: (answer && typeof answer.killReason === 'string') ? answer.killReason : null,
            meetingStart: (answer && typeof answer.meetingStart === 'string') ? answer.meetingStart : null,
        };
    },
    /** Hands the finished meeting's audit record to the hub, which persists it */
    async sendRecord(meetingId: string, record: object): Promise<void> {
        await this.call(`/bot/record/${meetingId}`, { method: 'POST', body: record });
    },
    /** Phase 18 M4: the project's current ledger entries, for the live clash check */
    async ledgerEntries(project: string): Promise<LedgerEntry[]> {
        const answer = await this.call(`/bot/ledger?project=${encodeURIComponent(project)}`);
        return (answer && Array.isArray(answer.entries)) ? answer.entries as LedgerEntry[] : [];
    },
    async reset(meetingId: string): Promise<void> {
        await this.call(`/bot/reset/${meetingId}`, { method: 'POST' });
    },
    /** 12 Dec: whose Outlook follow-ups go from (null = sending not allowed yet) */
    async sender(): Promise<string | null> {
        const answer = await this.call('/bot/sender');
        return (answer && typeof answer.sender === 'string') ? answer.sender : null;
    },
    /** 12 Dec: the hub sends owner-confirmed follow-ups from the owner's Outlook */
    async sendFollowUps(actions: MeetingAction[], meetingName: string, ownerName: string): Promise<{ actions: MeetingAction[], events: Array<{ type: string, detail: string, data: Record<string, unknown> }> } | null> {
        const answer = await this.call('/bot/followups', { method: 'POST', body: { actions, meetingName, ownerName } });
        return answer && Array.isArray(answer.actions) ? answer as { actions: MeetingAction[], events: Array<{ type: string, detail: string, data: Record<string, unknown> }> } : null;
    },
};

/**
 * ================================================
 * The usage cap - paid API calls per UTC day
 * ================================================
 */
let capDay = new Date().toISOString().slice(0, 10);
let decisionsToday = 0;
let capAnnounced = false;
const underCap = (): boolean => {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== capDay) {
        capDay = today;
        decisionsToday = 0;
        capAnnounced = false;
    }
    if (decisionsToday >= MAX_DAILY_DECISIONS) {
        if (!capAnnounced) {
            capAnnounced = true;
            console.error(`USAGE CAP HIT >>> ${MAX_DAILY_DECISIONS} decisions today - no more API calls until tomorrow (UTC).`);
        }
        return false;
    }
    decisionsToday++;
    return true;
};

/**
 * ================================================
 * One meeting, end to end
 * ================================================
 */
const runMeeting = async (brief: BriefFromHub) => {
    const botId = randomUUID();
    console.log(`\n=== Cloud bot briefed (${brief.meetingId}): "${brief.meetingName}" - ${brief.labels.join(' | ')} ===\n`);

    // Phase 7c: this meeting's OWN conditions and its OWN brain - nothing is
    // shared between meetings, so boards can never cross-contaminate.
    const conditions: Condition[] = brief.labels.map((label, index) => ({
        id: `c${index}`, label, status: 'open', nudges: 0,
    }));
    const nudger = new Nudger({ botId, apiKey: API_KEY, conditions });
    nudger.setContext(brief.context);
    nudger.setOwner(brief.ownerName);
    nudger.setReasonsRequired(brief.reasonsRequired === true); // Phase 18 M2

    // The meeting's audit trail - events appended as they happen; the
    // finished record goes to the hub, which persists it to disk.
    const record = new MeetingRecord(brief.meetingId);
    record.briefed(brief);

    // The hub-side state this bot owns for the duration of the meeting.
    const transcript: Array<{ speaker: string, text: string, ts: string, hit: boolean }> = [];
    const nudges: Array<{ text: string, conditionId: string | null, steered: boolean, at: string }> = [];
    const mentions: Array<{ speaker: string, quote: string, at: string }> = [];
    let meetingStatus: 'connecting' | 'lobby' | 'in-meeting' | 'unknown' = 'connecting';
    let meetingJoinedAt: string | null = null;

    const timeState = (): TimeState => {
        if (!meetingJoinedAt) {
            return { scheduledMinutes: brief.lengthMinutes, remainingMinutes: null };
        }
        const elapsed = (Date.now() - Date.parse(meetingJoinedAt)) / 60000;
        return { scheduledMinutes: brief.lengthMinutes, remainingMinutes: brief.lengthMinutes - elapsed };
    };

    let browser: Browser | null = null;
    let nudgeQueue: Promise<void> = Promise.resolve();
    let endReason = 'the bot run ended unexpectedly';

    // ── 12 Dec: follow-ups offered IN the call (mirror of gate.ts) ──────
    // Clarus asks whether to send the follow-ups (emails, meeting invites)
    // and sends only when the owner says yes - from the owner's Outlook, via
    // the hub, with 30 seconds to say "stop". Offered when the owner asks
    // ("Clarus, any follow-ups?"), wraps up, or in the last 3 minutes.
    // Teams captions only: a typed "yes" in Teams chat is not read here.
    const SEND_HOLD_MS = Number(process.env.CLARUS_SEND_HOLD_MS ?? 30_000);
    let liveChat: ChatProcedure | null = null;
    let callFollowUps: MeetingAction[] | null = null;
    let followUpOffer: { at: number, actions: MeetingAction[] } | null = null;
    let followUpTimer: ReturnType<typeof setTimeout> | null = null;
    let followUpOffering = false;
    let followUpsAutoOffered = false;
    const say = (text: string) => { if (liveChat) void liveChat.sendMessage(text).catch((e) => console.error('Post error:', e)); };

    const offerFollowUps = async (asked: boolean) => {
        if (followUpOffering || followUpTimer || !underCap()) return;
        followUpOffering = true;
        followUpsAutoOffered = true;
        try {
            const summary = await nudger.summarise(record.summaryInput());
            if (!underCap()) return;
            const drafted = await nudger.generateActions(record.summaryInput(), summary);
            const done = (callFollowUps ?? []).filter((a) => a.status === 'sent');
            const fresh = drafted.filter((d) => !done.some((k) => k.title.toLowerCase() === d.title.toLowerCase()));
            callFollowUps = [...done, ...fresh].map((a, i) => Object.assign(a, { id: `a${i + 1}` }));
            if (!asked && !fresh.some((a) => !notSendableWhy(a))) return;
            if (!fresh.length) { say("[CLARUS] I don't see any follow-ups to send from this call."); return; }
            const sender = await hub.sender();
            say(offerText(fresh, brief.ownerName, sender));
            record.log('action-drafted', `Offered ${fresh.length} follow-up(s) in the call: ${fresh.map((a) => a.title).join('; ')}`, { titles: fresh.map((a) => a.title), canSend: Boolean(sender) });
            console.log(`FOLLOW-UPS >>> offered ${fresh.length}${sender ? '' : ' (sending not allowed yet)'}`);
            if (sender) followUpOffer = { at: Date.now(), actions: fresh };
        } catch (error) {
            console.error('Follow-up offer error:', error);
        } finally {
            followUpOffering = false;
        }
    };

    const answerFollowUps = (text: string, speaker: string): boolean => {
        if (!followUpOffer || !isOwner(speaker, brief.ownerName)) return false;
        if (Date.now() - followUpOffer.at > 10 * 60_000) { followUpOffer = null; return false; }
        const reply = readFollowUpReply(text, followUpOffer.actions);
        if (!reply) return false;
        if (reply.pick === 'all' && !/\b(clarus|send|book|go ahead|them|all|follow)/i.test(text) && Date.now() - followUpOffer.at > 2 * 60_000) return false;
        const offered = followUpOffer.actions;
        followUpOffer = null;
        if (reply.pick === 'none') {
            record.log('action-send-cancelled', `${speaker} said not to send the follow-ups: "${text}"`, { text });
            say('[CLARUS] OK, nothing sent. The drafts will be in the cockpit after the call.');
            return true;
        }
        const chosen = reply.pick === 'all' ? offered : reply.pick.map((n) => offered[n - 1]).filter(Boolean);
        const sendable = chosen.filter((a) => !notSendableWhy(a));
        const left = chosen.filter((a) => notSendableWhy(a));
        if (!sendable.length) {
            say(`[CLARUS] None of those can go from the call: ${left.map((a) => `"${a.title}" - ${notSendableWhy(a)}`).join('; ')}.`);
            return true;
        }
        for (const a of sendable) {
            a.status = 'sending';
            a.sendAt = new Date(Date.now() + SEND_HOLD_MS).toISOString();
            a.recipientsFinal = (a.recipients ?? []).filter((r): r is { name: string, email: string } => Boolean(r.email));
            record.log('action-approved', `Approved in the call by ${speaker}: [${a.type}] ${a.title}`, { actionId: a.id, type: a.type, said: text });
        }
        const list = sendable.map((a) => a.type === 'email'
            ? `the email "${a.title}" to ${a.recipientsFinal!.map((r) => r.email).join(', ')}`
            : `the meeting invite "${a.title}" for ${followUpWhen(a.when!)}`).join('; ');
        say(`[CLARUS] Sending in ${Math.round(SEND_HOLD_MS / 1000)} seconds: ${list}. Say "Clarus, stop" to cancel.${left.length ? ` Not from the call: ${left.map((a) => `"${a.title}" (${notSendableWhy(a)})`).join('; ')}.` : ''}`);
        followUpTimer = setTimeout(() => {
            followUpTimer = null;
            void (async () => {
                const toSend = sendable.filter((a) => a.status === 'sending');
                if (!toSend.length) return;
                const result = await hub.sendFollowUps(toSend, brief.meetingName, brief.ownerName);
                if (!result) {
                    for (const a of toSend) { a.status = 'send-failed'; a.failureReason = 'the hub could not be reached - nothing went out'; delete a.sendAt; }
                    say('[CLARUS] I could not reach the cockpit to send them - nothing went out. They are in the cockpit to send.');
                    return;
                }
                for (const sent of result.actions) {
                    const mine = toSend.find((a) => a.id === sent.id);
                    if (mine) Object.assign(mine, sent);
                }
                for (const e of result.events) record.log(e.type as Parameters<typeof record.log>[0], e.detail, e.data);
                const lines = toSend.map((a) => (a.status as MeetingAction['status']) === 'sent'
                    ? (a.type === 'email'
                        ? `Sent "${a.title}" to ${a.recipientsFinal!.map((r) => r.email).join(', ')}.`
                        : `Booked "${a.title}" for ${followUpWhen(a.when!)} in ${a.sentAs}'s calendar - invite sent to ${a.recipientsFinal!.filter((r) => r.email.toLowerCase() !== (a.sentAs ?? '').toLowerCase()).map((r) => r.email).join(', ') || 'no one else'}.${a.booked?.joinUrl ? ` Join link: ${a.booked.joinUrl}` : ' (No Teams link: this Outlook account does not offer one.)'}`)
                    : `Couldn't send "${a.title}": ${a.failureReason}. It's in the cockpit to try again.`);
                say(`[CLARUS] ${lines.join(' ')}`.slice(0, 1900));
            })();
        }, SEND_HOLD_MS);
        return true;
    };

    const cancelFollowUps = (text: string, speaker: string): boolean => {
        if (!followUpTimer || !isOwner(speaker, brief.ownerName) || !cancelsSend(text)) return false;
        clearTimeout(followUpTimer);
        followUpTimer = null;
        for (const a of callFollowUps ?? []) {
            if (a.status !== 'sending') continue;
            a.status = 'approved';
            delete a.sendAt;
            record.log('action-send-cancelled', `Send cancelled in the call by ${speaker}: ${a.title}`, { actionId: a.id, said: text });
        }
        say('[CLARUS] Stopped - nothing was sent. The drafts are in the cockpit to send later.');
        return true;
    };

    /** Every caption line: answer / stop / offer. true = the line was the follow-up answer. */
    const followUpLine = (line: { speaker: string, text: string }): boolean => {
        if (cancelFollowUps(line.text, line.speaker) || answerFollowUps(line.text, line.speaker)) return true;
        const owner = isOwner(line.speaker, brief.ownerName);
        if (owner && namesAgent(line.text) && asksForFollowUps(line.text)) { void offerFollowUps(true); return true; }
        if (!followUpsAutoOffered && owner && wrapsUp(line.text)) void offerFollowUps(false);
        else if (!followUpsAutoOffered) {
            const left = timeState().remainingMinutes;
            if (left !== null && left <= 3) void offerFollowUps(false);
        }
        return false;
    };

    // Everything the brain concludes lands here - from caption lines AND
    // from immediate re-judgements after a board edit (line = null then).
    const handleDecision = async (
        decision: LineDecision,
        line: { hit: boolean } | null,
        chat: ChatProcedure,
    ) => {
        for (const id of decision.resolvedIds) {
            if (line) line.hit = true;
            const condition = conditions.find((c) => c.id === id);
            if (condition) {
                record.log('condition-closed', `Condition closed: "${condition.label}"${condition.note ? ` - ${condition.note}` : ''}`, {
                    id, label: condition.label, note: condition.note ?? null, evidence: condition.evidence ?? [],
                });
            }
        }
        // Phase 13: revised decisions update the closed card; retracted ones reopen it.
        for (const id of decision.revisedIds) {
            if (line) line.hit = true;
            const condition = conditions.find((c) => c.id === id);
            if (condition) {
                record.log('condition-revised', `Condition revised (stays closed): "${condition.label}"${condition.note ? ` - ${condition.note}` : ''}`, {
                    id, label: condition.label, note: condition.note ?? null, evidence: condition.evidence ?? [],
                });
            }
        }
        for (const id of decision.reopenedIds) {
            const condition = conditions.find((c) => c.id === id);
            if (condition) {
                record.log('condition-reopened', `Condition reopened - the room unsettled it: "${condition.label}"${condition.note ? ` - ${condition.note}` : ''}`, {
                    id, label: condition.label, note: condition.note ?? null,
                });
            }
        }
        // Phase 18: a qualified yes is HELD OPEN, not closed - and released
        // (closed) only when the room confirms the attached condition is met.
        for (const id of decision.heldIds) {
            const condition = conditions.find((c) => c.id === id);
            if (condition) {
                record.log('condition-held', `Condition held open: "${condition.label}" - depends on: ${condition.heldOn ?? 'an attached condition'}`, {
                    id, label: condition.label, heldOn: condition.heldOn ?? null, note: condition.note ?? null, evidence: condition.evidence ?? [],
                });
            }
        }
        for (const id of decision.releasedIds) {
            if (line) line.hit = true;
            const condition = conditions.find((c) => c.id === id);
            if (condition) {
                record.log('condition-released', `Hold released, condition closed: "${condition.label}"${condition.note ? ` - ${condition.note}` : ''}`, {
                    id, label: condition.label, note: condition.note ?? null, evidence: condition.evidence ?? [],
                });
            }
        }
        if (decision.mention) {
            console.log(`MENTION >>> ${decision.mention.speaker}: "${decision.mention.quote}"`);
            mentions.push({ ...decision.mention, at: new Date().toISOString() });
            record.log('owner-mentioned', `${decision.mention.speaker} said the room needs the owner: "${decision.mention.quote}"`, { ...decision.mention });
        }
        // Phase 18 M4: a decision that just closed is checked ONCE against
        // the project's ledger (read from the hub). On a contradiction the
        // agent asks the room whether the new decision replaces the old one.
        if (brief.project && API_KEY) {
            for (const id of [...decision.resolvedIds, ...decision.releasedIds, ...decision.revisedIds]) {
                const condition = conditions.find((c) => c.id === id);
                if (!condition || !underCap()) continue;
                void hub.ledgerEntries(brief.project)
                    .then((entries) => Ledger.checkClosure(
                        { project: brief.project ?? '', label: condition.label, note: condition.note, evidence: condition.evidence },
                        entries,
                        API_KEY,
                    ))
                    .then(async (clash) => {
                        if (!clash) return;
                        console.log(`CLASH ASK >>> (${id}) ${clash.message}`);
                        nudges.push({ text: clash.message, conditionId: id, steered: false, at: new Date().toISOString() });
                        record.log('clash-asked', `Asked the room about a clash with an earlier decision ("${clash.earlierStatement}"): ${clash.message}`, { conditionId: id, earlierId: clash.earlierId, text: clash.message });
                        await chat.sendMessage(clash.message);
                    }).catch(() => { /* a failed check must never disturb the meeting */ });
            }
        }
        // Phase 18 M2: the reason behind a decision, as said in the room.
        for (const id of decision.rationaleIds) {
            const condition = conditions.find((c) => c.id === id);
            if (condition?.rationale) {
                record.log('rationale-captured', `Reason captured for "${condition.label}": ${condition.rationale}`, {
                    id, label: condition.label, rationale: condition.rationale, rationaleEvidence: condition.rationaleEvidence ?? null,
                });
            }
        }
        if (decision.reasonAsk) {
            console.log(`REASON ASK >>> (${decision.reasonAsk.conditionId}) ${decision.reasonAsk.text}`);
            nudges.push({ text: decision.reasonAsk.text, conditionId: decision.reasonAsk.conditionId, steered: false, at: new Date().toISOString() });
            record.log('rationale-asked', `Asked the room for the reason: ${decision.reasonAsk.text}`, { conditionId: decision.reasonAsk.conditionId, text: decision.reasonAsk.text });
            await chat.sendMessage(decision.reasonAsk.text);
        }
        if (decision.nudge) {
            console.log(`NUDGE >>> (${decision.nudge.conditionId}) ${decision.nudge.text}`);
            nudges.push({ text: decision.nudge.text, conditionId: decision.nudge.conditionId, steered: false, at: new Date().toISOString() });
            record.log('nudge-sent', `Nudge sent: ${decision.nudge.text}`, { conditionId: decision.nudge.conditionId, text: decision.nudge.text });
            await chat.sendMessage(decision.nudge.text);
        }
    };

    // Applies one board edit queued on the website. Same rules as the local
    // cockpit: editing a closed condition reopens it with a fresh slate.
    const applyBoardEdit = (edit: BoardEdit, chat: ChatProcedure) => {
        if (edit.op === 'edit') {
            const condition = conditions.find((c) => c.id === edit.id);
            if (!condition || condition.label === edit.label) return;
            const before = condition.label;
            const reopened = condition.status !== 'open'; // closed OR held (Phase 18)
            condition.label = edit.label;
            if (reopened) {
                condition.status = 'open';
                condition.nudges = 0;
                delete condition.heldOn; delete condition.rationale; delete condition.rationaleEvidence; delete condition.rationaleAsked;
                delete condition.note;
                delete condition.why;
                delete condition.evidence;
            }
            console.log(`CONDITION EDITED >>> ${condition.id}: "${before}" → "${edit.label}"${reopened ? ' (reopened)' : ''}`);
            record.log('condition-edited', `Condition ${condition.id} edited: "${before}" → "${edit.label}"${reopened ? ' (was closed - reopened for re-evaluation)' : ''}`, { id: condition.id, before, after: edit.label, reopened });
        } else {
            if (conditions.length >= MAX_CONDITIONS) return;
            const nextIndex = conditions.reduce((max, c) => {
                const n = /^c(\d+)$/.exec(c.id);
                return n ? Math.max(max, Number(n[1]) + 1) : max;
            }, conditions.length);
            const condition: Condition = { id: `c${nextIndex}`, label: edit.label, status: 'open', nudges: 0 };
            conditions.push(condition);
            console.log(`CONDITION ADDED >>> ${condition.id}: "${edit.label}"`);
            record.log('condition-added', `Condition added mid-call: "${edit.label}"`, { id: condition.id, label: edit.label });
        }
        // Re-judge the whole transcript so far right away - a condition the
        // room already settled before it was added closes immediately.
        if (transcript.length === 0) return;
        nudgeQueue = nudgeQueue
            .then(async () => {
                if (!underCap()) return;
                const decision = await nudger.decide({ transcript: transcript.slice(-40), time: timeState() });
                await handleDecision(decision, null, chat);
            })
            .catch((error) => console.error('Re-judge pipeline error:', error));
    };

    try {
        // A calendar-picked meeting that starts later: hold here (status
        // "scheduled" on the cockpit) and join ~2 minutes before start.
        // Every check-in refreshes the start from the hub, which tracks the
        // calendar - a MOVED meeting shifts the wait (later, earlier, or
        // "join right now"), a CANCELLED one stands the agent down, and the
        // Kill bot button works throughout.
        let startMs = brief.meetingStart ? Date.parse(brief.meetingStart) : NaN;
        if (Number.isFinite(startMs) && startMs - Date.now() > JOIN_EARLY_MS) {
            console.log(`=== Meeting ${brief.meetingId} starts ${brief.meetingStart} - holding, joining ~2 min before. ===`);
            let killedWhileWaiting: string | null = null;
            while (startMs - Date.now() > JOIN_EARLY_MS) {
                const checkin = await hub.pushState(brief.meetingId, { meetingStatus: 'scheduled', meetingJoinedAt: null, conditions, nudges, transcript, mentions });
                if (checkin.kill) {
                    killedWhileWaiting = checkin.killReason || 'shut down from the cockpit before the scheduled start';
                    break;
                }
                if (checkin.meetingStart) {
                    const movedMs = Date.parse(checkin.meetingStart);
                    if (Number.isFinite(movedMs) && movedMs !== startMs) {
                        console.log(`=== Meeting ${brief.meetingId} moved: ${new Date(startMs).toISOString()} → ${checkin.meetingStart} ===`);
                        record.log('meeting-briefed', `The calendar meeting moved to ${checkin.meetingStart} - the agent adjusted its join time.`, { movedTo: checkin.meetingStart });
                        startMs = movedMs; // earlier (even "now") exits the loop; later keeps waiting
                    }
                }
                if (startMs - Date.now() <= JOIN_EARLY_MS) break;
                await new Promise((resolve) => setTimeout(resolve, 15000));
            }
            if (killedWhileWaiting) {
                endReason = killedWhileWaiting;
                record.log('meeting-ended', `Stood down before the scheduled start: ${killedWhileWaiting}.`, {});
                return; // the finally block still persists the record and frees the hub drawer
            }
            console.log(`=== Meeting ${brief.meetingId} is about to start - joining now. ===`);
        }

        browser = await chromium.launch({
            headless: false, // headed on the container's virtual screen (xvfb)
            // Same guard as gate.ts: the container sets ZEUS_BROWSER_CHANNEL=bundled
            // (image Chromium); anywhere else uses installed Chrome — which lets
            // this launcher ALSO run on a home PC when the datacenter IP is blocked.
            channel: process.env.ZEUS_BROWSER_CHANNEL === 'bundled' ? undefined : 'chrome',
            args: [
                '--use-fake-ui-for-media-stream',
                '--use-fake-device-for-media-stream',
                '--no-sandbox',              // required inside the container
                '--disable-dev-shm-usage',   // container shared memory is tiny; use disk instead
                '--disable-blink-features=AutomationControlled', // don't announce "I am a robot"
            ],
        });
        const context = await browser.newContext({
            viewport: { width: 1600, height: 900 },
            // The Windows Chrome identity is deliberate and PROVEN: it works
            // locally and reached the lobby from the cloud. The "honest"
            // Linux identity regressed - the Teams launcher hides the
            // continue-on-web button from Linux visitors.
            userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        });
        const page = await context.newPage();

        const join = new JoinProcedure({ botId, page });
        const chat = new ChatProcedure({ botId, page });
        liveChat = chat;

        try {
            await join.startMeetingLauncherFlow({ meetingUrl: brief.meetingUrl });
            await join.joinMeetingLobbyFlow();
        } catch (error) {
            // Before giving up, put Teams' own words in the log - the page
            // usually says exactly why it refused (unsupported browser,
            // sign-in required, meeting not found...).
            const title = await page.title().catch(() => '(no title - page/browser may be dead)');
            const bodyText = await page.evaluate(`(document.body && document.body.innerText || '').slice(0, 400)`).catch(() => '(unreadable - page/browser may be dead)') as string;
            console.log(`JOIN FAILED - PAGE TITLE >>> ${title}`);
            console.log(`JOIN FAILED - PAGE SAYS >>> ${bodyText.replace(/\s+/g, ' ').trim()}`);
            throw error;
        }
        console.log('=== Cloud bot: join clicked, watching status ===');

        // Push state + collect steers every 2 seconds, independent of the
        // slower status loop below.
        let killRequested = false;
        const pusher = setInterval(() => {
            void (async () => {
                const { steers, edits, kill } = await hub.pushState(brief.meetingId, { meetingStatus, meetingJoinedAt, conditions, nudges, transcript, mentions });
                if (kill && !killRequested) {
                    killRequested = true;
                    console.log('KILL from hub >>> the owner pressed Kill bot - wrapping this meeting up.');
                }
                for (const edit of edits) {
                    applyBoardEdit(edit, chat);
                }
                for (const instruction of steers) {
                    console.log(`STEER from hub >>> ${instruction}`);
                    record.log('steer-received', `Owner steer: "${instruction}"`, { instruction });
                    nudgeQueue = nudgeQueue
                        .then(async () => {
                            if (!underCap()) return;
                            const directive = await nudger.executeSteer(instruction, transcript.slice(-10), timeState());
                            if (!directive) return;
                            console.log(`STEERED MESSAGE >>> ${directive.text}`);
                            nudges.push({ text: directive.text, conditionId: directive.conditionId, steered: true, at: new Date().toISOString() });
                            record.log('nudge-sent', `Steered message sent: ${directive.text}`, { conditionId: directive.conditionId, text: directive.text, steered: true });
                            await chat.sendMessage(directive.text);
                        })
                        .catch((error) => console.error('Steer pipeline error:', error));
                }
            })();
        }, 2000);

        let lastState = '';
        let lostSince: number | null = null;
        let chatMessagePosted = false;
        let captionsStarted = false;
        const joinAttemptStartedAt = Date.now();

        try {
            while (true) {
                // The cockpit's Kill bot button - checked first so it works
                // from the lobby too, exactly like the local kill switch.
                if (killRequested) {
                    endReason = 'shut down from the cockpit (Kill bot)';
                    record.log('meeting-ended', 'The owner pressed Kill bot in the cockpit - the agent left the meeting.', {});
                    break;
                }
                let state = 'unknown';
                if (await join.isInMeeting({})) {
                    state = 'in-meeting';
                } else if (await join.isInMeetingLobby({})) {
                    state = 'lobby';
                }
                meetingStatus = state === 'in-meeting' ? 'in-meeting' : state === 'lobby' ? 'lobby' : 'unknown';
                if (state === 'in-meeting' && !meetingJoinedAt) {
                    meetingJoinedAt = new Date().toISOString();
                    record.joined();
                }
                if (state !== lastState) {
                    console.log(`>>> STATUS: ${state} <<<`);
                    lastState = state;
                    // Diagnosis: when Teams drops us somewhere unrecognised,
                    // log what the page actually says - its own words explain
                    // rejections better than our guesses.
                    if (state === 'unknown') {
                        // NOTE: raw string, not a function - tsx rewrites
                        // functions with helpers that don't exist in the page
                        // (same trap documented in captions-procedure.ts).
                        const title = await page.title().catch(() => '(no title - page/browser may be dead)');
                        const bodyText = await page.evaluate(`(document.body && document.body.innerText || '').slice(0, 400)`).catch(() => '(unreadable - page/browser may be dead)') as string;
                        console.log(`PAGE SAYS >>> title: ${title}`);
                        console.log(`PAGE SAYS >>> ${bodyText.replace(/\s+/g, ' ').trim()}`);
                    }
                }

                // Meeting-over detection: we were in, and now we've been lost
                // for a while - or we are absurdly far past the scheduled end.
                if (meetingJoinedAt && state !== 'in-meeting') {
                    lostSince = lostSince ?? Date.now();
                    if (Date.now() - lostSince >= MEETING_LOST_MS) {
                        endReason = 'the meeting ended (out of the room for 90s)';
                        console.log('=== Meeting appears to be over (lost for 90s) - wrapping up. ===');
                        break;
                    }
                } else {
                    lostSince = null;
                }
                const remaining = timeState().remainingMinutes;
                if (remaining !== null && remaining < -OVERTIME_LIMIT_MINUTES) {
                    endReason = `hard overtime limit reached (${OVERTIME_LIMIT_MINUTES} min past the scheduled end)`;
                    console.log('=== Hard overtime limit reached - leaving the meeting. ===');
                    break;
                }
                // Never admitted at all? Give up after a while so the website
                // isn't stuck "busy" on a meeting that never started.
                if (!meetingJoinedAt && Date.now() - joinAttemptStartedAt > 6 * 60000) {
                    endReason = 'never admitted to the meeting (gave up after 6 minutes)';
                    console.log('=== Not admitted within 6 minutes - giving up and freeing the cockpit. ===');
                    break;
                }

                if (state === 'in-meeting' && !chatMessagePosted) {
                    chatMessagePosted = true;
                    await page.waitForTimeout(3000);
                    const posted = await chat.sendMessageReliably(greetingFor(brief.ownerName));
                    console.log(posted ? '>>> Greeting posted. <<<' : '>>> Greeting failed after retries - carrying on. <<<');
                }

                if (state === 'in-meeting' && chatMessagePosted && !captionsStarted) {
                    captionsStarted = true;
                    try {
                        const captions = new CaptionsProcedure({
                            botId,
                            page,
                            onFinishedLine: (line) => {
                                const transcriptLine = { ...line, hit: false };
                                transcript.push(transcriptLine);
                                if (transcript.length > 200) transcript.shift();
                                record.sawSpeaker(line.speaker); // first appearance = participant event
                                if (followUpLine(line)) return; // 12 Dec: the follow-up answer, not a line to judge
                                nudgeQueue = nudgeQueue
                                    .then(async () => {
                                        if (!underCap()) return;
                                        const decision = await nudger.decide({ transcript: transcript.slice(-40), time: timeState() });
                                        await handleDecision(decision, transcriptLine, chat);
                                    })
                                    .catch((error) => console.error('Nudge pipeline error:', error));
                            },
                        });
                        await captions.enableCaptionsFlow();
                        await captions.subscribeToCaptions();
                        console.log('>>> Live captions ON. <<<');
                    } catch (error) {
                        console.error('>>> PROBLEM: could not start captions <<<', error);
                    }
                }

                await page.waitForTimeout(5000);
            }
        } finally {
            clearInterval(pusher);
        }
    } finally {
        if (browser) {
            await browser.close().catch(() => { /* already gone */ });
        }
        // Persist the meeting's audit record via the hub BEFORE the reset
        // wipes the meeting's drawer. The summary is one more paid call,
        // so it counts against the daily cap and is skipped if over it.
        try {
            record.logMissingRationales(conditions);
            const nudgesWithFates = nudges.map((nudge, index) => {
                const condition = nudge.conditionId === null ? undefined : conditions.find((c) => c.id === nudge.conditionId);
                const status = nudge.conditionId === null ? 'sent'
                    : condition?.status === 'closed' ? 'landed'
                    : nudges.some((other, otherIndex) => otherIndex > index && other.conditionId === nudge.conditionId) ? 'ignored'
                    : 'waiting';
                return { ...nudge, conditionLabel: condition?.label ?? 'your steer', status };
            });
            let summary: string | null = null;
            let actions: MeetingAction[] = [];
            if (transcript.length > 0 && underCap()) {
                console.log('Writing the meeting summary (one API call)...');
                summary = await nudger.summarise(record.summaryInput());
                // Phase 14: draft the follow-up actions the record implies
                // (one more call, also under the daily cap). Display-only
                // until the owner approves - nothing is ever sent from here.
                // (set inside the caption callbacks - TypeScript can't see that)
                const offeredInCall = callFollowUps as MeetingAction[] | null;
                if (offeredInCall) {
                    // Offered in the call: keep exactly those (sent stays sent).
                    if (followUpTimer) clearTimeout(followUpTimer);
                    for (const a of offeredInCall) {
                        if (a.status !== 'sending') continue;
                        a.status = 'send-failed';
                        a.failureReason = 'the call ended during the 30-second hold - nothing went out; send it from here';
                        delete a.sendAt;
                    }
                    actions = offeredInCall;
                } else if (underCap()) {
                    console.log('Drafting follow-up actions (one API call)...');
                    actions = await nudger.generateActions(record.summaryInput(), summary);
                    console.log(`ACTIONS >>> ${actions.length} drafted${actions.length ? ': ' + actions.map((a) => `[${a.type}] ${a.title}`).join(' | ') : ' (nothing to follow up)'}`);
                }
            }
            await hub.sendRecord(brief.meetingId, record.build({
                endReason,
                conditions: conditions.map((c) => ({ ...c })),
                nudges: nudgesWithFates,
                mentions,
                summary,
                actions,
            }));
        } catch (error) {
            console.error('Could not persist the meeting record:', error);
        }
        await hub.reset(brief.meetingId);
        console.log(`=== Cloud bot: meeting ${brief.meetingId} cleaned up. ===\n`);
    }
};

/**
 * ================================================
 * Forever: collect briefs while there's capacity; each meeting runs
 * concurrently in its own browser. One meeting crashing (its own
 * try/finally inside runMeeting) never touches the others.
 * ================================================
 */
const MAX_CONCURRENT_MEETINGS = Number(process.env.MAX_MEETINGS) || 3;
let activeMeetings = 0;

const main = async () => {
    console.log(`Clarus cloud bot up - hub: ${HUB_URL}, daily decision cap (ALL meetings combined): ${MAX_DAILY_DECISIONS}, max concurrent meetings: ${MAX_CONCURRENT_MEETINGS}`);
    while (true) {
        if (activeMeetings < MAX_CONCURRENT_MEETINGS) {
            const brief = await hub.getBrief();
            if (brief) {
                activeMeetings++;
                console.log(`>>> meetings running: ${activeMeetings}/${MAX_CONCURRENT_MEETINGS}`);
                void runMeeting(brief)
                    .catch(async (error) => {
                        console.error(`=== Meeting ${brief.meetingId} run failed ===`, error);
                        await hub.reset(brief.meetingId); // never leave the website stuck on a dead brief
                    })
                    .finally(() => {
                        activeMeetings--;
                        console.log(`>>> meetings running: ${activeMeetings}/${MAX_CONCURRENT_MEETINGS}`);
                    });
                continue; // check straight away whether another brief is waiting
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 5000));
    }
};

void main();
