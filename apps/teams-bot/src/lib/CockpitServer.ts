import * as Business from './BusinessMemory';
import { callName, linkKind, linkKindHere } from './meetingLinks';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { Logger } from './Logger';
import { Condition, MAX_CONDITIONS } from '../conditions';
import { listRecords, readRecord, computeMetrics, applyActionUpdate, recordsDir } from './MeetingRecord';
import { Ledger } from './Ledger';
import { CalendarLike, UpcomingMeeting } from './CalendarConnector';
import { startSend, cancelSend, dispatchSend, recoverInterruptedSends, SEND_HOLD_MS } from './FollowUps';
import { postFollowUpToOrvaly } from '../connectors/orvaly/thread';
import { loadAuth as loadOrvalyAuth } from '../connectors/orvaly/auth';

/** Phase 10 M3: one turn of the chat-mode briefing, answered by the model
 *  (wired to Nudger.briefChat in gate.ts; null when there's no API key). */
export type BriefChatHandler = (
    history: Array<{ from: 'owner' | 'agent', text: string }>,
    meetings: Array<{ index: number, subject: string, start: string, durationMinutes: number, hasTeamsLink: boolean, account: string | null, description?: string }>,
    calendarConnected: boolean,
    ids: Array<{ id: string }>,
) => Promise<{
    reply: string,
    proposeMeeting: number | null,
    showList: boolean,
    proposeConditions: string[] | null,
    brief: {
        meetingIndex: number | null, meetingUrl: string | null, meetingName: string,
        lengthMinutes: number, ownerName: string, conditions: string[], context: string, reasonsRequired: boolean, project: string,
    } | null,
} | null>;

/**
 * CockpitServer is the owner's private window into the running agent.
 *
 * It lives INSIDE the bot process (no second service, no database) and
 * does two jobs:
 *
 *   1. Keeps the live meeting state in memory: the transcript so far and
 *      every nudge the agent has fired. (The conditions array itself is
 *      shared with the Nudger, which mutates it.)
 *   2. Runs a tiny web server - GET / serves the cockpit page, and
 *      GET /state answers with the current state as JSON, which the page
 *      polls every ~1.5 seconds.
 *
 * Built on Node's built-in http module - no dependencies, per project
 * constraints.
 */

/** One cleaned caption line, plus whether it settled a condition */
export type TranscriptRecord = {
    speaker: string;
    text: string;
    ts: string;
    /** true if this line closed one of the owner's conditions */
    hit: boolean;
    /** Said by an AI agent, not a person: shown on the board, never judged. */
    fromAgent?: boolean;
    /** The owner answering Clarus's own question ("yes, track it"): agrees to no outcome. */
    toClarus?: boolean;
    /** When it reached Clarus (ms): what came after a question, and what came before it. */
    heardAt?: number;
};

/** The owner's typed brief, exactly as submitted from the briefing screen */
export type Brief = {
    meetingName: string;
    /** 1-3 free-text condition labels, any wording */
    labels: string[];
    /** Optional extra guidance for the agent ("Maya holds the budget") */
    context: string;
    /** Phase 4: the meeting's scheduled length in minutes (default 30) */
    lengthMinutes: number;
    /** Phase 5: the owner's name, so the agent can flag when the room needs them ('' if not given) */
    ownerName: string;
    /** Phase 18 M2: ask the room for the reason behind EVERY decision */
    reasonsRequired: boolean;
    /** Phase 18 M3: the ledger project these decisions are filed under ('' if none) */
    project: string;
    /** Phase 10: the meeting link to join - from a calendar pick, a pasted
     *  link in the form, or (fallback) the URL the bot was launched with. */
    meetingUrl: string;
    /** Phase 12: ISO start time from the calendar pick - null when unknown.
     *  A future start makes the bot WAIT and join ~2 min before. */
    meetingStart: string | null;
    /** Phase 12: the calendar event's id - lets the waiting bot follow the
     *  event when it is moved or cancelled. Null for pasted links. */
    calendarEventId: string | null;
    /** Phase 14: the event's attendee list - follow-up recipient suggestions.
     *  Empty for pasted links (names heard in the room still apply). */
    attendees?: Array<{ name: string, email: string | null }>;
};

/** A live board change made from the cockpit (edit an existing condition, or add one) */
export type ConditionChange =
    | { kind: 'edited', id: string, before: string, after: string, reopened: boolean }
    | { kind: 'added', id: string, label: string }
    | { kind: 'removed', id: string, label: string, status: string };

/** One change to the board, from the cockpit or from the owner in the call. */
export type ConditionOp = { op: 'edit' | 'add' | 'remove', id?: string, label?: string };

/** Phase 5: one moment the room named the owner in a way that needs them */
export type MentionRecord = {
    speaker: string;
    /** Their exact words, verbatim from the transcript */
    quote: string;
    at: string;
};

/** One nudge the agent posted to the meeting chat */
export type NudgeRecord = {
    text: string;
    /** The condition it pushes on - null for a pure owner directive */
    conditionId: string | null;
    at: string;
    /** true if the owner's private steer produced this message */
    steered: boolean;
};

export class CockpitServer {
    /** Keep at most this many transcript lines in memory */
    private static readonly MAX_TRANSCRIPT_LINES = 200;

    private readonly conditions: Condition[];
    private readonly port: number;
    private readonly logger: Logger;
    private readonly startedAt = new Date().toISOString();
    /** Phase 5: the Teams link the bot was launched with - the Join call button opens it */
    /** Phase 10: no longer readonly - a calendar pick or pasted link at
     *  brief time replaces the (now optional) launch-argument URL. */
    private meetingUrl: string;
    /** Phase 10: the owner's Outlook calendar, when configured (read-only) */
    private readonly calendar: CalendarLike | null;
    /** 12 Dec: sends waiting out their 30-second hold, "file#actionId" -> timer */
    private readonly sendTimers = new Map<string, ReturnType<typeof setTimeout>>();

    private _scheduleSend(file: string, actionId: string) {
        const key = `${file}#${actionId}`;
        this._clearSend(file, actionId);
        this.sendTimers.set(key, setTimeout(() => {
            this.sendTimers.delete(key);
            void dispatchSend(file, actionId, {
                calendar: this.calendar,
                // Only when Clarus is signed in to Orvaly; otherwise just Outlook.
                postToOrvaly: loadOrvalyAuth() || process.env.ORVALY_TOKEN ? postFollowUpToOrvaly : null,
            });
        }, SEND_HOLD_MS));
    }

