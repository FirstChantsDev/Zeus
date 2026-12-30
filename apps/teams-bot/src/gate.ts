/**
 * Clarus prototype launcher.
 *
 * Usage:  npx tsx apps/teams-bot/src/gate.ts [teams-meeting-url]
 *         (the link is optional since Phase 10 - pick a meeting from the
 *          connected calendar, or paste a link, on the briefing screen)
 *
 * Phase 3 flow: starts the cockpit at http://localhost:4300 and WAITS.
 * The owner types her brief there (meeting name, 1-3 conditions, optional
 * context) and clicks "Send agent into the meeting" - only then does a
 * VISIBLE Chrome window open and join the meeting as "Clarus bot" with
 * camera and mic off. The window stays open until you press Ctrl+C in
 * the terminal.
 */
import * as Business from './lib/BusinessMemory';
import { answersClarus, readYesNo } from './connectors/orvaly/followupTalk';
import 'dotenv/config';
import { chromium, Browser } from 'playwright';
import { randomUUID } from 'crypto';
import { JoinProcedure } from './procedures/join-procedure';
import { ChatProcedure } from './procedures/chat-procedure';
import { CaptionsProcedure } from './procedures/captions-procedure';
import { Nudger, LineDecision } from './lib/Nudger';
import { CockpitServer, TranscriptRecord } from './lib/CockpitServer';
import { CalendarConnector } from './lib/CalendarConnector';
import { IcsCalendar } from './lib/IcsCalendar';
import { MeetCall } from './procedures/meet-procedure';
import { MeetingRecord, MeetingAction, recordsDir } from './lib/MeetingRecord';
import { Ledger } from './lib/Ledger';
import fs from 'fs';
import path from 'path';
import { conditions, applyBrief, type Condition } from './conditions';
import { OrvalyClient } from './connectors/orvaly/client';
import { OrvalyMeeting } from './connectors/orvaly/OrvalyMeeting';
import { getAccessToken } from './connectors/orvaly/auth';
import { isRecapRequest, buildRecap, classifyRequest, namesAgent, ledgerQuestion, saysToClarus, askedOfClarus, heardNames, saysToBoris, asksToClose, heardAsClarus, MISHEARD_CLARUS } from './connectors/orvaly/recap';
import { looksLikeInstruction, interpretInstruction, isOwner } from './connectors/orvaly/instruction';
import { understandRequest } from './connectors/orvaly/understand';
import { boardPicture } from './connectors/orvaly/boardPicture';
import { asksForCanvas, asksToReadDocument, asksAboutDocument, readNewestDocument, documentContext, answerFromDocument, readCanvasThings, boardEdits, canvasRefusal, type CallDocument, type CallTool } from './connectors/orvaly/workspace';
import { resultText } from './connectors/orvaly/parse';
import { scorecard, scorecardText } from './lib/Scorecard';
import { asksForFollowUps, wrapsUp, readFollowUpReply, cancelsSend, notSendableWhy, offerText, aboutNextMeeting, sameFollowUp } from './connectors/orvaly/followupTalk';
import { deliverAction, followUpWhen, SEND_HOLD_MS } from './lib/FollowUps';

/**
 * Which meeting platform the agent joins. 'teams' (default) is the original
 * Playwright bot. 'orvaly' joins an Orvaly call through Orvaly's MCP server
 * (listen + say) - no browser. Everything else (brief, brain, cockpit,
 * record, ledger, clash checks) is shared.
 */
const PLATFORM = (process.env.CLARUS_PLATFORM ?? 'teams').toLowerCase();
/** The name people say to address the agent in an Orvaly call. */
const CALL_NAME = process.env.CLARUS_CALL_NAME ?? 'Clarus';
/**
 * The proactive "that's been updated since" flag (Orvaly). On unless
 * CLARUS_LEDGER_FLAG=off - the switch to throw if it misbehaves mid-demo.
 */
const LEDGER_FLAG = (process.env.CLARUS_LEDGER_FLAG ?? 'on').toLowerCase() !== 'off';
/**
 * Answers to a request go out as a reply to it (Orvaly's reply_to). If
 * Orvaly turns out to tuck replies away, ORVALY_REPLY_TO=off posts them
 * plainly in the call chat instead.
 */
const REPLY_THREADED = (process.env.ORVALY_REPLY_TO ?? 'on').toLowerCase() !== 'off';

/** What every platform's chat must offer: Teams ChatProcedure and OrvalyMeeting both do. */
type MeetingChat = {
    sendMessage(text: string): Promise<unknown>;
    sendMessageReliably(text: string, attempts?: number): Promise<boolean>;
};

/**
 * The cockpit's local address: http://localhost:4300. CLARUS_COCKPIT_PORT
 * moves it, so a rehearsal can run beside a cockpit that is already up
 * rather than fighting it for the port.
 */
const COCKPIT_PORT = Number(process.env.CLARUS_COCKPIT_PORT ?? 4300);

/** Auto-shutdown: how long the meeting can be lost (not in-meeting/lobby)
 *  after the bot was in, before we call it over - same as the cloud bot. */
const MEETING_LOST_MS = 90000;
/** Auto-shutdown: leave once this far past the scheduled end, whatever happens */
const OVERTIME_LIMIT_MINUTES = 60;

/**
 * Phase 5: THE greeting the bot posts to the meeting chat when it joins.
 * One place on purpose - change the wording here (it becomes configurable
 * from the briefing screen in a later phase). {owner} comes from the brief.
 */
const GREETING_NOTE = process.env.CLARUS_GREETING_NOTE ? ` ${process.env.CLARUS_GREETING_NOTE.trim()}` : '';
const greetingFor = (ownerName: string) => ownerName
    ? `Hi, I'm ${ownerName}'s meeting assistant. I'll help keep us on track.${GREETING_NOTE}`
    : `Hi, I'm the meeting assistant. I'll help keep us on track.${GREETING_NOTE}`;
/** What guests are told, e.g. that an AI agent is tracking decisions. */

// Phase 10: the launch-argument URL is now OPTIONAL. With the calendar
// connected the owner picks a meeting on the briefing screen instead;
// pasting a link into the form works too. The argument stays as the
// original hands-on path and always wins as the fallback.
// Orvaly calls have no link to paste - Clarus is brought in with Orvaly's
// "Bring my agent" line instead - so the brief gets a stand-in address.
const meetingUrlArg = process.argv[2] ?? (PLATFORM === 'orvaly' ? 'https://orvaly.com/call' : '');
if (!meetingUrlArg) {
    console.log('No meeting link on the command line - pick one from your calendar (or paste it) on the briefing screen.');
}