    private _clearSend(file: string, actionId: string) {
        const key = `${file}#${actionId}`;
        const timer = this.sendTimers.get(key);
        if (timer) clearTimeout(timer);
        this.sendTimers.delete(key);
    }
    /** Phase 10 M3: the chat-mode briefing brain (null without an API key) */
    private readonly onBriefChat: BriefChatHandler | null;
    /** The chat briefing so far, and the last calendar fetch (URLs stay here, server-side) */
    private readonly chatHistory: Array<{ from: 'owner' | 'agent', text: string }> = [];
    private chatMeetings: UpcomingMeeting[] = [];
    /** Called with the owner's instruction the moment POST /command receives one */
    private readonly onCommand: (instruction: string) => void;
    /** Called ONCE with the owner's brief when POST /setup accepts it */
    private readonly onSetup: (brief: Brief) => void;
    /** Kill switch: called when the owner presses the cockpit's Kill bot button */
    private readonly onShutdown: (restarting: boolean) => void;
    /** Live condition editing: called after POST /conditions mutates the board,
     *  so the caller can audit-log the change and re-judge the transcript. */
    private readonly onConditionsChanged: (change: ConditionChange) => void;

    private meetingStatus: 'refused' | 'connecting' | 'scheduled' | 'lobby' | 'in-meeting' | 'dropped' | 'needs-code' | 'unknown' = 'connecting';
    private codeProblem = '';
    /** Set while Clarus is out of the call and waiting for a new code. */
    private onNewCode: ((code: string) => void) | null = null;
    private briefed = false;
    private briefedAt: string | null = null;
    private meetingName: string | null = null;
    /** Phase 12: the picked meeting's ISO start - the page shows "starts …" until then */
    private meetingStart: string | null = null;
    /** Phase 4: scheduled length from the brief, and when the bot got into the room */
    private scheduledMinutes = 30;
    private meetingJoinedAt: string | null = null;
    private readonly transcript: TranscriptRecord[] = [];
    private readonly nudges: NudgeRecord[] = [];
    /** The owner's sent instructions, echoed straight into the feed chat-style */
    private readonly ownerMessages: Array<{ text: string, at: string }> = [];
    /** Phase 5: moments the room said it needs the owner */
    private readonly mentions: MentionRecord[] = [];
    private ownerName = '';

    constructor(args: {
        botId: string,
        conditions: Condition[],
        port: number,
        meetingUrl: string,
        onCommand: (instruction: string) => void,
        onSetup: (brief: Brief) => void,
        onShutdown: (restarting: boolean) => void,
        onConditionsChanged?: (change: ConditionChange) => void,
        calendar?: CalendarLike | null,
        onBriefChat?: BriefChatHandler | null,
    }) {
        this.conditions = args.conditions;
        this.port = args.port;
        this.meetingUrl = args.meetingUrl;
        this.calendar = args.calendar ?? null;
        this.onBriefChat = args.onBriefChat ?? null;
        this.onCommand = args.onCommand;
        this.onSetup = args.onSetup;
        this.onShutdown = args.onShutdown;
        this.onConditionsChanged = args.onConditionsChanged ?? (() => { /* nothing to notify */ });
        this.logger = new Logger({ source: 'cockpit-server', botId: args.botId });
    }

    /**
     * ================================================
     * State updates (called from gate.ts as the meeting runs)
     * ================================================
     */

    /** Records a finished caption line. Returns the record so the caller can flag it as a hit later. */
    public addTranscriptLine(line: { speaker: string, text: string, ts: string, fromAgent?: boolean }): TranscriptRecord {
        const record: TranscriptRecord = { ...line, hit: false, heardAt: Date.now() };
        this.transcript.push(record);
        if (this.transcript.length > CockpitServer.MAX_TRANSCRIPT_LINES) {
            this.transcript.shift();
        }
        return record;
    }

    /** Records a nudge the agent fired */
    public addNudge(nudge: { text: string, conditionId: string | null, steered?: boolean }) {
        this.nudges.push({
            text: nudge.text,
            conditionId: nudge.conditionId,
            steered: nudge.steered ?? false,
            at: new Date().toISOString(),
        });
    }

    /** The last few lines said by PEOPLE - what decisions are judged on. On
     *  21 Dec a note from another company's agent reopened a decision. */
    public recentPeople(count: number): TranscriptRecord[] {
        // "Yes please, track that" answers Clarus. A practice call read it as a yes
        // to the £40 somebody had just floated, and closed the price (21 Dec).
        return this.transcript.filter((l) => !l.fromAgent).slice(-count)
            .map((l) => (l.toClarus ? { ...l, text: `${l.text} [said to Clarus about its own question. It agrees to NO outcome]` } : l));
    }

    /** The last few transcript lines - context for steer execution */
    public recentTranscript(count: number): TranscriptRecord[] {
        return this.transcript.slice(-count);
    }

    /** Phase 5: records that the room named the owner in a way that needs them */
    public addMention(mention: { speaker: string, quote: string }) {
        // The same remark can be re-reported if captions repeat - keep it once.
        const duplicate = this.mentions.some((m) => m.speaker === mention.speaker && m.quote === mention.quote);
        if (duplicate) {
            return;
        }
        this.mentions.push({ ...mention, at: new Date().toISOString() });
    }

    /** Lets the cockpit header show where the agent is (scheduled / lobby / in meeting) */
    /** Out of the call and can't get back alone: the board asks for a new code. null = gave up waiting. */
    public waitForCode(ms: number, status: 'dropped' | 'needs-code' = 'dropped', problem = ''): Promise<string | null> {
        this.meetingStatus = status;
        this.codeProblem = problem;
        return new Promise((resolve) => {
            const done = (code: string | null) => { clearTimeout(timer); this.onNewCode = null; resolve(code); };
            const timer = setTimeout(() => done(null), ms);
            this.onNewCode = done;
        });
    }

    /** Carrying on after a restart: what the board showed before it. */
    public carry() { return { nudges: this.nudges, mentions: this.mentions, transcript: this.transcript, meetingJoinedAt: this.meetingJoinedAt }; }
    public resume(from: Partial<ReturnType<CockpitServer['carry']>>) {
        this.nudges.unshift(...(from.nudges ?? []));
        this.mentions.unshift(...(from.mentions ?? []));
        this.transcript.unshift(...(from.transcript ?? []));
        if (from.meetingJoinedAt) this.meetingJoinedAt = from.meetingJoinedAt;
    }

    /** Something the owner should read on the board (why Clarus could not join, say). */
    public setProblem(text: string) { this.codeProblem = text; }
    public setMeetingStatus(status: 'refused' | 'connecting' | 'scheduled' | 'lobby' | 'in-meeting' | 'dropped' | 'needs-code' | 'unknown') {
        // Phase 4: the meeting clock starts the first time the bot is in the room.
        if (status === 'in-meeting' && !this.meetingJoinedAt) {
            this.meetingJoinedAt = new Date().toISOString();
        }
        this.meetingStatus = status;
    }

    /**
     * Phase 4: where the meeting stands against its scheduled length -
     * fed into the agent's decision prompt so nudges get more urgent as
     * time runs out. remainingMinutes is null until the bot is in the
     * meeting, and goes negative once the meeting runs over.
     */
    public timeState(): { scheduledMinutes: number, remainingMinutes: number | null } {
        if (!this.meetingJoinedAt) {
            return { scheduledMinutes: this.scheduledMinutes, remainingMinutes: null };
        }
        const elapsedMinutes = (Date.now() - Date.parse(this.meetingJoinedAt)) / 60000;
        return { scheduledMinutes: this.scheduledMinutes, remainingMinutes: this.scheduledMinutes - elapsedMinutes };
    }

    /**
     * ================================================
     * The web server
     * ================================================
     */