const main = async () => {
    const botId = randomUUID();

    // Phase 3: conditions start EMPTY. The owner types them into the
    // briefing screen at http://localhost:4300; the agent drives whatever
    // she typed. Without an API key the bot still runs, it just prints
    // captions without ever posting nudges.
    const apiKey = process.env.ANTHROPIC_API_KEY;
    const nudger = apiKey ? new Nudger({ botId, apiKey, conditions }) : null;
    if (!nudger) {
        console.log('NOTE: no ANTHROPIC_API_KEY found in .env - captions will print, but no nudges will be posted.');
    }

    // The bot only walks into the meeting AFTER the brief is submitted:
    // this promise resolves the moment the cockpit accepts POST /setup.
    let briefSubmitted: () => void;
    const briefed = new Promise<void>((resolve) => { briefSubmitted = resolve; });

    // Created after the brief, when the browser opens and joins.
    let chat: MeetingChat | null = null;
    let browser: Browser | null = null;
    let orvaly: OrvalyMeeting | null = null;
    let orvalyClient: OrvalyClient | null = null;

    // The meeting's audit trail - events are appended AS THEY HAPPEN and
    // the whole record is written to records/ when the meeting ends.
    const record = new MeetingRecord(botId.slice(0, 8));
    let wasBriefed = false;

    // One exit path for everything: the cockpit's Kill bot button, the
    // meeting ending, hard overtime, or Ctrl+C. Persists the meeting's
    // record (with a one-call summary), closes Chrome, stops the process.
    /** 12 Dec: follow-ups offered in the call and what became of them -
     *  saved as the record's actions instead of drafting them again. */
    let callFollowUps: MeetingAction[] | null = null;
    /** true once the full list was offered in the call (not just a mid-call invite). */
    let followUpsFull = false;
    /** Something Clarus offered to track, waiting for the owner's yes. */
    let offer: { label: string, speaker: string, quote: string, at: number } | null = null;
    /** Offered and never answered: suggested again after the call instead of lost. */
    const unanswered: Array<{ label: string, speaker: string, quote: string }> = [];
    let shuttingDown = false;
    const shutdown = async (reason: string) => {
        if (shuttingDown) return; // e.g. kill button and auto-end racing
        shuttingDown = true;
        console.log(`\n=== Clarus bot shutting down: ${reason}. No further API calls after the record is saved. ===\n`);
        try {
            if (wasBriefed) {
                record.logMissingRationales(conditions);
                const snapshot = cockpit.snapshotForRecord();
                let summary: string | null = null;
                let actions: MeetingAction[] = [];
                if (nudger && cockpit.recentTranscript(1).length > 0) {
                    console.log('Writing the meeting summary (one API call)...');
                    summary = await nudger.summarise(record.summaryInput());
                    // Phase 14: draft the follow-up actions the record implies
                    // (one more call). Display-only until the owner approves.
                    if (callFollowUps) {
                        // Offered in the call: keep exactly those (sent ones stay sent).
                        // One still in its 30-second hold when the call ended was NOT sent.
                        for (const a of callFollowUps) {
                            if (a.status !== 'sending') continue;
                            a.status = 'send-failed';
                            a.failureReason = 'the call ended during the 30-second hold - nothing went out; send it from here';
                            delete a.sendAt;
                        }
                        actions = callFollowUps;
                        console.log(`ACTIONS >>> ${actions.length} from the call: ${actions.map((a) => `[${a.type}] ${a.title} (${a.status})`).join(' | ')}`);
                    }
                    if (!callFollowUps || !followUpsFull) {
                        // Only the invite was offered mid-call (or nothing was):
                        // draft the rest now, without repeating that invite.
                        console.log('Drafting follow-up actions (one API call)...');
                        const drafted = await nudger.generateActions({ ...record.summaryInput(), talk: cockpit.recentPeople(30) }, summary);
                        const extra = drafted.filter((d) => !actions.some((k) => sameFollowUp(k, d)));
                        actions = [...actions, ...extra].map((a, i) => Object.assign(a, { id: `a${i + 1}` }));
                        console.log(`ACTIONS >>> ${extra.length} drafted${extra.length ? ': ' + extra.map((a) => `[${a.type}] ${a.title}`).join(' | ') : ' (nothing more to follow up)'}`);
                    }
                }
                const savedPath = record.save({ endReason: reason, ...snapshot, summary, actions });
                // Phase 18 M3: file this meeting's decisions in the company
                // ledger (one more API call for crisp wording; without a key
                // the plain wording is written instead).
                // Clarus's own scorecard for this call, kept on the record.
                if (savedPath) {
                    try {
                        const saved = JSON.parse(fs.readFileSync(savedPath, 'utf8'));
                        saved.scorecard = scorecard(saved);
                        fs.writeFileSync(savedPath, JSON.stringify(saved, null, 2));
                        console.log(`\nSCORECARD >>>\n${scorecardText(saved.scorecard)}\n`);
                    } catch (error) {
                        console.error('Could not write the scorecard:', error);
                    }
                }
                // A call Clarus never got into decided nothing: keep it out of
                // the ledger (16 Dec: three failed joins filed 12 "not agreed").
                let neverJoined = false;
                try {
                    if (savedPath) neverJoined = !(JSON.parse(fs.readFileSync(savedPath, 'utf8')).events ?? []).some((e: { type: string }) => e.type === 'meeting-joined');
                } catch { /* unreadable: file it as before */ }
                if (savedPath && neverJoined) console.log('LEDGER >>> skipped: Clarus never joined this call');
                if (savedPath && !neverJoined) {
                    try {
                        const saved = JSON.parse(fs.readFileSync(savedPath, 'utf8'));
                        const result = await Ledger.writeFromRecord(saved, path.basename(savedPath), { apiKey: apiKey ?? '' });
                        if (result.entries.length) Ledger.noteOnRecord(savedPath, result);
                    } catch (error) {
                        console.error('Could not write the decision ledger:', error);
                    }
                    // What this call taught it, and what it would suggest next.
                    // After the ledger, so nothing already filed is suggested again.
                    try {
                        if (offer) unanswered.push(offer);
                        const found = await Business.learn({
                            record: JSON.parse(fs.readFileSync(savedPath, 'utf8')), recordFile: path.basename(savedPath),
                            lines: cockpit.recentPeople(200), asked: unanswered, apiKey: apiKey ?? '',
                        });
                        console.log(`LEARNED >>> ${found.facts} fact(s), ${found.missed} decision(s) not in the ledger, ${found.open} still to decide`);
                    } catch (error) {
                        console.error('Could not learn from this call:', error);
                    }
                }
            }
        } catch (error) {
            console.error('Could not persist the meeting record:', error);
        }
        if (browser) {
            await browser.close().catch(() => { /* already gone */ });
        }
        try { fs.rmSync(liveFile, { force: true }); } catch { /* nothing to clear */ }
        orvaly?.stop();
        // Give the seat back so Orvaly does not hold it for 30 minutes.
        if (orvalyClient) await orvalyClient.leave();
        process.exit(0);
    };
    // The meeting so far, on disk every few seconds. A restart for a new
    // version, or a crash, carries on as the SAME meeting: one record, one
    // scorecard, closed decisions stay closed (21 Dec).
    const liveFile = path.join(recordsDir(), 'live', 'meeting.json');
    const saveLive = () => {
        if (!wasBriefed || shuttingDown || !record.carry().joinedAt) return;
        try {
            fs.mkdirSync(path.dirname(liveFile), { recursive: true });
            fs.writeFileSync(`${liveFile}.tmp`, JSON.stringify({
                savedAt: new Date().toISOString(), meetingName: record.summaryInput().meetingName, conditions,
                record: record.carry(), board: cockpit.carry(), canvasOn: canvasIsOn(), followUps: callFollowUps, followUpsFull, closedAt: [...closedAt],
            }));
            fs.renameSync(`${liveFile}.tmp`, liveFile);
        } catch (error) { console.error('Could not save the live meeting:', error); }
    };
    let canvasIsOn = () => false; // the Canvas code below takes this over
    setInterval(saveLive, 5_000).unref();
    /** Leave for a moment: no summary, no ledger, no record - the meeting is not over. */
    const stepOut = async () => {
        saveLive();
        shuttingDown = true;
        console.log('\n=== Clarus is restarting mid-meeting: the board is saved. ===\n');
        orvaly?.stop();
        if (orvalyClient) await orvalyClient.leave();
        if (browser) await browser.close().catch(() => { /* already gone */ });
        process.exit(0);
    };
    process.on('SIGINT', () => { void shutdown('stopped from the terminal (Ctrl+C)'); });

    // Everything the brain concludes lands here - from live caption lines
    // AND from immediate re-judgements after a condition edit/addition.
    /** Requests Clarus is still working out an answer to: nudges wait for them. */
    let answersInFlight = 0;
    /** When each decision closed, so "close that one" can be answered. */
    const closedAt = new Map<string, number>();
    const handleDecision = async (decision: LineDecision, transcriptRecord: TranscriptRecord | null) => {
        for (const id of decision.resolvedIds) {
            if (transcriptRecord) {
                transcriptRecord.hit = true; // this line closed a condition - cockpit shows it in jade
            }
            const condition = conditions.find((c) => c.id === id);
            if (condition) {
                closedAt.set(condition.id, Date.now());
                // It asked "shall I mark that as decided?" and got its yes: say so.
                if (condition.askedToConfirm && Date.now() - condition.askedToConfirm.at < 5 * 60_000) {
                    postToCall(`[CLARUS] Done, that's decided: ${condition.label}.`);
                    delete condition.askedToConfirm;
                }
                record.log('condition-closed', `Condition closed: "${condition.label}"${condition.note ? ` - ${condition.note}` : ''}`, {
                    id, label: condition.label, note: condition.note ?? null, evidence: condition.evidence ?? [],
                });
            }
        }
        // Phase 13: closed conditions stay alive until the meeting ends -
        // the room revising a decision updates the card; retracting reopens it.
        for (const id of decision.revisedIds) {
            if (transcriptRecord) transcriptRecord.hit = true;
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
            if (transcriptRecord) transcriptRecord.hit = true;
            const condition = conditions.find((c) => c.id === id);
            if (condition) {
                record.log('condition-released', `Hold released, condition closed: "${condition.label}"${condition.note ? ` - ${condition.note}` : ''}`, {
                    id, label: condition.label, note: condition.note ?? null, evidence: condition.evidence ?? [],
                });
            }
        }
        // Phase 5: the room just said it needs the owner.
        if (decision.mention) {
            console.log(`MENTION >>> ${decision.mention.speaker}: "${decision.mention.quote}"`);
            cockpit.addMention(decision.mention);
            record.log('owner-mentioned', `${decision.mention.speaker} said the room needs the owner: "${decision.mention.quote}"`, { ...decision.mention });
        }
        // It sounds like something else is being decided: offer, never add.
        if (decision.spotted && !followUpOffer) {
            if (offer) unanswered.push(offer);
            offer = { ...decision.spotted, at: Date.now() };
            const text = `[CLARUS] It sounds like you're also deciding: ${offer.label}. ${ownerName}, say "yes Clarus" and I'll track it.`;
            console.log(`SPOTTED >>> ${offer.label}`);
            cockpit.addNudge({ text, conditionId: null });
            record.log('nudge-sent', `Offered to track: ${offer.label} (${offer.speaker}: "${offer.quote}")`, { text, offered: offer.label });
            postToCall(text, undefined, false);
        }
        // Phase 18 M4: a decision that just closed is checked ONCE against
        // the project's ledger. On a contradiction the agent asks the room
        // whether the new decision replaces the old one - it never settles it.
        if (ledgerProject && apiKey) {
            for (const id of [...decision.resolvedIds, ...decision.releasedIds, ...decision.revisedIds]) {
                const condition = conditions.find((c) => c.id === id);
                if (!condition) continue;
                void Ledger.checkClosure(
                    { project: ledgerProject, label: condition.label, note: condition.note, evidence: condition.evidence },
                    Ledger.list({ project: ledgerProject }).entries,
                    apiKey,
                ).then(async (clash) => {
                    if (!clash || ledgerRaised.has(clash.earlierId) || alreadySaid(clash.message)) return;
                    ledgerRaised.add(clash.earlierId);
                    console.log(`CLASH ASK >>> (${id}) ${clash.message}`);
                    cockpit.addNudge({ text: clash.message, conditionId: id });
                    record.log('clash-asked', `Asked the room about a clash with an earlier decision ("${clash.earlierStatement}"): ${clash.message}`, { conditionId: id, earlierId: clash.earlierId, text: clash.message });
                    await chat!.sendMessage(clash.message);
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
            cockpit.addNudge({ text: decision.reasonAsk.text, conditionId: decision.reasonAsk.conditionId });
            record.log('rationale-asked', `Asked the room for the reason: ${decision.reasonAsk.text}`, { conditionId: decision.reasonAsk.conditionId, text: decision.reasonAsk.text });
            await chat!.sendMessage(decision.reasonAsk.text);
        }
        // The next meeting's date/time just got agreed: offer the invite now.
        for (const id of [...decision.resolvedIds, ...decision.releasedIds]) {
            const condition = conditions.find((c) => c.id === id);
            if (condition && aboutNextMeeting(condition.label)) {
                console.log(`FOLLOW-UPS >>> next meeting agreed ("${condition.label}") - offering the invite`);
                void offerFollowUps(undefined, true, true);
                break;
            }
        }
        // The Canvas follows the board once it has been put there.
        if ([decision.resolvedIds, decision.revisedIds, decision.reopenedIds, decision.heldIds, decision.releasedIds].some((ids) => ids.length)) {
            scheduleCanvasSync();
        }
        // Someone is asking Clarus something (still speaking, or the answer is
        // being worked out): the answer comes first. On 12 Dec a nudge landed
        // 4 seconds before "added", and the confirmation was lost under it.
        if (decision.nudge && (answersInFlight > 0 || pendingSpoken)) {
            console.log(`NUDGE HELD >>> (${decision.nudge.conditionId}) answering a request first: ${decision.nudge.text}`);
            decision.nudge = null;
        }
        if (decision.nudge) {
            console.log(`NUDGE >>> (${decision.nudge.conditionId}) ${decision.nudge.text}`);
            cockpit.addNudge({ text: decision.nudge.text, conditionId: decision.nudge.conditionId });
            record.log('nudge-sent', `Nudge sent: ${decision.nudge.text}`, { conditionId: decision.nudge.conditionId, text: decision.nudge.text });
            await chat!.sendMessage(decision.nudge.text);
        }
    };

    // Phase 5: the owner's name from the brief, for the greeting.
    let ownerName = '';
    /** The brief's context line and meeting name - kept so a document read mid-call adds to it, and for the Canvas title */
    let briefContext = '';
    let meetingTitle = '';
    // Phase 18 M4: the brief's project - which ledger entries a closing decision is checked against.
    let ledgerProject = '';
    // A ledger entry is raised in the call at most ONCE a meeting, by
    // whichever check gets there first: the closure clash or the proactive flag.
    const ledgerRaised = new Set<string>();
    // ...and never the same WORDS twice: a ledger holding two near-identical
    // entries posted the identical "Heads up" twice in 10 seconds (6 Dec).
    const ledgerSaid = new Set<string>();
    const alreadySaid = (message: string) => {
        const words = message.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (ledgerSaid.has(words)) return true;
        ledgerSaid.add(words);
        return false;
    };

    // Phase 10: where the agent actually goes - resolved at brief time
    // (calendar pick > pasted link > launch argument).
    let activeMeetingUrl = meetingUrlArg;

    // Phase 12: a calendar-picked meeting that starts later - the bot waits
    // and joins ~2 minutes before, instead of idling in an empty lobby.
    // While waiting it re-reads the event so a MOVED meeting shifts the
    // join time and a CANCELLED one stands the agent down.
    let scheduledStartIso: string | null = null;
    let trackedEventId: string | null = null;

    // Phase 10: the owner's Outlook calendar (read-only). Unconfigured it
    // reports so, and the briefing screen shows no calendar UI.
    // Hosted: the account's own calendar, read from its private iCal link.
    const calendar: CalendarConnector = process.env.CLARUS_ICS_FILE
        ? new IcsCalendar(process.env.CLARUS_ICS_FILE) as unknown as CalendarConnector
        : new CalendarConnector();
    // Practice runs only: pretend Outlook said yes, so the in-call follow-up
    // flow can be rehearsed without sending anything real.
    if (process.env.CLARUS_FAKE_OUTLOOK === '1') {
        const me = 'practice@outlook.test';
        Object.assign(calendar, {
            sender: async () => me,
            sendMail: async (m: { to: string[], subject: string }) => { console.log(`FAKE OUTLOOK >>> email "${m.subject}" to ${m.to.join(', ')}`); return { from: me }; },
            createEvent: async (e: { subject: string, startIso: string, attendees: Array<{ email: string }> }) => {
                console.log(`FAKE OUTLOOK >>> meeting "${e.subject}" at ${e.startIso} for ${e.attendees.map((a) => a.email).join(', ')}`);
                return { from: me, eventId: 'fake', webLink: null, joinUrl: 'https://teams.example/fake-join', provider: 'teamsForBusiness' };
            },
        });
    }

    // Everything the agent says - self-driven nudges and owner steers alike -
    // goes through one queue, one message at a time, in order.
    let nudgeQueue: Promise<void> = Promise.resolve();
    /** A judgement is queued and not yet started - further lines ride on it */
    let judgementWaiting = false;
    let latestLineRecord: TranscriptRecord | null = null;

    // The owner's private cockpit - a tiny web server inside this same
    // process, serving the briefing screen first and the live board after.
    // A steer typed there is carried out immediately - the agent composes
    // the message and posts it, no waiting for the next caption.
    const cockpit: CockpitServer = new CockpitServer({
        botId,
        conditions,
        port: COCKPIT_PORT,
        meetingUrl: meetingUrlArg, // may be '' - a calendar pick or pasted link fills it at brief time
        calendar,
        // Phase 10 M3: chat-mode briefing - the model collects the brief
        // conversationally and matches it against the calendar meetings.
        onBriefChat: nudger
            ? (history, meetings, calendarConnected, ids) => nudger.briefChat({ history, meetings, calendarConnected, joinsByCode: PLATFORM === 'orvaly', known: Business.forBriefing(ids) })
            : null,

        // Phase 3: the briefing screen submitted - fill the shared conditions
        // array with the owner's typed labels and let the join flow proceed.
        onSetup: (brief) => {
            applyBrief(brief.labels);
            nudger?.setContext(brief.context);
            briefContext = brief.context;
            meetingTitle = brief.meetingName;
            nudger?.setOwner(brief.ownerName); // Phase 5: lets the agent flag "the room needs you"
            nudger?.setReasonsRequired(brief.reasonsRequired); // Phase 18 M2
            ledgerProject = brief.project;
            ownerName = brief.ownerName;       // Phase 5: personalises the greeting
            activeMeetingUrl = brief.meetingUrl; // Phase 10: calendar pick / pasted link / launch arg
            scheduledStartIso = brief.meetingStart; // Phase 12: null unless picked from the calendar
            trackedEventId = brief.calendarEventId;
            wasBriefed = true;
            Business.markUsed(brief.labels);
            if (nudger) nudger.spotting = Business.view().on;
            record.briefed(brief);             // the audit trail starts here
            // Phase 14: the attendee list feeds follow-up recipient suggestions.
            // When the pick didn't carry it, fetch it by event id in the background.
            if (brief.calendarEventId && !(brief.attendees && brief.attendees.length)) {
                void calendar.getEvent(brief.calendarEventId)
                    .then((event) => { if (event?.attendees?.length) record.setAttendees(event.attendees); })
                    .catch(() => { /* attendees are a nice-to-have, never a blocker */ });
            }
            console.log(`\nBRIEFED >>> "${brief.meetingName}" (${brief.lengthMinutes} min) - the agent is driving:`);
            for (const condition of conditions) {
                console.log(`  - ${condition.label}`);
            }
            if (brief.context) {
                console.log(`  context: ${brief.context}`);
            }
            briefSubmitted();
        },
        onCommand: (instruction) => {
            if (!nudger) {
                console.log('STEER ignored - no ANTHROPIC_API_KEY, the agent cannot compose messages.');
                return;
            }
            record.log('steer-received', `Owner steer: "${instruction}"`, { instruction });
            // Share the nudge queue so a steer never talks over a nudge in flight.
            nudgeQueue = nudgeQueue
                .then(async () => {
                    const chatNow = chat;
                    if (!chatNow) {
                        console.log('STEER ignored - the agent has not opened the meeting yet.');
                        return;
                    }
                    const directive = await nudger.executeSteer(instruction, cockpit.recentTranscript(10), cockpit.timeState());
                    if (!directive) {
                        console.log('STEER >>> could not be turned into a message (see log above).');
                        return;
                    }
                    console.log(`STEERED MESSAGE >>> ${directive.text}`);
                    cockpit.addNudge({ text: directive.text, conditionId: directive.conditionId, steered: true });
                    record.log('nudge-sent', `Steered message sent: ${directive.text}`, { conditionId: directive.conditionId, text: directive.text, steered: true });
                    await chatNow.sendMessage(directive.text);
                })
                .catch((error) => {
                    console.error('Steer pipeline error:', error);
                });
        },
        // Live board edits from the cockpit: audit-log the change, then
        // immediately re-judge the WHOLE transcript so far - a condition
        // added after the room already settled it closes straight away.
        onConditionsChanged: (change) => {
            if (change.kind === 'edited') {
                record.log('condition-edited', `Condition ${change.id} edited: "${change.before}" → "${change.after}"${change.reopened ? ' (was closed - reopened for re-evaluation)' : ''}`, { ...change });
            } else if (change.kind === 'removed') {
                record.log('condition-removed', `Condition removed mid-call: "${change.label}" (was ${change.status})`, { ...change });
            } else {
                record.log('condition-added', `Condition added mid-call: "${change.label}"`, { ...change });
            }
            scheduleCanvasSync(); // a box added, renamed or dropped on the board
            if (!nudger || !chat || cockpit.recentTranscript(1).length === 0) {
                return; // nothing said yet (or no API key) - the next caption picks it up
            }
            nudgeQueue = nudgeQueue
                .then(async () => {
                    const decision = await nudger.decide({
                        transcript: cockpit.recentPeople(40),
                        time: cockpit.timeState(),
                    });
                    await handleDecision(decision, null);
                })
                .catch((error) => {
                    console.error('Re-judge pipeline error:', error);
                });
        },
        // The cockpit's Kill bot button - works any time, even before the
        // brief (kills the waiting process too).
        onShutdown: (restarting) => {
            if (restarting && wasBriefed) { void stepOut(); return; }
            void shutdown('the Kill bot button was pressed in the cockpit');
        },
    });
    cockpit.start();

    // Phase 3 sequencing: brief first, THEN the agent walks in.
    console.log(`\n=== Clarus: waiting for your brief. Open http://localhost:${COCKPIT_PORT}, type your conditions, and send the agent in. ===\n`);
    await briefed;

    // Carry on a meeting that was interrupted: the same name, in the last 30 minutes.
    let resumeCanvas = false;
    try {
        const saved = fs.existsSync(liveFile) ? JSON.parse(fs.readFileSync(liveFile, 'utf8')) : null;
        if (saved && saved.meetingName === record.summaryInput().meetingName && Date.now() - Date.parse(saved.savedAt) < 30 * 60_000) {
            const was = (saved.conditions ?? []) as Condition[];
            const added = conditions.filter((c) => !was.some((w) => w.label === c.label));
            let next = Math.max(-1, ...was.map((w) => Number(w.id.slice(1)) || 0));
            conditions.splice(0, conditions.length, ...was, ...added.map((c) => Object.assign(c, { id: `c${++next}` })));
            record.resume(saved.record ?? {});
            cockpit.resume(saved.board ?? {});
            callFollowUps = saved.followUps ?? null;
            followUpsFull = saved.followUpsFull === true;
            for (const [id, at] of saved.closedAt ?? []) closedAt.set(id, at);
            resumeCanvas = saved.canvasOn === true;
            console.log(`RESUMED >>> the same meeting: ${conditions.filter((c) => c.status === 'closed').length} of ${conditions.length} decisions already closed`);
        }
    } catch (error) {
        console.error('Could not carry on the saved meeting, starting fresh:', error);
    }

    // Phase 12: hold for a future start (Kill bot / Ctrl+C work throughout).
    // The calendar event is re-read every ~minute: moved → the join time
    // shifts (even to "right now"); cancelled → the agent stands down.
    const JOIN_EARLY_MS = 2 * 60000;
    let startMs = scheduledStartIso ? Date.parse(scheduledStartIso) : NaN;
    if (Number.isFinite(startMs) && startMs - Date.now() > JOIN_EARLY_MS) {
        cockpit.setMeetingStatus('scheduled');
        console.log(`\n=== Meeting starts ${scheduledStartIso} - waiting, the agent joins ~2 minutes before. ===\n`);
        let ticks = 0;
        while (startMs - Date.now() > JOIN_EARLY_MS) {
            await new Promise((resolve) => setTimeout(resolve, 15000));
            if (!trackedEventId || ++ticks % 4 !== 0) continue; // re-read roughly every minute
            try {
                const event = await calendar.getEvent(trackedEventId);
                if (!event) {
                    await shutdown('the calendar meeting was cancelled or deleted before it started');
                    return;
                }
                const movedMs = Date.parse(event.start);
                if (Number.isFinite(movedMs) && movedMs !== startMs) {
                    console.log(`=== Meeting moved: ${new Date(startMs).toISOString()} → ${event.start} - adjusting. ===`);
                    record.log('meeting-briefed', `The calendar meeting moved to ${event.start} - the agent adjusted its join time.`, { movedTo: event.start });
                    startMs = movedMs;
                    cockpit.updateMeetingStart(event.start, event.durationMinutes);
                }
            } catch (error) {
                console.error('Could not re-read the tracked calendar event (will retry):', error instanceof Error ? error.message : error);
            }
        }
        cockpit.setMeetingStatus('connecting');
    }

    // One handler for every finished transcript line, whatever the platform:
    // cockpit transcript, audit trail, then the brain judges it.
    // Every answer to a request in the call goes through here: as a reply
    // to Orvaly's address when there is one (unless ORVALY_REPLY_TO=off),
    // otherwise as a plain post. Answers are URGENT: Orvaly allows 6 posts a
    // minute, and the client sends an answer ahead of the brain's own waiting
    // posts - in a busy rehearsal "Done: now tracking..." otherwise waited
    // behind optional "For the log, what's the reason...?" questions. Sent
    // straight to the client, whose single queue keeps everything in order.
    /** "On it", when an answer is taking more than a few seconds (Evan's scores, 21 Dec). */
    let ackTimer: ReturnType<typeof setTimeout> | undefined;
    const ackIfSlow = (replyTo?: string) => {
        clearTimeout(ackTimer);
        ackTimer = setTimeout(() => postToCall('[CLARUS] On it.', replyTo), 4_000);
    };
    const postToCall = (text: string, replyTo?: string, urgent = true) => {
        if (!chat) return;
        clearTimeout(ackTimer); // answered: no "on it" needed
        record.log('reply-posted', text.slice(0, 200), { replyTo: replyTo ?? null });
        const sent = orvaly && urgent
            ? orvaly.answer(text, REPLY_THREADED ? replyTo : undefined)
            : chat.sendMessage(text);
        void Promise.resolve(sent).catch((error) => console.error('Post error:', error));
    };

    // One answer per request: the same duplicate check as every other
    // request (isRepeat, below). Not a blanket cooldown - a 20-second one
    // swallowed a second "Clarus, recap" asked 18 seconds after the first,
    // with the go-live changed in between (6 Dec practice call).
    const postRecap = (speaker: string | undefined, text: string, replyTo?: string) => {
        if (!chat || isRepeat(speaker, text)) return;
        const recap = buildRecap(conditions);
        console.log(`RECAP >>> ${recap.replace(/\n/g, ' | ')}`);
        record.log('nudge-sent', `Recap posted on request: ${recap}`, { text: recap, recap: true });
        postToCall(recap, replyTo);
    };

    // "Clarus, what did we decide about the vendor?" - answered ONLY from the
    // ledger, never guessed. Team only: the ledger holds every decision for
    // the project, so someone Orvaly marks as a guest is politely declined.
    // A request said once can arrive twice - as Orvaly's address AND as a
    // transcript line. The two carry the SAME words, or one is a fragment of
    // the other (live, 4 Dec: the address "Clarus. Can you recap all the
    // decisions..." and the line "Can you recap all the decisions..."). So a
    // repeat is the same person, within seconds, with overlapping words -
    // never just "the same person again": three different instructions in a
    // row must all be carried out.
    /** Orvaly names agents "Raz · Rasan's Claude (agent)". */
    const isAgentName = (name: string | undefined) => /\(agent\)|'s (claude|grok|gpt|gemini|agent)\b/i.test(name ?? '');
    const recentRequests: Array<{ speaker: string, words: string, at: number }> = [];
    let lastWasRepeat = false;
    const isRepeat = (speaker: string | undefined, text: string) => {
        const who = (speaker ?? '').toLowerCase();
        const words = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const now = Date.now();
        const repeat = Boolean(words) && recentRequests.some((r) => r.speaker === who && now - r.at < 12_000
            && Boolean(r.words) && (r.words.includes(words) || words.includes(r.words)));
        lastWasRepeat = repeat;
        recentRequests.push({ speaker: who, words, at: now });
        while (recentRequests.length > 20) recentRequests.shift();
        return repeat;
    };

    const answerLedgerQuestion = (question: string, asker: string | undefined, replyTo?: string) => {
        if (!chat || isRepeat(asker, question)) return;
        if (orvaly?.isGuest(asker)) {
            console.log(`LEDGER ASK >>> declined: ${asker} is a guest`);
            record.log('ledger-asked', `${asker} (guest) asked about past decisions - declined: "${question}"`, { question, asker, guest: true });
            // A person gets a polite no; another company's agent gets nothing.
            if (!isAgentName(asker)) postToCall(`[CLARUS] Sorry, I can only share past decisions with ${ownerName || "the organiser"}'s team.`, replyTo);
            return;
        }
        if (!apiKey) return;
        const asked = ledgerQuestion(question, CALL_NAME);
        console.log(`LEDGER ASK >>> ${asker ?? 'Someone'}: ${asked}`);
        void Ledger.ask(asked, { project: ledgerProject, apiKey })
            .then((result) => {
                const answer = result.ok ? result.answer : 'I could not reach the decision ledger just now.';
                const text = `[CLARUS] ${answer}`.slice(0, 1200);
                console.log(`LEDGER ANSWER >>> ${text}`);
                record.log('ledger-asked', `${asker ?? 'Someone'} asked: "${asked}" - ${answer}`, {
                    question: asked, asker: asker ?? null, answered: result.ok && result.answered,
                    cited: result.ok ? result.cited.map((e) => e.id) : [], text,
                });
                postToCall(text, replyTo);
            })
            .catch((error) => console.error('Ledger ask error:', error));
    };

    // ── The call's documents and Canvas (Orvaly) ─────────────────────────
    // Asked for live on 7 Dec: the founder's agent drafts a scope, Clarus
    // reads it; Clarus's board goes on the Canvas and stays up to date.
    const DOC_TOOL = 'read_call_documents';
    const CANVAS_READ = 'read_call_canvas';
    const CANVAS_SUGGEST = 'suggest_canvas_change';
    let callDocument: CallDocument | null = null;
    /** Newer than the two above: puts a picture forward, and works for outside agents. */
    const CANVAS_SHOW = 'show_on_canvas';
    let canvasPiece: string | undefined;
    let canvasPicture = '';
    let canvasOn = false;
    canvasIsOn = () => canvasOn;
    let canvasBusy = false;
    let canvasTimer: NodeJS.Timeout | null = null;
    let lastCanvasAt = 0;
    /** Boxes put forward but not yet on the Canvas (waiting for a press): never put forward twice. */
    const canvasPending = new Map<string, number>();
    const callWorkspace: CallTool = (name, args) => orvaly!.client.callWithSeat(name, args);

    const readDocument = (text: string, speaker: string | undefined, replyTo?: string) => {
        if (chat && !orvaly) { if (!isRepeat(speaker, text)) postToCall("[CLARUS] I can't open documents in this kind of call.", replyTo); return; }
        if (!chat || !orvaly || isRepeat(speaker, text)) return;
        if (orvaly.isGuest(speaker)) {
            postToCall(`[CLARUS] Ask ${ownerName || 'the organiser'} and I'll read it.`, replyTo);
            return;
        }
        if (!orvaly.client.hasTool(DOC_TOOL)) {
            postToCall("[CLARUS] I can't open documents in this call: the Orvaly connection doesn't offer it.", replyTo);
            return;
        }
        void readNewestDocument(callWorkspace, DOC_TOOL, orvaly.lineOf(speaker))
            .then((doc) => {
                if ('error' in doc) {
                    console.log(`DOCUMENT >>> could not read: ${doc.error}`);
                    postToCall(`[CLARUS] I couldn't read a document: ${doc.error.slice(0, 160)}`, replyTo);
                    return;
                }
                callDocument = doc;
                // The judging brain sees it from now on: what was agreed in writing.
                nudger?.setContext([briefContext, documentContext(doc)].filter(Boolean).join('\n\n'));
                const words = doc.text.split(/\s+/).filter(Boolean).length;
                console.log(`DOCUMENT >>> read "${doc.name}" (${words} words, ${doc.parts} part${doc.parts === 1 ? '' : 's'})`);
                record.log('document-read', `Read "${doc.name}" (${words} words) at ${speaker ?? 'someone'}'s request`, { name: doc.name, words, parts: doc.parts, speaker: speaker ?? null });
                postToCall(`[CLARUS] I've read "${doc.name}" (${words} words). I'll judge decisions with it in mind, and you can ask me what it says.`, replyTo);
            })
            .catch((error) => {
                console.error('Document read error:', error);
                postToCall("[CLARUS] I couldn't reach the call's documents just now.", replyTo);
            });
    };

    const answerDocumentQuestion = (text: string, speaker: string | undefined, replyTo?: string) => {
        if (!chat || !callDocument || !apiKey || isRepeat(speaker, text)) return;
        const doc = callDocument;
        void answerFromDocument(ledgerQuestion(text, CALL_NAME), doc, apiKey)
            .then((answer) => {
                const reply = `[CLARUS] ${answer}`.slice(0, 1200);
                console.log(`DOCUMENT ANSWER >>> ${reply}`);
                record.log('document-asked', `${speaker ?? 'Someone'} asked about "${doc.name}": "${text}" - ${answer}`, { name: doc.name, question: text, speaker: speaker ?? null, text: reply });
                postToCall(reply, replyTo);
            })
            .catch((error) => console.error('Document answer error:', error));
    };

    // Bring the Canvas in line with the board: one suggestion (Orvaly allows
    // 2 a minute), which waits for a press by the host's team.
    const syncCanvas = async (replyTo?: string, announce = false) => {
        if (!orvaly || canvasBusy) return;
        canvasBusy = true;
        const stop = (why: string) => {
            canvasOn = false;
            console.log(`CANVAS >>> stopped: ${why}`);
            postToCall(`[CLARUS] ${canvasRefusal(why)}`, replyTo);
        };
        try {
            // The board as a picture (21 Dec): the only way onto the Canvas in
            // another company's call. Approved by our side, then the host's.
            if (orvaly.client.hasTool(CANVAS_SHOW)) {
                const svg = boardPicture(conditions);
                // Every new version needs two people to press Approve, so only a
                // decision that was added, renamed or moved is worth one - not a
                // reworded note (21 Dec: both were asked to approve "no change").
                const shape = conditions.map((c) => `${c.label}|${c.status}`).join('\n');
                if (shape === canvasPicture) {
                    if (announce) postToCall('[CLARUS] The Canvas already has the board as it stands.', replyTo);
                    return;
                }
                const shown = await callWorkspace(CANVAS_SHOW, { title: 'Decisions in this call', svg, ...(canvasPiece ? { piece: canvasPiece } : {}) }) as { isError?: boolean };
                const shownText = resultText(shown);
                let answer: { error?: string, piece?: string | { id?: string, piece?: string } } = {};
                try { answer = JSON.parse(shownText); } catch { /* plain text */ }
                if (shown.isError || answer.error) { stop(shownText); return; }
                const first = !canvasPiece;
                canvasPiece = (typeof answer.piece === 'string' ? answer.piece : answer.piece?.id ?? answer.piece?.piece) ?? canvasPiece;
                canvasPicture = shape;
                lastCanvasAt = Date.now();
                console.log(`CANVAS >>> put the board forward as a picture (piece ${canvasPiece ?? 'not named'}): ${shownText.replace(/s1\.seat_[^"\s]+/g, 'SEAT').slice(0, 400)}`);
                record.log('canvas-suggested', 'Put the decision board forward on the Canvas as a picture', { piece: canvasPiece ?? null });
                if (announce) postToCall(first
                    ? `[CLARUS] The decision board is ready for the Canvas. ${ownerName || 'The organiser'}, press Approve; in another company's call the host's team approves it too. I'll keep it up to date as decisions close.`
                    : '[CLARUS] Updated board put forward for the Canvas, waiting for approval.', replyTo);
                return;
            }
            const read = await callWorkspace(CANVAS_READ, {}) as { isError?: boolean };
            const readText = resultText(read);
            if (read.isError) { stop(readText); return; }
            const things = readCanvasThings(readText);
            // A box is "pending" until it shows up; forget it after 10 minutes (never pressed).
            for (const [key, at] of canvasPending) if (Date.now() - at > 10 * 60_000) canvasPending.delete(key);
            const edits = boardEdits(conditions, things, meetingTitle || 'this meeting')
                .filter((e) => !(e.op === 'add' && canvasPending.has(e.key)));
            if (!edits.length) {
                if (announce) postToCall('[CLARUS] The Canvas already shows the board as it stands.', replyTo);
                return;
            }
            const sent = await callWorkspace(CANVAS_SUGGEST, { edits: edits.map(({ key: _key, ...edit }) => edit) }) as { isError?: boolean };
            const sentText = resultText(sent);
            if (sent.isError) { stop(sentText); return; }
            lastCanvasAt = Date.now();
            for (const e of edits) if (e.op === 'add') canvasPending.set(e.key, lastCanvasAt);
            console.log(`CANVAS >>> put forward ${edits.length} change(s): ${edits.map((e) => `${e.op} "${e.words}"`).join(' | ')}`);
            record.log('canvas-suggested', `Put the decision board forward on the Canvas: ${edits.length} change(s)`, { edits });
            // The full explanation once; after that, "update the canvas" gets a short answer.
            if (announce) {
                const firstTime = !things.length || edits.some((e) => e.op === 'add' && /decision board/i.test(e.words));
                postToCall(firstTime
                    ? "[CLARUS] I've put the decision board forward on the Canvas. It shows once someone presses apply, and I'll keep it up to date as decisions close."
                    : `[CLARUS] Updated: ${edits.length} change${edits.length === 1 ? '' : 's'} put forward on the Canvas - press apply to show ${edits.length === 1 ? 'it' : 'them'}.`, replyTo);
            }
        } catch (error) {
            console.error('Canvas error:', error);
            if (announce) postToCall("[CLARUS] I couldn't reach the Canvas just now.", replyTo);
        } finally {
            canvasBusy = false;
        }
    };
    /** After a decision moves: update the Canvas, at most one change every 40 seconds. */
    const scheduleCanvasSync = () => {
        if (!canvasOn || canvasTimer) return;
        const wait = Math.max(5_000, 40_000 - (Date.now() - lastCanvasAt));
        canvasTimer = setTimeout(() => { canvasTimer = null; void syncCanvas(); }, wait);
    };
    const handleCanvas = (text: string, speaker: string | undefined, replyTo?: string) => {
        if (chat && !orvaly) { if (!isRepeat(speaker, text)) postToCall('[CLARUS] There is no Canvas in this kind of call. Ask me for a recap instead.', replyTo); return; }
        if (!chat || !orvaly || isRepeat(speaker, text)) return;
        if (!orvaly.client.hasTool(CANVAS_SHOW) && (!orvaly.client.hasTool(CANVAS_SUGGEST) || !orvaly.client.hasTool(CANVAS_READ))) {
            postToCall("[CLARUS] I can't reach the Canvas: the Orvaly connection doesn't offer it.", replyTo);
            return;
        }
        canvasOn = true;
        void syncCanvas(replyTo, true);
    };

    // The owner telling Clarus to add, change or remove a condition. OWNER
    // ONLY and only on an explicit instruction; it goes through the SAME
    // change the cockpit makes, so the board, audit trail and re-judging
    // behave exactly as a cockpit edit.
    const handleInstruction = (text: string, speaker: string | undefined, replyTo?: string, skipRepeat = false) => {
        if (!chat || (!skipRepeat && isRepeat(speaker, text))) return;
        if (!isOwner(speaker, ownerName) || orvaly?.isGuest(speaker)) {
            console.log(`INSTRUCTION >>> declined: ${speaker ?? 'someone'} is not the owner (${ownerName || 'no owner in the brief'})`);
            record.log('owner-instruction', `${speaker ?? 'Someone'} asked to change the conditions - declined, not the owner: "${text}"`, { text, speaker: speaker ?? null, declined: true });
            // Say so only to a PERSON who plainly asked to change the list. On
            // 7 Dec Clarus told the founder's agents "Only Calvin can change
            // what I'm tracking" six times, answering lines like "Clarus, no
            // change: Calvin said..." that asked it for nothing.
            if (!isAgentName(speaker) && /\b(conditions?|track(?:ing)?|the list|your list|the board)\b/i.test(text)) {
                postToCall(`[CLARUS] Only ${ownerName || 'the organiser'} can change what I'm tracking.`, replyTo);
            }
            return;
        }
        if (!apiKey) return;
        answersInFlight++;
        void interpretInstruction(text, conditions, apiKey)
            .then((instruction) => {
                if (instruction.op === 'none') {
                    console.log(`INSTRUCTION >>> no change: "${text}"`);
                    if (instruction.reply) postToCall(instruction.reply, replyTo);
                    return;
                }
                // The same words can arrive twice (address + line): never add a duplicate.
                if (instruction.op === 'add' && conditions.some((c) => c.label.toLowerCase() === instruction.label.toLowerCase())) return;
                const result = cockpit.changeCondition(instruction);
                const reply = result.ok ? instruction.reply : `[CLARUS] I couldn't: ${result.error}`;
                console.log(`INSTRUCTION >>> ${instruction.op}${'id' in instruction ? ` ${instruction.id}` : ''}${'label' in instruction ? ` "${instruction.label}"` : ''}: ${result.ok ? 'done' : result.error}`);
                record.log('owner-instruction', `${speaker} told Clarus to ${instruction.op} a condition: "${text}" - ${result.ok ? 'done' : result.error}`, { text, speaker, op: instruction.op, ok: result.ok });
                postToCall(reply, replyTo);
            })
            .catch((error) => console.error('Instruction error:', error))
            .finally(() => { answersInFlight--; });
    };

    // ── Follow-ups in the call (12 Dec, Calvin) ────────────────────────
    // Before the meeting ends Clarus ASKS whether to send the follow-ups
    // (emails, meeting invites) and sends only when the owner says yes - from
    // the owner's own Outlook, with 30 seconds to say "stop". Offered when
    // the owner asks ("Clarus, any follow-ups?"), wraps up ("let's wrap up"),
    // or in the last 3 minutes. Anything that can't go from the call (no
    // email address, no agreed time) waits in the cockpit.
    let followUpOffer: { at: number, actions: MeetingAction[] } | null = null;
    let followUpTimer: ReturnType<typeof setTimeout> | null = null;
    let followUpOffering = false;
    let followUpAnsweredAt = 0;
    let followUpsAutoOffered = false;

    // inviteOnly (16 Dec, Calvin): the moment the next meeting's date/time is
    // agreed, offer the Outlook invite straight away - the rest still waits
    // for the end of the call.
    const offerFollowUps = async (replyTo?: string, asked = true, inviteOnly = false) => {
        if (!chat || !nudger || followUpOffering || followUpTimer) return;
        followUpOffering = true;
        if (!inviteOnly) followUpsAutoOffered = true; // one offer is enough unless the owner asks again
        try {
            if (asked && !inviteOnly) ackIfSlow(replyTo);
            console.log(`FOLLOW-UPS >>> drafting ${inviteOnly ? 'the meeting invite' : 'them'} to offer in the call...`);
            // Just the invite: the words said are enough, and skipping the summary halves the wait.
            const summary = inviteOnly ? null : await nudger.summarise(record.summaryInput());
            const drafted = await nudger.generateActions({ ...record.summaryInput(), talk: cockpit.recentPeople(30) }, summary);
            if (inviteOnly) {
                const already = callFollowUps ?? [];
                const invites = drafted.filter((d) => d.type === 'calendar' && !notSendableWhy(d) && !already.some((k) => sameFollowUp(k, d))).slice(0, 1);
                if (!invites.length) {
                    console.log('FOLLOW-UPS >>> no invite ready to send yet (no time or no email) - staying quiet');
                    return;
                }
                callFollowUps = [...already, ...invites].map((a, i) => Object.assign(a, { id: `a${i + 1}` }));
                const sender = calendar.sender ? await calendar.sender().catch(() => null) : null;
                postToCall(offerText(invites, ownerName, sender, "That's the next meeting agreed - here's the invite."), replyTo);
                console.log(`FOLLOW-UPS >>> offered the invite: ${invites[0].title}${sender ? '' : ' (sending not allowed yet)'}`);
                record.log('action-drafted', `Offered the meeting invite in the call: ${invites[0].title}`, { titles: [invites[0].title], canSend: Boolean(sender) });
                if (sender) followUpOffer = { at: Date.now(), actions: invites };
                return;
            }
            followUpsFull = true;
            const done = (callFollowUps ?? []).filter((a) => a.status === 'sent');
            const fresh = drafted.filter((d) => !done.some((k) => sameFollowUp(k, d)));
            callFollowUps = [...done, ...fresh].map((a, i) => Object.assign(a, { id: `a${i + 1}` }));
            // Unasked (wrap-up, last minutes): speak only when something can actually go.
            if (!asked && !fresh.some((a) => !notSendableWhy(a))) {
                console.log(`FOLLOW-UPS >>> nothing new to send from the call${fresh.length ? ` (${fresh.length} left for the cockpit)` : ''} - staying quiet`);
                return;
            }
            if (!fresh.length) {
                postToCall("[CLARUS] I don't see any follow-ups to send from this call.", replyTo);
                return;
            }
            const sender = calendar.sender ? await calendar.sender().catch(() => null) : null;
            postToCall(offerText(fresh, ownerName, sender), replyTo);
            console.log(`FOLLOW-UPS >>> offered ${fresh.length}: ${fresh.map((a) => `[${a.type}] ${a.title}`).join(' | ')}${sender ? '' : ' (sending not allowed yet)'}`);
            record.log('action-drafted', `Offered ${fresh.length} follow-up(s) in the call: ${fresh.map((a) => a.title).join('; ')}`, { titles: fresh.map((a) => a.title), canSend: Boolean(sender) });
            if (sender) followUpOffer = { at: Date.now(), actions: fresh };
        } catch (error) {
            console.error('Follow-up offer error:', error);
        } finally {
            followUpOffering = false;
        }
    };

    /** The owner's answer to the offer. true = this line was the answer. */
    const answerFollowUps = (text: string, speaker: string | undefined): boolean => {
        if (!followUpOffer || !isOwner(speaker, ownerName)) return false;
        if (Date.now() - followUpOffer.at > 10 * 60_000) { followUpOffer = null; return false; }
        const reply = readFollowUpReply(text, followUpOffer.actions);
        if (!reply) return false;
        // A bare "yes" (spoken or typed) counts as the answer only straight
        // after the offer - later it is more likely an answer to someone else.
        if (reply.pick === 'all' && !/\b(clarus|send|book|go ahead|them|all|follow)/i.test(text) && !answersClarus(text, followUpOffer.at, cockpit.recentPeople(40), ownerName)) return false;
        const offered = followUpOffer.actions;
        followUpOffer = null;
        if (reply.pick === 'none') {
            console.log(`FOLLOW-UPS >>> ${speaker} said not to send`);
            record.log('action-send-cancelled', `${speaker} said not to send the follow-ups: "${text}"`, { text });
            postToCall("[CLARUS] OK, nothing sent. The drafts will be in the cockpit after the call.");
            return true;
        }
        const chosen = reply.pick === 'all' ? offered : reply.pick.map((n) => offered[n - 1]).filter(Boolean);
        const sendable = chosen.filter((a) => !notSendableWhy(a));
        const left = chosen.filter((a) => notSendableWhy(a));
        if (!sendable.length) {
            postToCall(`[CLARUS] None of those can go from the call: ${left.map((a) => `"${a.title}" - ${notSendableWhy(a)}`).join('; ')}.`);
            return true;
        }
        const sendAt = new Date(Date.now() + SEND_HOLD_MS).toISOString();
        for (const a of sendable) {
            a.status = 'sending';
            a.sendAt = sendAt;
            a.recipientsFinal = (a.recipients ?? []).filter((r): r is { name: string, email: string } => Boolean(r.email));
            record.log('action-approved', `Approved in the call by ${speaker}: [${a.type}] ${a.title}`, { actionId: a.id, type: a.type, said: text });
        }
        const list = sendable.map((a) => a.type === 'email'
            ? `the email "${a.title}" to ${a.recipientsFinal!.map((r) => r.name).join(', ')}`
            : `the meeting invite "${a.title}" for ${followUpWhen(a.when!)}`).join('; ');
        console.log(`FOLLOW-UPS >>> sending in ${SEND_HOLD_MS / 1000}s: ${sendable.map((a) => a.title).join(' | ')}`);
        postToCall(`[CLARUS] Sending in ${Math.round(SEND_HOLD_MS / 1000)} seconds: ${list}. Say "Clarus, stop" to cancel.${left.length ? ` Not from the call: ${left.map((a) => `"${a.title}" (${notSendableWhy(a)})`).join('; ')}.` : ''}`);
        followUpTimer = setTimeout(() => {
            followUpTimer = null;
            void (async () => {
                const results: string[] = [];
                for (const a of sendable) {
                    if (a.status !== 'sending') continue; // cancelled
                    const events = await deliverAction(a, { meetingName: meetingTitle || record.summaryInput().meetingName, ownerName }, { calendar, orvaly: null });
                    for (const e of events) record.log(e.type, e.detail, e.data);
                    results.push((a.status as MeetingAction['status']) === 'sent'
                        ? (a.type === 'email'
                            ? `Sent "${a.title}" to ${a.recipientsFinal!.map((r) => r.name).join(', ')}.`
                            : `Booked "${a.title}" for ${followUpWhen(a.when!)} in ${ownerName || 'the organiser'}'s calendar - invite sent to ${a.recipientsFinal!.filter((r) => r.email.toLowerCase() !== (a.sentAs ?? '').toLowerCase()).map((r) => r.name).join(', ') || 'no one else'}.${a.booked?.joinUrl ? ` Join link: ${a.booked.joinUrl}` : ' (No Teams link: this Outlook account does not offer one.)'}`)
                        : `Couldn't send "${a.title}": ${a.failureReason}. It's in the cockpit to try again.`);
                }
                if (results.length) postToCall(`[CLARUS] ${results.join(' ')}`.slice(0, 1900));
            })();
        }, SEND_HOLD_MS);
        return true;
    };

    /** "Clarus, stop" inside the 30 seconds: nothing goes out. */
    const cancelFollowUps = (text: string, speaker: string | undefined): boolean => {
        if (!followUpTimer || !isOwner(speaker, ownerName) || !cancelsSend(text)) return false;
        clearTimeout(followUpTimer);
        followUpTimer = null;
        for (const a of callFollowUps ?? []) {
            if (a.status !== 'sending') continue;
            a.status = 'approved';
            delete a.sendAt;
            record.log('action-send-cancelled', `Send cancelled in the call by ${speaker}: ${a.title}`, { actionId: a.id, said: text });
        }
        console.log(`FOLLOW-UPS >>> ${speaker} stopped the send`);
        postToCall('[CLARUS] Stopped - nothing was sent. The drafts are in the cockpit to send later.');
        return true;
    };

    /** "Close that one": give the brain a moment to close it, then always say where it stands. */
    const confirmClosed = (replyTo?: string, text = '') => {
        // "Close that homepage decision", and it is closed: no need to wait.
        const words = (t: string) => new Set(t.toLowerCase().match(/[a-z]{5,}/g) ?? []);
        const said = words(text);
        ['close', 'closed', 'decision', 'decisions', 'clarus', 'which'].forEach((w) => said.delete(w));
        const names = (c: Condition) => [...words(c.label)].some((w) => said.has(w));
        const already = conditions.filter((c) => c.status === 'closed' && names(c));
        if (already.length && !conditions.some((c) => c.status !== 'closed' && names(c))) {
            postToCall(`[CLARUS] Already closed: ${already.map((c) => c.label).join('; ')}.`, replyTo);
            return;
        }
        const askedAt = Date.now();
        answersInFlight++;
        setTimeout(() => {
            answersInFlight--;
            const just = conditions.filter((c) => c.status === 'closed' && (closedAt.get(c.id) ?? 0) >= askedAt - 5_000);
            const open = conditions.filter((c) => c.status !== 'closed');
            const left = open.length ? ` Still open: ${open.map((c) => c.label).join('; ')}.` : ' Everything is closed.';
            postToCall(just.length
                ? `[CLARUS] Done, closed: ${just.map((c) => c.label).join('; ')}.${left}`
                : open.length
                    ? `[CLARUS] The others are already closed.${left} Tell me what was decided and I'll close it.`
                    : '[CLARUS] Already closed: every decision is done.', replyTo);
        }, 7_000);
    };

    /** The owner's yes or no to "shall I track it?". true = this line was the answer. */
    let answeredWith = '';
    const answerOffer = (text: string, speaker: string | undefined): boolean => {
        if (!offer || !isOwner(speaker, ownerName) || orvaly?.isGuest(speaker)) return false;
        if (Date.now() - offer.at > 2 * 60_000) { unanswered.push(offer); offer = null; return false; }
        const said = readYesNo(text);
        if (!said || !answersClarus(text, offer.at, cockpit.recentPeople(40), ownerName)) return false;
        const { label } = offer;
        offer = null;
        followUpAnsweredAt = Date.now(); // the same words arriving again are not a new request
        answeredWith = text.toLowerCase();
        if (said === 'no') {
            record.log('owner-instruction', `${speaker} said not to track "${label}"`, { text, speaker, op: 'none', ok: true });
            postToCall('[CLARUS] OK, I\'ll leave it.');
            return true;
        }
        const result = cockpit.changeCondition({ op: 'add', label });
        record.log('owner-instruction', `${speaker} said yes to tracking "${label}"`, { text, speaker, op: 'add', ok: result.ok });
        postToCall(result.ok ? `[CLARUS] Done, tracking: ${label}.` : `[CLARUS] I couldn't: ${result.error}`);
        return true;
    };

    // Route one sentence said TO Clarus. The ledger question is checked first
    // so "what did we change on the vendor?" is never read as an instruction.
    const handleRequest = (text: string, speaker: string | undefined, replyTo?: string): boolean => {
        if (answerOffer(text, speaker)) return true;
        const mine = isOwner(speaker, ownerName) && !orvaly?.isGuest(speaker);
        const before = record.events.length;
        const handled = routeRequest(text, speaker, replyTo);
        if (handled) {
            const answered = record.events.slice(before).some((e) => e.type === 'reply-posted');
            if (mine && !answered && !lastWasRepeat) ackIfSlow(replyTo);
            return true;
        }
        // Said TO Clarus and nothing recognised it: work out what they want
        // rather than stay silent, so nobody has to ask twice (21 Dec).
        if (!mine || !apiKey || !askedOfClarus(text, CALL_NAME) || isRepeat(speaker, text)) return false;
        if (Date.now() - followUpAnsweredAt < 20_000) return true;
        answersInFlight++;
        void understandRequest(text, conditions, apiKey)
            .then((u) => {
                console.log(`UNDERSTOOD >>> "${text.slice(0, 80)}" => ${u ? u.want : 'unclear'}`);
                if (!u) { postToCall('[CLARUS] Sorry, I missed that. Could you say it once more?', replyTo); return; }
                recentRequests.length = 0; // the handlers below run their own repeat check
                if (u.want === 'recap') postRecap(speaker, text, replyTo);
                else if (u.want === 'canvas') handleCanvas(text, speaker, replyTo);
                else if (u.want === 'change') handleInstruction(text, speaker, replyTo);
                else if (u.want === 'close') confirmClosed(replyTo);
                else if (u.want === 'followups') void offerFollowUps(replyTo);
                else if (u.want === 'ledger') answerLedgerQuestion(text, speaker, replyTo);
                else if (u.want === 'document') { if (callDocument) answerDocumentQuestion(text, speaker, replyTo); else readDocument(text, speaker, replyTo); }
                else if (u.reply) postToCall(u.reply.startsWith('[CLARUS]') ? u.reply : `[CLARUS] ${u.reply}`, replyTo);
            })
            .catch((error) => {
                console.error('Understanding error:', error);
                postToCall('[CLARUS] Sorry, I missed that. Could you say it once more?', replyTo);
            })
            .finally(() => { answersInFlight--; });
        return true;
    };
    const routeRequest = (text: string, speaker: string | undefined, replyTo?: string): boolean => {
        // From anyone but the owner, only words said TO Clarus are a request -
        // a mention in passing ("scores for Clarus") is someone talking about it.
        if (!askedOfClarus(text, CALL_NAME) && !(isOwner(speaker, ownerName) && isRecapRequest(text, CALL_NAME) && /^\W*(?:recap|sum|summ)/i.test(text))) return false;
        // The follow-up answer was already acted on line by line (handleLine).
        if (Date.now() - followUpAnsweredAt < 20_000 && (cancelsSend(text) || readFollowUpReply(text, [{ type: 'email' }]))) return true;
        if (asksForFollowUps(text) && !asksToReadDocument(text)) {
            if (isOwner(speaker, ownerName) && !orvaly?.isGuest(speaker)) void offerFollowUps(replyTo);
            return true;
        }
        // "Clarus, close that decision": the brain closes it from what was said;
        // this makes sure the owner always hears back (21 Dec: asked three
        // times and met with silence, because it was already closed).
        if (asksToClose(text) && isOwner(speaker, ownerName) && !asksForCanvas(text)) {
            if (isRepeat(speaker, text)) return true;
            confirmClosed(replyTo, text);
            return true;
        }
        // The Canvas and documents first: "Clarus, update the canvas" and
        // "Clarus, add the board to the canvas" are not changes to the list.
        if (asksForCanvas(text)) { handleCanvas(text, speaker, replyTo); return true; }
        if (asksToReadDocument(text)) {
            readDocument(text, speaker, replyTo);
            // "Read the document, and add a condition for the roadmap items"
            // (12 Dec, real Orvaly): the add was dropped. Do both.
            if (/\bconditions?\b/i.test(text) && looksLikeInstruction(text)) handleInstruction(text, speaker, replyTo, true);
            return true;
        }
        const request = classifyRequest(text);
        if (request === 'ledger') { answerLedgerQuestion(text, speaker, replyTo); return true; }
        if (asksAboutDocument(text)) {
            // Asked about a document Clarus hasn't opened yet: open it first.
            if (callDocument) answerDocumentQuestion(text, speaker, replyTo); else readDocument(text, speaker, replyTo);
            return true;
        }
        if (looksLikeInstruction(text)) { handleInstruction(text, speaker, replyTo); return true; }
        if (request === 'recap') { postRecap(speaker, text, replyTo); return true; }
        return false;
    };

    // Someone restates a decision the ledger has since moved past ("the
    // launch is 2027" after a meeting moved it to December 2026). A free word
    // match drops almost every line; only a likely one costs an API call.
    let flagChecksInFlight = 0;
    const maybeFlagOutdated = (line: { speaker: string, text: string }) => {
        if (!LEDGER_FLAG || !apiKey || !chat || !ledgerProject) return;
        if (line.speaker.toLowerCase() === CALL_NAME.toLowerCase()) return;
        const candidates = Ledger.statementCandidates(line.text, ledgerProject).filter((e) => !ledgerRaised.has(e.id));
        if (candidates.length === 0 || flagChecksInFlight >= 2) return;
        flagChecksInFlight++;
        void Ledger.checkStatement(line.text, candidates, apiKey)
            .then((flag) => {
                if (!flag || ledgerRaised.has(flag.entryId) || alreadySaid(flag.message)) return;
                ledgerRaised.add(flag.entryId);
                console.log(`LEDGER FLAG >>> ${flag.message}`);
                cockpit.addNudge({ text: flag.message, conditionId: null });
                record.log('ledger-flagged', `${line.speaker} said something the ledger has moved past ("${flag.statement}"): ${flag.message}`, {
                    said: line.text, speaker: line.speaker, entryId: flag.entryId, text: flag.message,
                });
                postToCall(flag.message, undefined, false); // unasked: waits behind answers
            })
            .catch((error) => console.error('Ledger flag error:', error))
            .finally(() => { flagChecksInFlight--; });
    };

    // A SPOKEN request arrives in pieces: live, "Clarus, can you add a
    // condition, please? Who on Orvaly side will" / "be my contact for" /
    // "integration." Acting on the first piece added nothing, and Orvaly's
    // complete stitched copy that followed was then dropped as a repeat
    // (6 Dec). So a line naming Clarus waits a few seconds, gathering the
    // same speaker's next lines; Orvaly's address, if it comes first, takes
    // over (onAddressed calls dropSpoken). Either way the request is acted
    // on once, with the whole sentence.
    const SPOKEN_WAIT_MS = Number(process.env.ORVALY_SPOKEN_WAIT_MS ?? 5000);
    let pendingSpoken: { speaker: string, parts: string[], timer: ReturnType<typeof setTimeout>, startedAt: number } | null = null;
    const flushSpoken = () => {
        if (!pendingSpoken) return;
        const { speaker, parts, timer, startedAt } = pendingSpoken;
        pendingSpoken = null;
        clearTimeout(timer);
        const text = parts.join(' ');
        // Only words for Clarus count as a question put to it, on the scorecard too.
        if (askedOfClarus(text, CALL_NAME)) record.log('request-heard', `${speaker}: ${text}`.slice(0, 300), { speaker, text, via: 'spoken', askedAt: new Date(startedAt).toISOString() });
        if (handleRequest(text, speaker)) return;
        if (askedOfClarus(text, CALL_NAME) && isRecapRequest(text, CALL_NAME)) postRecap(speaker, text);
        // Named Clarus but asked for nothing ("Clarus joins with its own
        // browser bot"): still a statement the ledger may have moved past.
        else maybeFlagOutdated({ speaker, text: asHeardByClarus(text) });
    };
    const dropSpoken = (speaker: string | undefined) => {
        if (pendingSpoken && speaker && pendingSpoken.speaker.toLowerCase() === speaker.toLowerCase()) {
            clearTimeout(pendingSpoken.timer);
            pendingSpoken = null;
        }
    };

    // The ledger check needs whole sentences too. Live, "And just so you
    // know, Clarice joins this call with this" / "own browser bot." arrived
    // as two lines; checked one at a time, neither said anything the record
    // contradicts, and the "Heads up" never came (6 Dec, run 2). A line that
    // ends without a full stop or question mark is unfinished: it waits a
    // few seconds for the same speaker's next line. A finished one is checked
    // straight away, so whole sentences get no added delay.
    const STATEMENT_WAIT_MS = 6000;
    // The ledger check reads "Clarice joins this call with its own browser
    // bot" as being about someone called Clarice, and stays quiet (6 Dec
    // rehearsal of the live mishearing). For THAT check only, the known
    // mishearings of the agent's own name mean Clarus; the transcript keeps
    // exactly what was heard.
    const asHeardByClarus = (text: string) =>
        CALL_NAME.toLowerCase() === 'clarus' ? text.replace(new RegExp(`\\b${MISHEARD_CLARUS}\\b`, 'gi'), 'Clarus') : text;
    let pendingStatement: { speaker: string, parts: string[], timer: ReturnType<typeof setTimeout> } | null = null;
    const flushStatement = () => {
        if (!pendingStatement) return;
        const { speaker, parts, timer } = pendingStatement;
        pendingStatement = null;
        clearTimeout(timer);
        maybeFlagOutdated({ speaker, text: asHeardByClarus(parts.join(' ')) });
    };
    const gatherStatement = (line: { speaker: string, text: string }) => {
        const sameSpeaker = pendingStatement && pendingStatement.speaker.toLowerCase() === line.speaker.toLowerCase();
        if (!sameSpeaker) flushStatement(); // a different speaker: the earlier sentence is over
        const parts = sameSpeaker ? [...pendingStatement!.parts, line.text] : [line.text];
        if (pendingStatement) clearTimeout(pendingStatement.timer);
        pendingStatement = { speaker: line.speaker, parts, timer: setTimeout(flushStatement, STATEMENT_WAIT_MS) };
        if (/[.?!]["')\]]?\s*$/.test(line.text)) flushStatement();
    };

    const handleLine = (raw: { speaker: string, text: string, ts: string }) => {
        const line = { ...raw, text: heardNames(raw.text) };
        const transcriptRecord = cockpit.addTranscriptLine(line);
        record.sawSpeaker(line.speaker); // first appearance = participant event
        // 12 Dec: the owner answering "shall I send these?" (or stopping the send).
        const forBoris = saysToBoris(line.text); // said to the coding agent: judged as talk, never acted on
        if (!forBoris && (cancelFollowUps(line.text, line.speaker) || answerFollowUps(line.text, line.speaker) || answerOffer(line.text, line.speaker))) {
            followUpAnsweredAt = Date.now();
            transcriptRecord.toClarus = true;
            return;
        }
        // Orvaly's own copy of that answer came first: this is the same one, spoken.
        if (answeredWith && Date.now() - followUpAnsweredAt < 20_000 && isOwner(line.speaker, ownerName) && answeredWith.includes(line.text.toLowerCase())) {
            transcriptRecord.toClarus = true;
            return;
        }
        if (!followUpsAutoOffered && wasBriefed && isOwner(line.speaker, ownerName) && wrapsUp(line.text)) {
            void offerFollowUps(undefined, false);
        } else if (!followUpsAutoOffered && wasBriefed) {
            const left = cockpit.timeState().remainingMinutes;
            if (left !== null && left <= 3) void offerFollowUps(undefined, false);
        }
        if ((PLATFORM === 'orvaly' || PLATFORM === 'meet') && forBoris) {
            if (pendingSpoken) flushSpoken();
        } else if (PLATFORM === 'orvaly' || PLATFORM === 'meet') {
            // Speech-to-text's version of the name, put right for requests only.
            const said = isOwner(line.speaker, ownerName) && !namesAgent(line.text, CALL_NAME) ? heardAsClarus(line.text, record.summaryInput().participants) ?? line.text : line.text;
            const isSame = (p: { speaker: string } | null) => Boolean(p) && p!.speaker.toLowerCase() === line.speaker.toLowerCase();
            if (isSame(pendingSpoken)) {
                pendingSpoken!.parts.push(line.text); // the rest of the request
            } else {
                if (pendingSpoken) flushSpoken(); // someone else spoke: that request is over
                if (namesAgent(said, CALL_NAME) || isRecapRequest(said, CALL_NAME)) {
                    flushStatement(); // a request starts: any half-said statement is over
                    pendingSpoken = { speaker: line.speaker, parts: [said], timer: setTimeout(flushSpoken, /[.?!]\s*$/.test(said) && (asksForCanvas(said) || asksToClose(said) || isRecapRequest(said, CALL_NAME)) ? Math.min(2_000, SPOKEN_WAIT_MS) : SPOKEN_WAIT_MS), startedAt: Date.now() };
                } else {
                    gatherStatement(line);
                }
            }
        }
        if (!nudger) {
            return;
        }
        const parked = nudger.parkIfAsked(line.text);
        if (parked) {
            console.log(`PARKED >>> ${parked.label} - ${line.speaker} asked to come back to it; no nudges until the last few minutes`);
            record.log('condition-parked', `Parked until the end: "${parked.label}" (${line.speaker}: "${line.text}")`, { id: parked.id, label: parked.label, speaker: line.speaker });
        }
        latestLineRecord = transcriptRecord;
        // One judgement waiting is enough: it reads the whole window when it
        // runs, so it already covers every line that arrived meanwhile. Orvaly
        // delivers lines in bursts, and judging each one separately (7 Dec)
        // cost a model call per line and drained the credit mid-demo.
        if (judgementWaiting) {
            return;
        }
        judgementWaiting = true;
        nudgeQueue = nudgeQueue
            .then(async () => {
                judgementWaiting = false;
                const lineRecord = latestLineRecord;
                // Phase 4: the brain judges a rolling window of the
                // conversation (newest line included, added above),
                // plus where the meeting stands against the clock.
                const decision = await nudger.decide({
                    transcript: cockpit.recentPeople(40),
                    time: cockpit.timeState(),
                });
                await handleDecision(decision, lineRecord);
            })
            .catch((error) => {
                console.error('Nudge pipeline error:', error);
            });
    };

    if (PLATFORM === 'orvaly') {
        await runOrvaly();
        return;
    }

    async function runOrvaly() {
        console.log('\n=== Clarus: connecting to Orvaly (no browser - listen and say through Orvaly\'s MCP server)... ===\n');
        const listenArgs: Record<string, unknown> = {};
        const client = new OrvalyClient({
            url: process.env.ORVALY_MCP_URL || undefined,
            getToken: async () => (process.env.ORVALY_MCP_URL && !process.env.ORVALY_TOKEN ? undefined : getAccessToken()),
        });
        orvalyClient = client;
        try {
            await client.connect();
        } catch (error) {
            console.error('\n>>> PROBLEM: could not connect to Orvaly. <<<\n', error instanceof Error ? error.message : error);
            await shutdown('could not connect to Orvaly');
            return;
        }
        console.log(`ORVALY >>> connected. listen = ${client.toolNames().listen}, say = ${client.toolNames().say}`);

        let joinedWith = '';
        // Take a seat FIRST: listen and say are both refused without one.
        // The seat comes from the "Bring my agent" code (Agents > Bring my
        // agent in the call), or a call link / meeting id.
        if (client.toolNames().join) {
            // The rehearsal server admits anyone, so it needs no real code.
            const rehearsing = Boolean(process.env.ORVALY_MCP_URL);
            let call = process.env.ORVALY_JOIN_CODE || process.env.ORVALY_CALL || (rehearsing ? 'rehearsal' : '');
            // Hosted: nobody can set a code in advance, so the board asks for it.
            const fromBoard = !call;
            if (fromBoard) {
                console.log('ORVALY >>> waiting for the join code on the board.');
                call = await cockpit.waitForCode(60 * 60_000, 'needs-code') ?? '';
            }
            joinedWith = call;
            if (!call) {
                console.error('\n>>> PROBLEM: no ORVALY_JOIN_CODE. <<<\nIn the Orvaly call open Agents > Bring my agent, copy the code, and put it in .env as ORVALY_JOIN_CODE=...\n');
                await shutdown('no Orvaly join code');
                return;
            }
            while (fromBoard && call) {
                // A mistyped or used code is asked for again, not the end of the meeting.
                try { await client.join(call); break; } catch (error) {
                    console.log(`REJOIN >>> ${error instanceof Error ? error.message.slice(0, 200) : error}`);
                    call = joinedWith = await cockpit.waitForCode(60 * 60_000, 'needs-code', 'Orvaly did not accept that code. Press Bring my agent again for a new one.') ?? '';
                    if (!call) { await shutdown('no Orvaly join code'); return; }
                }
            }
            try {
                if (!fromBoard) await client.join(call);
                console.log('ORVALY >>> waiting in the lobby - admit Clarus from the call.');
            } catch (error) {
                console.error('\n>>> PROBLEM: could not take a seat in the Orvaly call. <<<\n', error instanceof Error ? error.message : error);
                // 16 Dec: Orvaly's new "Bring my agent" links (…#place=XXXX-XXXX) were
                // refused for Clarus but accepted by Claude's own Orvaly connector.
                if (/place_code_not_found|call_not_found/.test(String(error instanceof Error ? error.message : error))) {
                    console.error('>>> Orvaly did not accept that code for Clarus. Press Bring my agent for a fresh code and try again.\n>>> If it is refused again, ask Claude (in this chat) to join with its own Orvaly connection instead.\n');
                }
                await shutdown('could not join the Orvaly call');
                return;
            }
        }
        const meeting = new OrvalyMeeting({
            client,
            listenArgs,
            waitS: Number(process.env.ORVALY_WAIT_S ?? 5),
            debug: Boolean(process.env.ORVALY_DEBUG),
            pollMs: Number(process.env.ORVALY_POLL_MS ?? 2000),
            onFinishedLine: (line) => {
                console.log(`CAPTION >>> ${line.speaker}: ${line.text}`);
                // Other agents are shown on the board, but only people decide or ask.
                if (line.fromAgent) { cockpit.addTranscriptLine(line); return; }
                handleLine(line);
            },
            // Orvaly stitches "Clarus." + "can you recap..." back into one
            // sentence even when the transcript splits them (live, 4 Dec).
            onAddressed: (raw) => {
                const address = { ...raw, text: heardNames(raw.text) };
                console.log(`ADDRESSED >>> ${address.by ?? 'Someone'}: ${address.text}`);
                // Orvaly flags FOLLOW-ON lines as addressed too, not only lines that
                // say Clarus's name. Live on 7 Dec the founder said "...we want to
                // basically create..." with no name, Orvaly flagged it, and Clarus
                // answered "Only Calvin can change what I'm tracking." From anyone
                // but the owner, act only when they actually say the name.
                if (!isOwner(address.by, ownerName) && !namesAgent(address.text, CALL_NAME)) return;
                if (saysToBoris(address.text)) return;
                // Orvaly's stitched copy beats the pieces still being gathered.
                dropSpoken(address.by);
                if (askedOfClarus(address.text, CALL_NAME)) record.log('request-heard', `${address.by ?? 'Someone'}: ${address.text}`.slice(0, 300), { speaker: address.by ?? null, text: address.text, via: 'addressed' });
                handleRequest(address.text, address.by, address.id);
            },
        });
        orvaly = meeting;
        chat = meeting;
        cockpit.setMeetingStatus('in-meeting');
        if (resumeCanvas) { canvasOn = true; scheduleCanvasSync(); } // back mid-call: keep the Canvas going
        record.joined();
        const posted = await meeting.sendMessageReliably(`${greetingFor(ownerName)} Say "${CALL_NAME}, recap" any time for where the decisions stand.`);
        console.log(posted ? '\n>>> STATUS: Greeting posted to the Orvaly call. <<<\n' : '\n>>> PROBLEM: Greeting did not post - carrying on. <<<\n');
        // Losing the seat is not the call ending. On 21 Dec Orvaly dropped Clarus
        // mid-call and it packed up and left. Now: try to get back in, and if
        // Orvaly wants a new code, keep the board open and ask for one.
        // No reason at all is how a plain end of call looks: treat it as over.
        const OVER = /^(?:call_ended|owner_left|left|none given)$/;
        // Dropped again within a minute, three times running: stop trying.
        let quickDrops = 0;
        let runningSince = Date.now();
        const getBackIn = async (code: string) => {
            if (meeting.status === 'failed') await client.reconnect();
            await client.join(code);
            console.log('ORVALY >>> back in the lobby - admit Clarus from the call.');
            canvasPiece = undefined; // a new seat cannot update the old seat's picture
            canvasPicture = '';
            cockpit.setMeetingStatus('in-meeting');
            if (canvasOn) scheduleCanvasSync();
        };
        let end = await meeting.run();
        while (!shuttingDown && (end === 'failed' || (end === 'ended' && !OVER.test(meeting.endReason)))) {
            const why = end === 'failed' ? 'connection lost' : meeting.endReason;
            quickDrops = Date.now() - runningSince < 60_000 ? quickDrops + 1 : 0;
            if (quickDrops >= 3) { console.log('DROPPED >>> keeps being dropped - stopping'); break; }
            record.log('agent-dropped', `Clarus dropped out of the call (${why}).`, { reason: why });
            console.log(`DROPPED >>> ${why}`);
            let back = false;
            // Taken out by a person: coming straight back in would be rude.
            if (!/removed|declined|kicked/.test(why)) {
                for (let i = 0; i < 3 && !back; i++) {
                    await new Promise((r) => setTimeout(r, 2_000 * (i + 1)));
                    try { await getBackIn(joinedWith); back = true; } catch (error) { console.log(`REJOIN >>> ${error instanceof Error ? error.message.slice(0, 200) : error}`); }
                }
            }
            while (!back && !shuttingDown) {
                console.log('REJOIN >>> waiting for a new code: press Bring my agent and paste it on the board.');
                const code = await cockpit.waitForCode(10 * 60_000);
                if (!code) break;
                try { await getBackIn(code); joinedWith = code; back = true; } catch (error) { console.log(`REJOIN >>> ${error instanceof Error ? error.message.slice(0, 200) : error}`); }
            }
            if (!back) break;
            record.log('agent-rejoined', 'Clarus is back in the call.', {});
            runningSince = Date.now();
            end = await meeting.run();
        }
        if (shuttingDown) return;
        await nudgeQueue.catch(() => { /* already logged */ });
        await shutdown(end === 'ended' ? 'the Orvaly call ended' : end === 'failed' ? 'lost the connection to Orvaly' : 'stopped');
    }

    console.log('\n=== Clarus bot: brief received - opening the meeting link... ===\n');
    // Which browser to drive. Locally this stays installed Google Chrome
    // ('chrome') because Playwright's bundled Chromium won't start on this
    // PC. The Docker container (Phase 6) has no Chrome - it sets
    // ZEUS_BROWSER_CHANNEL=bundled to use the image's bundled Chromium.
    // Default unchanged: without that setting, behaviour is exactly as before.
    const browserChannel = process.env.ZEUS_BROWSER_CHANNEL === 'bundled' ? undefined : 'chrome';
    browser = await chromium.launch({
        headless: false,   // hard requirement: always visible (the container provides a virtual screen)
        channel: browserChannel,
        // Hosted, several accounts share one server: the browser's own sandbox keeps a
        // bad web page shut inside it. Switched on only where the server allows it.
        chromiumSandbox: process.env.CLARUS_BROWSER_SANDBOX === '1',
        args: [
            '--use-fake-ui-for-media-stream',     // auto-accept any mic/camera permission popup
            '--use-fake-device-for-media-stream', // hand Teams a fake mic/camera instead of real hardware
        ],
    });
    const context = await browser.newContext({
        ...(PLATFORM === 'meet' ? { locale: 'en-GB' } : {}), // Clarus finds its way round by Meet's English labels
        viewport: { width: 1600, height: 900 }, // wide enough that Teams doesn't hide toolbar buttons in the More menu
        // Teams was set up with this one. Meet refuses old versions, so there it says what it really is.
        ...(PLATFORM === 'meet' ? {} : { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36' }),
    });
    const page = await context.newPage();

    if (PLATFORM === 'meet') {
        const call = new MeetCall(page);
        // Say why on the board, long enough to be read, then finish.
        const giveUp = async (why: string) => {
            console.log(`MEET >>> could not join: ${why}`);
            cockpit.setMeetingStatus('refused');
            cockpit.setProblem(why);
            await new Promise((r) => setTimeout(r, 90_000));
            await shutdown('could not join the Google Meet call');
        };
        const no = await call.askToJoin(activeMeetingUrl).catch((error) => { console.error('Meet join error:', error); return 'Google Meet did not open. Try again.'; });
        if (no) { await giveUp(no); return; }
        let joined = false, last = '', lostAt = 0;
        for (;;) {
            const now = await call.where();
            if (now !== last) {
                if (now === 'lobby') console.log('\n>>> STATUS: In the waiting room (lobby). Waiting to be admitted. <<<\n');
                last = now;
            }
            if (now === 'over' && joined) { call.stop(); await nudgeQueue.catch(() => { /* logged */ }); await shutdown('the Google Meet call ended'); return; }
            if (now !== 'in-meeting') {
                const why = await call.refused();
                if (why && joined) { call.stop(); await shutdown(why); return; }
                if (why) { await giveUp(why); return; }
            }
            cockpit.setMeetingStatus(now === 'in-meeting' ? 'in-meeting' : now === 'lobby' ? 'lobby' : 'unknown');
            if (now === 'in-meeting' && !joined) {
                joined = true;
                chat = call;
                record.joined();
                console.log('\n>>> STATUS: Admitted! Clarus bot is now IN the meeting. <<<\n');
                await page.waitForTimeout(2000);
                await call.settleIn();
                const posted = await call.sendMessageReliably(`${greetingFor(ownerName)} Say "${CALL_NAME}, recap" any time for where the decisions stand.`);
                if (!posted) console.error('\n>>> PROBLEM: Greeting did not post - carrying on. <<<\n');
                try {
                    await call.readCaptions((line) => { console.log(`CAPTION >>> ${line.speaker}: ${line.text}`); handleLine(line); });
                    console.log('\n>>> STATUS: Live captions are ON. <<<\n');
                } catch (error) {
                    console.error('\n>>> PROBLEM: Could not turn on / read live captions. <<<\n', error);
                    cockpit.setProblem("I'm in the call but can't read Google Meet's captions, so I can't follow what is said.");
                    void call.sendMessage("[CLARUS] I can't read the captions in this call, so I can't follow what's said.");
                }
            }
            if (now === 'unknown' && joined) {
                lostAt ||= Date.now();
                if (Date.now() - lostAt >= MEETING_LOST_MS) { call.stop(); await shutdown('the meeting appears to be over (out of the room for 90s)'); return; }
            } else lostAt = 0;
            const left = cockpit.timeState().remainingMinutes;
            if (left !== null && left < -OVERTIME_LIMIT_MINUTES) { call.stop(); await shutdown(`hard overtime limit reached (${OVERTIME_LIMIT_MINUTES} min past the scheduled end)`); return; }
            await page.waitForTimeout(3000);
        }
    }

    const join = new JoinProcedure({ botId, page });
    const teamsChat = new ChatProcedure({ botId, page });
    chat = teamsChat;

    await join.startMeetingLauncherFlow({ meetingUrl: activeMeetingUrl });
    await join.joinMeetingLobbyFlow();

    console.log('\n=== Clarus bot: join clicked. Watching status (Ctrl+C here to quit)... ===\n');

    let lastState = '';
    let inMeetingSince: number | null = null;
    let chatMessagePosted = false;
    let captionsStarted = false;
    let wasInMeeting = false;   // the bot made it into the room at least once
    let lostSince: number | null = null; // when the meeting stopped being visible
    while (true) {
        let state = 'unknown';
        if (await join.isInMeeting({})) {
            state = 'in-meeting';
        } else if (await join.isInMeetingLobby({})) {
            state = 'lobby';
        }

        // Keep the cockpit header honest about where the agent is.
        cockpit.setMeetingStatus(state === 'in-meeting' ? 'in-meeting' : state === 'lobby' ? 'lobby' : 'unknown');

        // Auto-shutdown, same rules as the cloud bot: once the bot has been
        // in the meeting, being lost for 90s means the call ended (or we
        // were removed) - kill the process instead of idling forever. And
        // whatever happens, never linger absurdly far past the scheduled end.
        if (state === 'in-meeting') {
            wasInMeeting = true;
            lostSince = null;
        } else if (wasInMeeting) {
            lostSince = lostSince ?? Date.now();
            if (Date.now() - lostSince >= MEETING_LOST_MS) {
                await shutdown('the meeting appears to be over (out of the room for 90s)');
            }
        }
        const remainingMinutes = cockpit.timeState().remainingMinutes;
        if (remainingMinutes !== null && remainingMinutes < -OVERTIME_LIMIT_MINUTES) {
            await shutdown(`hard overtime limit reached (${OVERTIME_LIMIT_MINUTES} min past the scheduled end)`);
        }

        if (state !== lastState) {
            if (state === 'lobby') {
                console.log('\n>>> STATUS: In the waiting room (lobby). Waiting to be admitted. <<<\n');
            } else if (state === 'in-meeting') {
                inMeetingSince = Date.now();
                record.joined(); // audit trail: the agent is in the room (first time only)
                console.log('\n>>> STATUS: Admitted! Clarus bot is now IN the meeting. <<<\n');
            } else {
                console.log('\n>>> STATUS: Not in lobby or meeting (page may still be loading, or the call ended). <<<\n');
            }
            lastState = state;
        }

        // Phase 5: once admitted, post the greeting - reliably. The send is
        // confirmed (the compose box must clear) and retried a few times,
        // because this message becomes customisable later and must not be
        // hit-or-miss.
        if (state === 'in-meeting' && !chatMessagePosted) {
            chatMessagePosted = true; // one greeting per meeting - retries live inside sendMessageReliably
            await page.waitForTimeout(3000); // let the meeting UI settle first
            const posted = await teamsChat.sendMessageReliably(greetingFor(ownerName));
            if (posted) {
                console.log('\n>>> STATUS: Greeting posted to the meeting chat. <<<\n');
            } else {
                console.error('\n>>> PROBLEM: Greeting did not post after several attempts - carrying on without it. <<<\n');
            }
        }

        // Turn on live captions and print finished lines.
        if (state === 'in-meeting' && chatMessagePosted && !captionsStarted) {
            captionsStarted = true; // only try once, even if it fails
            try {
                const captions = new CaptionsProcedure({
                    botId,
                    page,
                    // Every finished caption line goes to the cockpit's
                    // transcript, then to the nudge brain.
                    onFinishedLine: (line) => handleLine(line),
                });
                await captions.enableCaptionsFlow();
                await captions.subscribeToCaptions();
                console.log('\n>>> STATUS: Live captions are ON. Speak - finished lines print below as CAPTION >>> lines. <<<\n');
            } catch (error) {
                console.error('\n>>> PROBLEM: Could not turn on / read live captions. <<<\n', error);
            }
        }

        // Report a stable minute in the meeting.
        if (state === 'in-meeting' && inMeetingSince && Date.now() - inMeetingSince >= 60000) {
            console.log('>>> STATUS: Stable in meeting for 60+ seconds. <<<');
            inMeetingSince = null; // print this only once
        }

        await page.waitForTimeout(5000);
    }
};

main().catch((error) => {
    console.error('\n=== Clarus bot hit a fatal error ===\n', error);
    process.exit(1);
});