    public start() {
        const server = http.createServer((req, res) => {
            const url = (req.url ?? '/').split('?')[0];
            if (url === '/' || url === '/index.html') {
                this._serveCockpitPage(res);
            } else if (url === '/state') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(this._buildState()));
            } else if (url === '/command' && req.method === 'POST') {
                this._handleCommand(req, res);
            } else if (url === '/setup' && req.method === 'POST') {
                this._handleSetup(req, res);
            } else if (url === '/brief-chat' && req.method === 'POST') {
                this._handleBriefChat(req, res);
            } else if (url === '/brief-chat/reset' && req.method === 'POST') {
                // A freshly-loaded page starts a fresh conversation - without
                // this, the page's empty thread and the server's remembered
                // one drift apart after a reload (e.g. the OAuth round-trip).
                this.chatHistory.length = 0;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
            } else if (url === '/conditions' && req.method === 'POST') {
                this._handleConditions(req, res);
            } else if (url === '/calendar/status') {
                // Phase 10: {configured, connected, account} - drives which
                // calendar UI the briefing screen shows (or none at all).
                void (async () => {
                    const status = this.calendar
                        ? await this.calendar.status().catch(() => ({ configured: true, connected: false, account: null, accounts: [] as string[], selected: 'all' }))
                        : { configured: false, connected: false, account: null, accounts: [] as string[], selected: 'all' };
                    // 12 Dec: who approved follow-ups go from (null = sending not allowed yet).
                    // canSend tells the page this cockpit CAN send - the hosted hub
                    // serves the same page without it, and keeps the old handoff.
                    const sender = this.calendar?.sender && status.connected ? await this.calendar.sender().catch(() => null) : null;
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ ...status, canSend: Boolean(this.calendar?.sendMail) && status.configured, sender }));
                })();
            } else if (url === '/calendar/select' && req.method === 'POST') {
                // Which calendar feeds the pick-list: 'all' or one account.
                void this._readJson(req).then(async (body) => {
                    try {
                        const selected = await this.calendar!.setSelected(String((body as { account?: string }).account || 'all'));
                        res.writeHead(200, { 'content-type': 'application/json' });
                        res.end(JSON.stringify({ ok: true, selected }));
                    } catch (error) {
                        res.writeHead(400, { 'content-type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'select failed' }));
                    }
                });
            } else if (url === '/calendar/disconnect' && req.method === 'POST') {
                // Sign one account out; its meetings drop from the pick-list.
                void this._readJson(req).then(async (body) => {
                    try {
                        await this.calendar!.removeAccount(String((body as { account?: string }).account || ''));
                        res.writeHead(200, { 'content-type': 'application/json' });
                        res.end(JSON.stringify({ ok: true }));
                    } catch (error) {
                        res.writeHead(400, { 'content-type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'disconnect failed' }));
                    }
                });
            } else if (url === '/calendar/send-auth') {
                // "Allow Clarus to send from Outlook" - the opt-in wider sign-in.
                void (async () => {
                    try {
                        if (!this.calendar?.sendAuthUrl) throw new Error('not supported');
                        res.writeHead(302, { location: await this.calendar.sendAuthUrl() });
                        res.end();
                    } catch (error) {
                        this.logger.error({ message: 'Send sign-in URL failed', data: error });
                        res.writeHead(500, { 'content-type': 'text/plain' });
                        res.end('Calendar is not configured - set MS_CLIENT_ID and MS_CLIENT_SECRET in .env');
                    }
                })();
            } else if (url === '/calendar/auth') {
                // "Connect calendar" → bounce to Microsoft's own sign-in page.
                void (async () => {
                    try {
                        const signInUrl = await this.calendar!.authUrl();
                        res.writeHead(302, { location: signInUrl });
                        res.end();
                    } catch (error) {
                        this.logger.error({ message: 'Calendar auth URL failed', data: error });
                        res.writeHead(500, { 'content-type': 'text/plain' });
                        res.end('Calendar is not configured - set MS_CLIENT_ID and MS_CLIENT_SECRET in .env');
                    }
                })();
            } else if (url === '/auth/callback') {
                // Microsoft sends the owner back here with a one-time code.
                void (async () => {
                    try {
                        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
                        const state = params.get('state');
                        const account = await (this.calendar as { handleCallback(code: string, state?: string | null): Promise<string> }).handleCallback(params.get('code') ?? '', state);
                        const what = state === 'send' ? 'Clarus may now send approved follow-ups from' : 'Calendar connected as';
                        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
                        res.end(`<meta http-equiv="refresh" content="2;url=/"><body style="background:#0d1210;color:#eef4f0;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh"><p>${what} <b>${account.replace(/</g, '&lt;')}</b> - taking you back…</p></body>`);
                    } catch (error) {
                        this.logger.error({ message: 'Calendar sign-in failed', data: error });
                        res.writeHead(500, { 'content-type': 'text/plain' });
                        res.end('Calendar sign-in failed - check the terminal log, then try Connect calendar again.');
                    }
                })();
            } else if (url === '/calendar/meetings') {
                // The pick-list: the owner's next two weeks of meetings.
                void (async () => {
                    try {
                        const meetings = await this.calendar!.upcomingMeetings();
                        // The join links stay server-side knowledge as far as the
                        // owner is concerned - the page gets them only to post
                        // back on /setup, and never displays them.
                        res.writeHead(200, { 'content-type': 'application/json' });
                        res.end(JSON.stringify({ meetings }));
                    } catch (error) {
                        this.logger.error({ message: 'Calendar fetch failed', data: error });
                        res.writeHead(409, { 'content-type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, error: 'Calendar not connected - click Connect calendar on the briefing screen.' }));
                    }
                })();
            } else if (url === '/api/ledger' || url.startsWith('/api/ledger/')) {
                // Phase 18 M5: the read-only API for other tools (and the MCP
                // server). Token-protected even on localhost; GET only.
                const send = (code: number, payload: object) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
                if (req.method !== 'GET') {
                    send(405, { ok: false, error: 'The ledger API is read-only.' });
                } else if (!Ledger.checkToken(Ledger.bearer(req.headers.authorization))) {
                    send(401, { ok: false, error: 'A valid ledger API token is required (Authorization: Bearer <token>).' });
                } else if (url === '/api/ledger') {
                    const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
                    const listed = Ledger.list({ project: params.get('project') ?? '', status: params.get('status') ?? '', q: params.get('q') ?? '' });
                    send(200, { entries: listed.entries, projects: listed.projects, counts: listed.counts });
                } else {
                    const entry = Ledger.get(decodeURIComponent(url.slice('/api/ledger/'.length)));
                    send(entry ? 200 : 404, entry ?? { ok: false, error: 'ledger entry not found' });
                }
            } else if (url === '/ledger/ask' && req.method === 'POST') {
                // Phase 18 M5: ask the ledger - ONE API call, answered only from entries.
                void this._readJson(req).then(async (raw) => {
                    const body = raw as { question?: unknown, project?: unknown };
                    const result = await Ledger.ask(typeof body.question === 'string' ? body.question : '', {
                        project: typeof body.project === 'string' ? body.project : '',
                        apiKey: process.env.ANTHROPIC_API_KEY ?? '',
                    });
                    res.writeHead(result.ok ? 200 : result.status, { 'content-type': 'application/json' });
                    res.end(JSON.stringify(result));
                });
            } else if (url === '/ledger/token') {
                // The API token: status (GET), create (POST), revoke (DELETE).
                // The token itself is returned ONCE, by POST, and never again.
                const payload = req.method === 'POST' ? { ok: true, ...Ledger.createToken() }
                    : req.method === 'DELETE' ? Ledger.revokeToken()
                    : Ledger.tokenStatus();
                res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
                res.end(JSON.stringify(payload));
            } else if (url === '/business' && req.method === 'POST') {
                // The owner's answers: nothing is added anywhere without one of these.
                void this._readJson(req).then((raw) => {
                    const b = raw as { op?: unknown, id?: unknown, label?: unknown };
                    const id = typeof b.id === 'string' ? b.id : '', op = String(b.op ?? '');
                    const by = this.ownerName || process.env.CLARUS_OWNER_NAME || 'the owner';
                    let r: { ok: boolean, status?: number, error?: string } = { ok: true };
                    if (op === 'yes' || op === 'no' || op === 'undo') r = Business.answer(id, op, typeof b.label === 'string' ? b.label : '', by);
                    else if (op === 'agenda-yes' || op === 'agenda-no') r.ok = Business.answerAgenda(id, op === 'agenda-yes');
                    else if (op === 'forget') r.ok = Business.forget(id);
                    else if (op === 'forget-all') Business.forgetAll();
                    else if (op === 'on' || op === 'off') Business.setLearning(op === 'on');
                    else r = { ok: false, status: 400, error: 'unknown' };
                    res.writeHead(r.ok ? 200 : r.status ?? 404, { 'content-type': 'application/json' });
                    res.end(JSON.stringify(r.ok ? { ok: true } : { ok: false, error: r.error ?? 'That has gone. Refresh the page.' }));
                });
            } else if (url === '/business') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(Business.view()));
            } else if (url === '/business/upcoming') {
                // What to put on the meetings already in the calendar.
                void (async () => {
                    let agendas: unknown[] = [];
                    try {
                        if (this.calendar && (await this.calendar.status()).connected) {
                            agendas = await Business.planUpcoming(await this.calendar.upcomingMeetings(), process.env.ANTHROPIC_API_KEY ?? '');
                        }
                    } catch (error) { this.logger.error({ message: 'Could not plan the coming meetings', data: error }); }
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ agendas }));
                })();
            } else if (url === '/ledger') {
                // Phase 18 M3: the company decision ledger - filtered entries
                // plus the filter options (projects, per-status counts).
                const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(Ledger.list({
                    project: params.get('project') ?? '', status: params.get('status') ?? '', q: params.get('q') ?? '',
                })));
            } else if ((url === '/ledger/resolve' || url === '/ledger/dismiss-clash' || url === '/ledger/ask-decider') && req.method === 'POST') {
                // Phase 18 M4: a PERSON settles a clash - confirm which
                // decision stands, say it is not a clash, or draft a
                // message to the decider (approval-gated, Phase 14 actions).
                void this._readJson(req).then((raw) => {
                    const body = raw as { clashId?: unknown, standsId?: unknown };
                    const clashId = typeof body.clashId === 'string' ? body.clashId : '';
                    const by = this.ownerName || 'the owner';
                    const send = (code: number, payload: object) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
                    if (url === '/ledger/ask-decider') {
                        const drafted = Ledger.draftAskDecider(clashId, recordsDir());
                        send(drafted.ok ? 200 : drafted.status, drafted);
                    } else if (url === '/ledger/dismiss-clash') {
                        const dismissed = Ledger.dismissClash(clashId, by);
                        send(dismissed.ok ? 200 : dismissed.status, dismissed);
                    } else {
                        const result = Ledger.resolveClash(clashId, typeof body.standsId === 'string' ? body.standsId : '', by);
                        if (!result.ok) { send(result.status, result); return; }
                        // The audit trail: noted on the meeting record of each decision.
                        for (const entry of [result.stands, result.replaced]) {
                            if (entry.sourceRecord) {
                                Ledger.appendRecordEvent(path.join(recordsDir(), entry.sourceRecord), {
                                    type: 'decision-superseded',
                                    detail: `${result.confirmedBy} confirmed "${result.stands.statement}" stands; "${result.replaced.statement}" is superseded`,
                                    data: { standsId: result.stands.id, supersededId: result.replaced.id, confirmedBy: result.confirmedBy },
                                });
                            }
                        }
                        send(200, { ok: true });
                    }
                });
            } else if (url.startsWith('/ledger/')) {
                const entry = Ledger.get(decodeURIComponent(url.slice('/ledger/'.length)));
                res.writeHead(entry ? 200 : 404, { 'content-type': 'application/json' });
                res.end(JSON.stringify(entry ?? { ok: false, error: 'ledger entry not found' }));
            } else if (url === '/history') {
                const entries = listRecords();
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ entries, metrics: computeMetrics(entries) }));
            } else if (url.startsWith('/history/') && url.endsWith('/action') && req.method === 'POST') {
                // Phase 14 M2: the owner's verdict on one drafted action -
                // approve / dismiss / edit / Add-Clarus toggle, audit-logged.
                const file = url.slice('/history/'.length, -'/action'.length);
                let body = '';
                req.on('data', (chunk) => { body += chunk; });
                req.on('end', () => {
                    try {
                        const parsed = JSON.parse(body) as { actionId?: unknown, op?: unknown, body?: unknown, addClarus?: unknown, recipients?: unknown, when?: unknown };
                        const actionId = typeof parsed.actionId === 'string' ? parsed.actionId : '';
                        // 12 Dec: Send (held 30 s on the server) and Cancel.
                        if (parsed.op === 'send' || parsed.op === 'cancel') {
                            const sendResult = parsed.op === 'send'
                                ? startSend(file, { actionId, recipients: parsed.recipients, when: parsed.when })
                                : cancelSend(file, actionId);
                            if (sendResult.ok && parsed.op === 'send') this._scheduleSend(file, actionId);
                            if (sendResult.ok && parsed.op === 'cancel') this._clearSend(file, actionId);
                            res.writeHead(sendResult.ok ? 200 : sendResult.status, { 'content-type': 'application/json' });
                            res.end(JSON.stringify(sendResult.ok ? { ok: true, record: sendResult.record, holdMs: SEND_HOLD_MS } : { ok: false, error: sendResult.error }));
                            return;
                        }
                        const result = applyActionUpdate(file, {
                            actionId: typeof parsed.actionId === 'string' ? parsed.actionId : '',
                            op: typeof parsed.op === 'string' ? parsed.op : '',
                            body: parsed.body,
                            addClarus: parsed.addClarus,
                        });
                        res.writeHead(result.ok ? 200 : result.status, { 'content-type': 'application/json' });
                        res.end(JSON.stringify(result.ok ? { ok: true, record: result.record } : { ok: false, error: result.error }));
                    } catch {
                        res.writeHead(400, { 'content-type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, error: 'body must be JSON' }));
                    }
                });
            } else if (url.startsWith('/history/')) {
                const recordFile = url.slice('/history/'.length);
                // A send left 'sending' by a restart (no timer here) is marked failed, never left hanging.
                if (![...this.sendTimers.keys()].some((k) => k.startsWith(`${recordFile}#`))) recoverInterruptedSends(recordFile);
                const record = readRecord(recordFile);
                res.writeHead(record ? 200 : 404, { 'content-type': 'application/json' });
                res.end(JSON.stringify(record ?? { ok: false, error: 'record not found' }));
            } else if (url === '/rejoin' && req.method === 'POST') {
                void this._readJson(req).then((raw) => {
                    const text = String((raw as { code?: unknown }).code ?? '');
                    // The whole "Join my Orvaly call ..." message can be pasted, not just the code.
                    const code = /https?:\/\/\S+/.exec(text)?.[0] ?? /\b\d{4}-[A-Z]{2}\b/i.exec(text)?.[0] ?? '';
                    const ok = Boolean(code && this.onNewCode);
                    res.writeHead(ok ? 200 : 409, { 'content-type': 'application/json' });
                    res.end(JSON.stringify(ok ? { ok } : { ok, error: this.onNewCode ? 'I could not find a code in that. Paste the whole message from Bring my agent.' : 'Clarus is not waiting for a code.' }));
                    if (ok) this.onNewCode!(code);
                });
            } else if (url === '/shutdown' && req.method === 'POST') {
                // The kill switch. Answer first so the page hears the "ok"
                // before the process (and this server with it) goes away.
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                console.log('\nKILL >>> shutdown requested from the cockpit.');
                // ?restart=1: back in a moment with a new version - keep the meeting open.
                const restarting = /[?&]restart=1\b/.test(req.url ?? '');
                setTimeout(() => this.onShutdown(restarting), 300);
            } else {
                res.writeHead(404, { 'content-type': 'text/plain' });
                res.end('Not found');
            }
        });

        server.on('error', (error) => {
            // A cockpit problem must never take the bot down mid-meeting.
            this.logger.error({ message: `Cockpit server error (is port ${this.port} already in use?)`, data: error });
        });

        // Hosted, only the signed-in front door may reach this server.
        server.listen(this.port, process.env.COCKPIT_HOST || undefined, () => {
            console.log(`\n>>> COCKPIT: open http://localhost:${this.port} in your browser <<<\n`);
        });
    }

    /**
     * Receives the owner's brief from the briefing screen:
     * POST /setup with {"meetingName": "...", "conditions": ["...", ...], "context": "..."}
     * Accepts 1-3 free-text condition labels. Only the FIRST brief counts -
     * re-briefing mid-run is rejected so the board and feed never disagree.
     */
    private _handleSetup(req: http.IncomingMessage, res: http.ServerResponse) {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            const answer = (code: number, payload: object) => {
                res.writeHead(code, { 'content-type': 'application/json' });
                res.end(JSON.stringify(payload));
            };
            try {
                const result = this._acceptBrief(JSON.parse(body) as Record<string, unknown>);
                if (result.ok) {
                    answer(200, { ok: true });
                } else {
                    answer(result.status, { ok: false, error: result.error });
                }
            } catch {
                answer(400, { ok: false, error: 'body must be JSON' });
            }
        });
    }

    /**
     * ONE brief-acceptance path, shared by the classic form (/setup) and
     * the chat-mode briefing (/brief-chat): validates, records, fires onSetup.
     */
    private _acceptBrief(parsed: {
        meetingName?: unknown, conditions?: unknown, context?: unknown,
        lengthMinutes?: unknown, ownerName?: unknown, meetingUrl?: unknown,
        meetingStart?: unknown, calendarEventId?: unknown, attendees?: unknown, reasonsRequired?: unknown, project?: unknown,
    }): { ok: true } | { ok: false, status: number, error: string } {
        if (this.briefed) {
            return { ok: false, status: 409, error: 'Agent is already briefed - restart the bot to brief it again.' };
        }
        const labels = (Array.isArray(parsed.conditions) ? parsed.conditions : [])
            .filter((label): label is string => typeof label === 'string')
            .map((label) => label.trim())
            .filter(Boolean);
        if (labels.length < 1 || labels.length > MAX_CONDITIONS) {
            return { ok: false, status: 400, error: `Give the agent 1 to ${MAX_CONDITIONS} conditions.` };
        }
        const meetingName = (typeof parsed.meetingName === 'string' && parsed.meetingName.trim())
            ? parsed.meetingName.trim()
            : 'Untitled meeting';
        const context = typeof parsed.context === 'string' ? parsed.context.trim() : '';
        // Phase 4: scheduled length in minutes - default 30, clamped to something sane.
        const rawLength = Number(parsed.lengthMinutes);
        const lengthMinutes = Number.isFinite(rawLength) && rawLength > 0
            ? Math.min(480, Math.max(1, Math.round(rawLength)))
            : 30;

        // Phase 5: the owner's name - optional, '' when left blank.
        // Hosted, the person signed in is the owner unless they say otherwise.
        const ownerName = (typeof parsed.ownerName === 'string' ? parsed.ownerName.trim() : '') || (process.env.CLARUS_OWNER_NAME ?? '').trim();

        // Phase 10: the meeting link - a calendar pick or a pasted link
        // wins; otherwise fall back to the URL the bot was launched with.
        // Without any of the three there is nowhere to send the agent.
        const briefUrl = typeof parsed.meetingUrl === 'string' ? parsed.meetingUrl.trim() : '';
        if (briefUrl && (linkKindHere() === 'meet' ? linkKind(briefUrl) !== 'meet' : !briefUrl.includes('teams.'))) {
            return { ok: false, status: 400, error: `That does not look like a ${callName()} link.${linkKind(briefUrl) ? ' Switch "Next meeting on" at the top first.' : ''}` };
        }
        // Hosted, a browser inside our server opens this: only the meeting's own site will do.
        if (briefUrl && process.env.CLARUS_STRICT_LINKS) {
            const ok = linkKind(briefUrl) === linkKindHere();
            if (!ok) return { ok: false, status: 400, error: linkKindHere() === 'meet' ? 'Paste the Google Meet link. It looks like https://meet.google.com/abc-defg-hij.' : 'Paste the link from the Teams invite. It starts with https://teams.microsoft.com or https://teams.live.com.' };
        }
        const meetingUrl = briefUrl || this.meetingUrl;
        if (!meetingUrl) {
            return { ok: false, status: 400, error: 'Pick a meeting from your calendar or paste its link - the agent needs to know where to go.' };
        }
        this.meetingUrl = meetingUrl; // the Join call button uses this too

        // Phase 12: the picked meeting's start time - lets the bot wait for
        // a later meeting instead of sitting in an empty lobby.
        const meetingStart = (typeof parsed.meetingStart === 'string' && Number.isFinite(Date.parse(parsed.meetingStart)))
            ? parsed.meetingStart
            : null;
        this.meetingStart = meetingStart;
        const calendarEventId = typeof parsed.calendarEventId === 'string' && parsed.calendarEventId ? parsed.calendarEventId : null;

        // Phase 14: attendees ride along when the calendar pick supplied them.
        const attendees = (Array.isArray(parsed.attendees) ? parsed.attendees : [])
            .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === 'object')
            .map((a) => ({
                name: typeof a.name === 'string' ? a.name : '',
                email: typeof a.email === 'string' && a.email.includes('@') ? a.email : null,
            }))
            .filter((a) => a.name);

        this.briefed = true;
        this.briefedAt = new Date().toISOString();
        this.meetingName = meetingName;
        this.scheduledMinutes = lengthMinutes;
        this.ownerName = ownerName;
        this.onSetup({ meetingName, labels, context, lengthMinutes, ownerName, meetingUrl, meetingStart, calendarEventId, attendees, reasonsRequired: parsed.reasonsRequired === true, project: typeof parsed.project === 'string' ? parsed.project.trim().slice(0, 80) : '' }); // populates the shared conditions array
        return { ok: true };
    }

    /** Phase 12: a tracked calendar event moved - keep the page honest. */
    public updateMeetingStart(iso: string | null, durationMinutes?: number) {
        this.meetingStart = iso;
        if (durationMinutes && durationMinutes > 0) {
            this.scheduledMinutes = durationMinutes;
        }
    }

    /**
     * Phase 10 Milestone 3 - chat-mode briefing. Each owner message goes to
     * the model along with the upcoming calendar meetings (by index - join
     * links never leave the server); the model chats back, proposes a
     * matching meeting for one-tap confirmation, offers the tappable list
     * when unsure, and finally returns the assembled brief, which flows
     * through the same acceptance path as the form.
     */
    private _handleBriefChat(req: http.IncomingMessage, res: http.ServerResponse) {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            void (async () => {
                const answer = (code: number, payload: object) => {
                    res.writeHead(code, { 'content-type': 'application/json' });
                    res.end(JSON.stringify(payload));
                };
                if (this.briefed) {
                    answer(409, { ok: false, error: 'Agent is already briefed.' });
                    return;
                }
                if (!this.onBriefChat) {
                    answer(200, { reply: 'Chat briefing needs an ANTHROPIC_API_KEY in .env - use the form for now.', propose: null, showList: false, meetings: [], briefed: false });
                    return;
                }
                let text = '';
                try {
                    const parsed = JSON.parse(body) as { text?: unknown };
                    text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
                } catch { /* falls through to the empty-text check */ }
                if (!text) {
                    answer(400, { ok: false, error: 'text required' });
                    return;
                }
                this.chatHistory.push({ from: 'owner', text });

                // Refresh the calendar view each turn (it may have just been
                // connected in another tab). URLs stay in this.chatMeetings -
                // the model and the page only ever see index + metadata.
                let calendarConnected = false;
                if (this.calendar) {
                    try {
                        const status = await this.calendar.status();
                        calendarConnected = status.connected;
                        if (status.connected) {
                            this.chatMeetings = await this.calendar.upcomingMeetings();
                        }
                    } catch (error) {
                        // The convenience failing must not kill the chat - but
                        // say WHY in the terminal, or this is undebuggable.
                        console.error('BRIEF-CHAT >>> calendar fetch failed:', error instanceof Error ? error.message : error);
                    }
                }
                // In an Orvaly call Clarus joins with Orvaly's own code, so any
                // calendar meeting can be picked, Teams link or not.
                const anyMeeting = process.env.CLARUS_PLATFORM === 'orvaly';
                const meetingsMeta = this.chatMeetings.map((m, index) => ({
                    index, subject: m.subject, start: m.start, durationMinutes: m.durationMinutes, hasTeamsLink: anyMeeting || Boolean(m.joinUrl), account: m.account ?? null,
                }));
                const ids = this.chatMeetings.map((m) => ({ id: m.id }));
                // Only the model sees the descriptions, never the page.
                const forModel = meetingsMeta.map((m) => ({ ...m, description: this.chatMeetings[m.index].description ?? '' }));
                console.log(`BRIEF-CHAT >>> calendar ${calendarConnected ? 'connected' : 'not connected'}, ${meetingsMeta.length} meeting(s) in view (${meetingsMeta.filter((m) => m.hasTeamsLink).length} with a link)`);

                const result = await this.onBriefChat(this.chatHistory, forModel, calendarConnected, ids);
                if (!result) {
                    const reply = 'Sorry - I tripped over myself there. Say that again?';
                    this.chatHistory.push({ from: 'agent', text: reply });
                    answer(200, { reply, propose: null, showList: false, meetings: [], briefed: false });
                    return;
                }
                this.chatHistory.push({ from: 'agent', text: result.reply });

                // The model returned a finished brief: resolve the join link
                // server-side (calendar index > pasted link > launch arg) and
                // run it through the same validation as the form.
                let briefedNow = false;
                let briefError: string | null = null;
                if (result.brief) {
                    const picked = result.brief.meetingIndex !== null ? this.chatMeetings[result.brief.meetingIndex] : undefined;
                    const accepted = this._acceptBrief({
                        meetingName: result.brief.meetingName || picked?.subject,
                        conditions: result.brief.conditions,
                        context: result.brief.context,
                        lengthMinutes: picked?.durationMinutes ?? result.brief.lengthMinutes,
                        ownerName: result.brief.ownerName,
                        reasonsRequired: result.brief.reasonsRequired,
                        project: result.brief.project,
                        meetingUrl: picked?.joinUrl ?? result.brief.meetingUrl ?? '',
                        meetingStart: picked?.start,
                        calendarEventId: picked?.id,
                        attendees: picked?.attendees, // Phase 14: follow-up recipient suggestions
                    });
                    if (accepted.ok) {
                        briefedNow = true;
                    } else {
                        briefError = accepted.error;
                        this.chatHistory.push({ from: 'agent', text: `Hmm - ${accepted.error}` });
                    }
                }

                const proposed = (result.proposeMeeting !== null && meetingsMeta[result.proposeMeeting])
                    ? meetingsMeta[result.proposeMeeting]
                    : null;
                answer(200, {
                    reply: result.reply,
                    propose: proposed,
                    showList: result.showList,
                    // Phase 9: proposed conditions render as editable chips
                    proposeConditions: result.proposeConditions,
                    meetings: result.showList ? meetingsMeta : [],
                    briefed: briefedNow,
                    error: briefError,
                });
            })();
        });
    }

    /** Receives the owner's private steer: POST /command with {"instruction": "..."} */
    private _handleCommand(req: http.IncomingMessage, res: http.ServerResponse) {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            if (!this.briefed) {
                res.writeHead(409, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Brief the agent first - it is not in the meeting yet.' }));
                return;
            }
            try {
                const parsed = JSON.parse(body) as { instruction?: unknown };
                const instruction = typeof parsed.instruction === 'string' ? parsed.instruction.trim() : '';
                if (!instruction) {
                    res.writeHead(400, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'instruction required' }));
                    return;
                }
                console.log(`STEER >>> ${instruction}`);
                // Echo the owner's message into the feed immediately, chat-style.
                this.ownerMessages.push({ text: instruction, at: new Date().toISOString() });
                this.onCommand(instruction); // acted on immediately; the feed shows the result
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
            } catch {
                res.writeHead(400, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'body must be JSON' }));
            }
        });
    }

    /**
     * Live condition editing (POST /conditions):
     *   {op:'edit', id, label} - rewords a condition. Editing a CLOSED one
     *   reopens it for re-evaluation with a fresh slate (note/why/evidence
     *   cleared, nudge count reset so it doesn't instantly flag NEEDS YOU).
     *   {op:'add', label}      - adds a condition, up to MAX_CONDITIONS.
     * The onConditionsChanged callback lets the bot audit-log the change
     * and immediately re-judge the whole transcript.
     */
    /** One POST body as parsed JSON ({} on empty/broken input). */
    private _readJson(req: http.IncomingMessage): Promise<unknown> {
        return new Promise((resolve) => {
            let body = '';
            req.on('data', (chunk) => { body += chunk; });
            req.on('end', () => {
                try { resolve(JSON.parse(body)); } catch { resolve({}); }
            });
        });
    }

    private _handleConditions(req: http.IncomingMessage, res: http.ServerResponse) {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            const answer = (code: number, payload: object) => {
                res.writeHead(code, { 'content-type': 'application/json' });
                res.end(JSON.stringify(payload));
            };
            try {
                const parsed = JSON.parse(body) as { op?: unknown, id?: unknown, label?: unknown };
                const result = this.changeCondition({
                    op: parsed.op as ConditionOp['op'],
                    id: typeof parsed.id === 'string' ? parsed.id : undefined,
                    label: typeof parsed.label === 'string' ? parsed.label : undefined,
                });
                if (result.ok) answer(200, { ok: true });
                else answer(result.status, { ok: false, error: result.error });
            } catch {
                answer(400, { ok: false, error: 'body must be JSON' });
            }
        });
    }

    /**
     * Change the board mid-call - the ONE place it happens, whether the owner
     * used the cockpit (POST /conditions) or told Clarus in the call.
     *   edit:   rewords a condition. Editing a CLOSED or held one reopens it
     *           for re-evaluation with a fresh slate (note/why/evidence
     *           cleared, nudge count reset so it doesn't flag NEEDS YOU).
     *   add:    adds a condition, up to MAX_CONDITIONS.
     *   remove: takes a condition off the board. Spliced IN PLACE - the
     *           Nudger holds this same array. Its id is never reused.
     * onConditionsChanged lets the bot audit-log it and re-judge at once.
     */
    public changeCondition(change: ConditionOp): { ok: true } | { ok: false, status: number, error: string } {
        if (!this.briefed) return { ok: false, status: 409, error: 'Brief the agent first.' };
        const label = (change.label ?? '').trim();
        if (change.op === 'remove') {
            const index = this.conditions.findIndex((c) => c.id === change.id);
            if (index < 0) return { ok: false, status: 404, error: 'No such condition.' };
            const [removed] = this.conditions.splice(index, 1);
            console.log(`CONDITION REMOVED >>> ${removed.id}: "${removed.label}"`);
            this.onConditionsChanged({ kind: 'removed', id: removed.id, label: removed.label, status: removed.status });
            return { ok: true };
        }
        if (!label) return { ok: false, status: 400, error: 'The condition needs some words.' };
        if (change.op === 'edit') {
            const condition = this.conditions.find((c) => c.id === change.id);
            if (!condition) return { ok: false, status: 404, error: 'No such condition.' };
            const before = condition.label;
            if (before === label) return { ok: true }; // nothing changed - no event, no re-judge
            const reopened = condition.status !== 'open'; // closed OR held (Phase 18)
            condition.label = label;
            if (reopened) {
                condition.status = 'open';
                condition.nudges = 0;
                delete condition.heldOn; delete condition.rationale; delete condition.rationaleEvidence; delete condition.rationaleAsked;
                delete condition.note;
                delete condition.why;
                delete condition.evidence;
            }
            console.log(`CONDITION EDITED >>> ${condition.id}: "${before}" → "${label}"${reopened ? ' (reopened)' : ''}`);
            this.onConditionsChanged({ kind: 'edited', id: condition.id, before, after: label, reopened });
            return { ok: true };
        }
        if (change.op === 'add') {
            if (this.conditions.length >= MAX_CONDITIONS) {
                return { ok: false, status: 400, error: `The board is full - the agent tracks at most ${MAX_CONDITIONS} conditions.` };
            }
            // Next free cN id (ids are never reused within a meeting).
            const nextIndex = this.conditions.reduce((max, c) => {
                const n = /^c(\d+)$/.exec(c.id);
                return n ? Math.max(max, Number(n[1]) + 1) : max;
            }, this.conditions.length);
            const condition: Condition = { id: `c${nextIndex}`, label, status: 'open', nudges: 0 };
            this.conditions.push(condition);
            console.log(`CONDITION ADDED >>> ${condition.id}: "${label}"`);
            this.onConditionsChanged({ kind: 'added', id: condition.id, label });
            return { ok: true };
        }
        return { ok: false, status: 400, error: 'op must be "edit", "add" or "remove"' };
    }

    /** Reads the page from disk on every request, so page edits show up on refresh without restarting the bot */
    private _serveCockpitPage(res: http.ServerResponse) {
        // Like the rest of the project (output/logs, output/transcripts),
        // paths are relative to the repo root the bot is started from.
        // __dirname only exists when compiled the old (CommonJS) way; under
        // tsx the process cwd is the repo root, so fall back to that.
        const pagePath = typeof __dirname !== 'undefined'
            ? path.join(__dirname, '..', 'cockpit.html')
            : path.join(process.cwd(), 'apps', 'teams-bot', 'src', 'cockpit.html');
        fs.readFile(pagePath, (error, html) => {
            if (error) {
                this.logger.error({ message: 'Could not read cockpit.html', data: error });
                res.writeHead(500, { 'content-type': 'text/plain' });
                res.end('cockpit.html is missing');
                return;
            }
            // no-store: a phone must never show a cached page from before
            // an update - that reads as "the fix didn't work".
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(html);
        });
    }

    /** Work out each nudge's fate from current condition state:
     *    sent    - a pure owner directive, not tied to any condition
     *    landed  - the condition it pushed on is now closed
     *    ignored - still open AND the agent has since nudged it again
     *    waiting - still open, this is the latest nudge about it
     *  Chronological order (the feed reverses it; the record keeps it). */
    private _nudgesWithFates() {
        return this.nudges.map((nudge, index) => {
            const condition = nudge.conditionId === null
                ? undefined
                : this.conditions.find((c) => c.id === nudge.conditionId);
            let status: 'sent' | 'landed' | 'ignored' | 'waiting';
            if (nudge.conditionId === null) {
                status = 'sent';
            } else if (condition?.status === 'closed') {
                status = 'landed';
            } else if (this.nudges.some((other, otherIndex) => otherIndex > index && other.conditionId === nudge.conditionId)) {
                status = 'ignored';
            } else {
                status = 'waiting';
            }
            return {
                ...nudge,
                conditionLabel: condition?.label ?? 'your steer',
                status,
            };
        });
    }

    /** Everything the meeting's persisted record needs at end-of-meeting */
    public snapshotForRecord() {
        return {
            conditions: this.conditions.map((c) => ({ ...c })),
            nudges: this._nudgesWithFates(), // chronological, fates final
            mentions: [...this.mentions],
        };
    }

    /** Assembles the JSON snapshot the cockpit page polls */
    private _buildState() {
        // Agent nudges plus the owner's own sent messages, newest first —
        // a sent instruction is visible the moment it is sent, chat-style.
        const nudgesWithStatus: Array<Record<string, unknown>> = [
            ...this._nudgesWithFates(),
            ...this.ownerMessages.map((m) => ({
                text: m.text, at: m.at, owner: true,
                conditionId: null, conditionLabel: 'you', status: 'sent', steered: false,
            })),
        ].sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));

        return {
            startedAt: this.startedAt,
            meetingStatus: this.meetingStatus,
            codeProblem: this.codeProblem,
            platform: process.env.CLARUS_PLATFORM === 'orvaly' ? 'orvaly' : linkKindHere(),
            // Until briefed the agent has no conditions and won't join -
            // the page keeps showing the briefing screen while this is false.
            briefed: this.briefed,
            briefedAt: this.briefedAt,
            meetingName: this.meetingName,
            // Phase 4: drives the header countdown. meetingJoinedAt is null
            // until the bot is actually in the room.
            scheduledMinutes: this.scheduledMinutes,
            meetingJoinedAt: this.meetingJoinedAt,
            conditions: this.conditions,
            nudges: nudgesWithStatus,
            transcript: this.transcript,
            // Phase 5: owner identity + moments the room said it needs them (newest first).
            ownerName: this.ownerName,
            mentions: [...this.mentions].reverse(),
            // Phase 5: lets the owner join the meeting as themselves.
            meetingUrl: this.meetingUrl,
            // Phase 12: "starts …" on the cockpit until the bot heads in.
            meetingStart: this.meetingStart,
            // Phase 9: chat briefing is the front door when a brain exists.
            chatBriefing: Boolean(this.onBriefChat),
            // Local bot only: tells the page to show the Kill bot button.
            // The hosted cockpit server never sets this - the cloud bot has
            // its own automatic wrap-up and the Railway Stop button.
            canShutdown: true,
        };
    }
}
