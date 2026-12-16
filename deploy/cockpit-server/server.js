/**
 * Clarus hosted cockpit - the hub.
 *
 * A standalone, dependency-free Node server that puts the cockpit on a real
 * URL. It is ADDITIVE ONLY: the normal local run
 * (npx tsx apps/teams-bot/src/gate.ts <link> → localhost:4300) is untouched
 * and does not use this file.
 *
 * Phase 7c: state is PER MEETING. Every meeting lives in its own drawer in
 * the `meetings` map, keyed by a meeting ID, with its own conditions,
 * transcript, nudges, mentions, timer, and steer queue - nothing shared.
 * Endpoints carry the meeting ID (/state/<id>, /command/<id>, /bot/state/<id>);
 * the old ID-less forms keep working by routing to the newest meeting, so
 * the ordinary single-meeting flow is byte-for-byte unchanged.
 *
 * Run:  node deploy/cockpit-server/server.js   (from the repo root)
 * Env:  PORT (default 4400), ACCESS_CODE, DEMO_MODE (default 1), BOT_TOKEN,
 *       MAX_MEETINGS (default 1 - Milestone 2 raises the default ceiling)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// Phase 10 on the hub: the owner's Outlook calendar (read-only, single
// owner). Reports configured:false when MS_CLIENT_ID/SECRET are absent -
// then nothing changes anywhere.
const calendar = require('./calendar');
// Phase 18 M3: the company decision ledger - the SAME module the local bot uses.
const ledger = require('./ledger');
// Phase 18 M6: Slack - proof in, answers out, decisions posted (on approval only).
const slack = require('./slack');
const followups = require('./followups'); // 12 Dec: approved follow-ups sent from Outlook

const PORT = Number(process.env.PORT) || 4400;
const ACCESS_CODE = process.env.ACCESS_CODE || 'zeus-demo';
const DEMO_MODE = (process.env.DEMO_MODE ?? '1') !== '0';
const MAX_CONDITIONS = 5;
// Phase 7c Milestone 2: up to three meetings at once. Each is a full
// Chrome on the bot machine (~500MB+), so 3 is the deliberate ceiling -
// a 4th brief is politely refused.
const MAX_MEETINGS = Number(process.env.MAX_MEETINGS) || 3;
// The shared secret the cloud bot presents on /bot/* calls.
const BOT_TOKEN = process.env.BOT_TOKEN || '';
// Phase 9: the hub's own key for the chat-mode briefing (one call per
// owner message). Server-side only; without it the page shows the form.
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';

// The one cockpit page, shared with the local app.
const COCKPIT_PAGE = path.join(__dirname, '..', '..', 'apps', 'teams-bot', 'src', 'cockpit.html');

/**
 * ================================================
 * Persisted meeting records - one JSON file per completed meeting.
 * The cloud bot POSTs the finished record to /bot/record/<id>; the
 * cockpit reads it back via /history. Same file shape as the local
 * bot's records/ directory. NOTE: on Railway this directory is only
 * durable if a volume is mounted at RECORDS_DIR - documented in NOTES.md.
 * ================================================
 */
const RECORDS_DIR = process.env.RECORDS_DIR || path.join(process.cwd(), 'records');

const writeRecordFile = (record) => {
    try {
        fs.mkdirSync(RECORDS_DIR, { recursive: true });
        const file = path.join(RECORDS_DIR, `${String(record.endedAt).replace(/[:.]/g, '-')}-${record.id}.json`);
        fs.writeFileSync(file, JSON.stringify(record, null, 2));
        console.log(`RECORD SAVED >>> ${file}`);
        return file;
    } catch (error) {
        console.error('RECORD SAVE FAILED >>>', error);
        return null;
    }
};

/** All records, newest first - same shape as the local bot's /history */
const listRecords = () => {
    let files = [];
    try {
        files = fs.readdirSync(RECORDS_DIR).filter((f) => f.endsWith('.json'));
    } catch {
        return [];
    }
    const entries = [];
    for (const file of files) {
        try {
            const record = JSON.parse(fs.readFileSync(path.join(RECORDS_DIR, file), 'utf8'));
            entries.push({
                file,
                meetingName: record.meetingName || 'Untitled meeting',
                ownerName: record.ownerName || '',
                endedAt: record.endedAt || '',
                durationMinutes: record.durationMinutes ?? null,
                conditionsTotal: (record.conditions || []).length,
                conditionsClosed: (record.conditions || []).filter((c) => c.status === 'closed').length,
                editedMidCall: Boolean(record.editedMidCall),
                hasSummary: Boolean(record.summary),
            });
        } catch { /* a corrupt file must not break the whole history */ }
    }
    return entries.sort((a, b) => b.endedAt.localeCompare(a.endedAt));
};

const readRecord = (file) => {
    if (!/^[0-9A-Za-z\-]+\.json$/.test(file)) return null;
    try {
        return JSON.parse(fs.readFileSync(path.join(RECORDS_DIR, file), 'utf8'));
    } catch {
        return null;
    }
};

const computeMetrics = (entries) => {
    const total = entries.length;
    const allClosed = entries.filter((e) => e.conditionsTotal > 0 && e.conditionsClosed === e.conditionsTotal).length;
    return {
        totalMeetings: total,
        allConditionsClosed: allClosed,
        allConditionsClosedPct: total ? Math.round((allClosed / total) * 100) : 0,
        noDecisionMade: entries.filter((e) => e.conditionsClosed === 0).length,
        editedMidCall: entries.filter((e) => e.editedMidCall).length,
    };
};

/**
 * ================================================
 * Sessions - who has entered the access code
 * ================================================
 */
const sessions = new Set();

const parseCookies = (req) => {
    const header = req.headers.cookie || '';
    const cookies = {};
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq > 0) {
            cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
        }
    }
    return cookies;
};

const isAuthed = (req) => sessions.has(parseCookies(req).zeus_session || '');

/**
 * ================================================
 * Meetings - one drawer of state per meeting, keyed by ID
 * ================================================
 */
const startedAt = new Date().toISOString();
/** meetingId -> meeting state (see createMeeting for the shape) */
const meetings = new Map();

const createMeeting = ({ meetingName, labels, context, lengthMinutes, ownerName, meetingUrl, meetingStart, calendarEventId, attendees, parent, reasonsRequired, project }) => {
    const id = crypto.randomBytes(4).toString('hex');
    const meeting = {
        id,
        briefedAt: new Date().toISOString(),
        meetingName,
        // A calendar-picked meeting that starts later shows as scheduled
        // until the bot takes over the status on its check-ins.
        meetingStatus: (meetingStart && Date.parse(meetingStart) > Date.now()) ? 'scheduled' : 'connecting',
        scheduledMinutes: lengthMinutes,
        meetingJoinedAt: null,
        ownerName,
        reasonsRequired: reasonsRequired === true, // Phase 18 M2: ask why for EVERY decision
        project: typeof project === 'string' ? project.trim().slice(0, 80) : '', // Phase 18 M3: ledger grouping
        meetingUrl,
        meetingStart: meetingStart || null, // ISO start from the calendar pick, null when unknown
        calendarEventId: calendarEventId || null, // lets the hub follow the event if it moves
        attendees: Array.isArray(attendees) ? attendees : [], // Phase 14: follow-up recipient suggestions
        parent: parent || null, // Milestone 3: born from an approved follow-up action
        killReason: null, // set when the hub itself stands the agent down (e.g. event cancelled)
        context,
        conditions: labels.map((label, index) => ({ id: `c${index}`, label, status: 'open', nudges: 0 })),
        nudges: [],
        transcript: [],
        mentions: [],
        // Hub-side plumbing between the website and the cloud bot:
        briefClaimed: false, // the bot has collected this brief and owns the meeting
        steerQueue: [],      // owner instructions waiting for the bot's next check-in
        editQueue: [],       // live board edits waiting for the bot's next check-in
        killRequested: false, // the owner pressed Kill bot - the bot wraps up on its next check-in
        // The owner's sent instructions, echoed straight into the feed -
        // kept separate so the bot's state pushes can never overwrite them.
        ownerMessages: [],
    };
    meetings.set(id, meeting);
    return meeting;
};

/** Newest meeting first - the routing order for the ID-less legacy endpoints */
const meetingList = () => [...meetings.values()].sort((a, b) => b.briefedAt.localeCompare(a.briefedAt));

/** The meeting an ID-less request means: the newest one (there is at most one until Milestone 2). */
const defaultMeeting = () => meetingList()[0] ?? null;

const buildStateJson = (meeting) => {
    // Same nudge-fate derivation as the local CockpitServer.
    const nudgesWithStatus = meeting.nudges.map((nudge, index) => {
        const condition = nudge.conditionId === null
            ? undefined
            : meeting.conditions.find((c) => c.id === nudge.conditionId);
        let status;
        if (nudge.conditionId === null) {
            status = 'sent';
        } else if (condition && condition.status === 'closed') {
            status = 'landed';
        } else if (meeting.nudges.some((other, otherIndex) => otherIndex > index && other.conditionId === nudge.conditionId)) {
            status = 'ignored';
        } else {
            status = 'waiting';
        }
        return { ...nudge, conditionLabel: condition ? condition.label : 'your steer', status };
    });

    // The owner's own messages ride in the same feed, newest first overall -
    // a sent instruction is visible the moment it is sent, chat-style.
    const feed = [
        ...nudgesWithStatus,
        ...meeting.ownerMessages.map((m) => ({
            text: m.text, at: m.at, owner: true,
            conditionId: null, conditionLabel: 'you', status: 'sent', steered: false,
        })),
    ].sort((a, b) => (b.at || '').localeCompare(a.at || ''));

    return {
        startedAt,
        meetingId: meeting.id,
        briefed: true,
        briefedAt: meeting.briefedAt,
        meetingName: meeting.meetingName,
        meetingStatus: meeting.meetingStatus,
        scheduledMinutes: meeting.scheduledMinutes,
        meetingJoinedAt: meeting.meetingJoinedAt,
        conditions: meeting.conditions,
        nudges: feed,
        transcript: meeting.transcript,
        ownerName: meeting.ownerName,
        mentions: [...meeting.mentions].reverse(),
        meetingUrl: meeting.meetingUrl,
        meetingStart: meeting.meetingStart,
        chatBriefing: Boolean(ANTHROPIC_API_KEY),
        // The hosted kill switch: POST /kill/<id> queues a shutdown the
        // cloud bot honours on its next 2s check-in.
        canShutdown: true,
    };
};

/** What /state answers when no meeting exists - the page shows the briefing screen. */
const emptyStateJson = () => ({
    startedAt,
    meetingId: null,
    briefed: false,
    briefedAt: null,
    meetingName: null,
    meetingStatus: 'connecting',
    scheduledMinutes: 30,
    meetingJoinedAt: null,
    conditions: [],
    nudges: [],
    transcript: [],
    ownerName: '',
    mentions: [],
    meetingUrl: '',
    chatBriefing: Boolean(ANTHROPIC_API_KEY),
});

/** The overseer rollup - one row per running meeting (used by the summary view). */
const buildSummaryJson = () => ({
    maxMeetings: MAX_MEETINGS,
    meetings: meetingList().map((meeting) => ({
        id: meeting.id,
        meetingName: meeting.meetingName,
        briefedAt: meeting.briefedAt,
        meetingStatus: meeting.meetingStatus,
        scheduledMinutes: meeting.scheduledMinutes,
        meetingJoinedAt: meeting.meetingJoinedAt,
        meetingStart: meeting.meetingStart,
        ownerName: meeting.ownerName,
        conditionsTotal: meeting.conditions.length,
        conditionsClosed: meeting.conditions.filter((c) => c.status === 'closed').length,
        // One dot per condition on the phone dashboard: jade closed, red
        // needs-you (2+ nudges while open), amber still open.
        // Phase 18: 'held' = the room said yes with a condition attached - held open, not closed.
        conditionStates: meeting.conditions.map((c) => c.status === 'closed' ? 'closed' : (c.nudges >= 2 ? 'exception' : (c.status === 'held' ? 'held' : 'open'))),
        needsYou: meeting.conditions.some((c) => c.status !== 'closed' && c.nudges >= 2),
        mentioned: meeting.mentions.length > 0,
    })),
});

/**
 * ================================================
 * Calendar tracking - a meeting the agent has NOT yet joined follows its
 * calendar event: moved later → the agent waits longer; moved earlier
 * (even to right now) → it joins sooner; cancelled → it stands down.
 * Runs only for briefs that came from a calendar pick (calendarEventId).
 * ================================================
 */
const CAL_REFRESH_MS = Number(process.env.CAL_REFRESH_MS) || 60000;

const refreshCalendarMeetings = async () => {
    // Milestone 3: scheduled follow-ups born from an approved action start
    // WITHOUT a Teams link (Clarus is read-only and cannot book meetings).
    // Once the owner's booked invite lands on their calendar, match it by
    // title or by start time and attach it - from then on the meeting is a
    // normal tracked calendar meeting and the bot can collect it.
    const pending = [...meetings.values()].filter((m) => !m.meetingUrl && !m.calendarEventId && m.meetingStart && !m.killRequested);
    if (pending.length) {
        try {
            const upcoming = await calendar.upcomingMeetings();
            const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
            for (const meeting of pending) {
                const match = upcoming.find((e) => e.joinUrl && (
                    norm(e.subject) === norm(meeting.meetingName)
                    || Math.abs(Date.parse(e.start) - Date.parse(meeting.meetingStart)) <= 45 * 60000
                ));
                if (match) {
                    meeting.meetingUrl = match.joinUrl;
                    meeting.calendarEventId = match.id;
                    meeting.meetingStart = match.start;
                    meeting.scheduledMinutes = match.durationMinutes || meeting.scheduledMinutes;
                    console.log(`FOLLOW-UP LINKED >>> (${meeting.id}) "${meeting.meetingName}" matched calendar event "${match.subject}" - the agent can now collect it.`);
                }
            }
        } catch { /* calendar not connected or blipped - next round */ }
    }
    for (const meeting of meetings.values()) {
        if (!meeting.calendarEventId || meeting.meetingJoinedAt || meeting.killRequested) continue;
        let event;
        try {
            event = await calendar.getEvent(meeting.calendarEventId);
        } catch (error) {
            // Token hiccup / Graph blip - try again next round, say why once here.
            console.error(`CALENDAR TRACK >>> (${meeting.id}) could not re-read the event:`, error instanceof Error ? error.message : error);
            continue;
        }
        if (!event) {
            // Cancelled or deleted. A claimed meeting is stood down via the
            // bot (proper record + reset); an unclaimed one is just dropped.
            console.log(`CALENDAR TRACK >>> (${meeting.id}) "${meeting.meetingName}" was cancelled - standing the agent down.`);
            if (meeting.briefClaimed) {
                meeting.killRequested = true;
                meeting.killReason = 'the calendar meeting was cancelled or deleted';
            } else {
                meetings.delete(meeting.id);
            }
            continue;
        }
        if (event.start && event.start !== meeting.meetingStart) {
            console.log(`CALENDAR TRACK >>> (${meeting.id}) "${meeting.meetingName}" moved: ${meeting.meetingStart} → ${event.start}`);
            meeting.meetingStart = event.start;
            meeting.scheduledMinutes = event.durationMinutes || meeting.scheduledMinutes;
            // Unclaimed (demo) meetings keep their own status honest; a
            // claimed one gets its status from the bot's check-ins.
            if (!meeting.briefClaimed) {
                meeting.meetingStatus = Date.parse(event.start) > Date.now() + 120000 ? 'scheduled' : 'connecting';
            }
        }
        if (event.joinUrl && event.joinUrl !== meeting.meetingUrl) {
            meeting.meetingUrl = event.joinUrl; // rare, but keep the Join button honest
        }
    }
};
setInterval(() => { void refreshCalendarMeetings().catch(() => { /* next round */ }); }, CAL_REFRESH_MS);

/**
 * ================================================
 * Demo meeting - plays out against whatever conditions were typed
 * (only when DEMO_MODE=1; the production hub runs with the real bot)
 * ================================================
 */
const runDemoMeeting = (meeting) => {
    const [c0, c1, c2] = meeting.conditions;
    const owner = meeting.ownerName;
    const after = (seconds, fn) => setTimeout(() => { if (meetings.has(meeting.id)) fn(); }, seconds * 1000);
    const say = (speaker, text, hit = false) => {
        meeting.transcript.push({ speaker, text, ts: new Date().toISOString(), hit });
    };

    after(3, () => {
        meeting.meetingStatus = 'in-meeting';
        meeting.meetingJoinedAt = new Date().toISOString();
    });
    after(6, () => say('Maya', "Right, let's get going - where did we land after last week?"));
    after(11, () => say('Jordan', 'Good progress on our side, two options ready to show.'));
    after(16, () => say('Sam', 'Before that - did everyone see the summary I sent round?'));

    if (c0) {
        after(21, () => {
            meeting.nudges.push({
                text: `[CLARUS] Before we drift - can we get "${c0.label}" settled? What's the decision?`,
                conditionId: c0.id, steered: false, at: new Date().toISOString(),
            });
            c0.nudges++;
            c0.note = 'Agent has raised it - waiting on the room.';
        });
        // Phase 18: the demo shows the decision standard. A conditional yes
        // is HELD OPEN, the agent asks about the condition, and only an
        // unconditional confirmation closes it.
        after(29, () => say('Maya', 'Fair point. Approved, subject to legal checking the wording.'));
        after(31, () => {
            c0.status = 'held';
            c0.heldOn = 'legal checking the wording';
            c0.nudges = 0;
            c0.note = 'Maya approved it, subject to legal.';
            c0.why = 'Maya said yes but attached a condition, so this is not decided yet. It is held open until legal accepts the wording.';
            c0.evidence = [{ speaker: 'Maya', quote: 'Approved, subject to legal checking the wording.' }];
        });
        after(39, () => {
            meeting.nudges.push({
                text: `[CLARUS] Quick check on "${c0.label}": is the wording accepted by legal, or is it still a blocker?`,
                conditionId: c0.id, steered: false, at: new Date().toISOString(),
            });
            c0.nudges++;
        });
        after(46, () => say('Priya', "Legal here. The wording's accepted, no conditions.", true));
        after(48, () => {
            c0.status = 'closed';
            delete c0.heldOn;
            c0.note = 'Approved by Maya; legal confirmed with no conditions.';
            c0.why = 'Maya approved subject to legal, and Priya then confirmed the wording is accepted with nothing attached, so the decision now stands.';
            c0.evidence = [{ speaker: 'Priya', quote: "Legal here. The wording's accepted, no conditions." }];
        });
        // Phase 18 M2: the decision closed with no reason said out loud, so
        // the agent asks once, and the spoken answer becomes the "Why".
        after(51, () => {
            meeting.nudges.push({
                text: `[CLARUS] For the log, what's the reason for approving "${c0.label}" now?`,
                conditionId: c0.id, steered: false, at: new Date().toISOString(),
            });
            c0.rationaleAsked = true;
        });
        after(56, () => say('Maya', 'Their quote expires on Friday, and they were the only bidder who met the security bar.', true));
        after(58, () => {
            c0.rationale = 'The quote expires on Friday and they were the only bidder who met the security bar.';
            c0.rationaleEvidence = { speaker: 'Maya', quote: 'Their quote expires on Friday, and they were the only bidder who met the security bar.' };
        });
    }
    after(37, () => say('Jordan', "Great. I'll circulate the follow-ups after this."));
    if (owner) {
        after(64, () => {
            say('Sam', `Hold on - we can't finalise the rest until ${owner} takes a look.`);
            meeting.mentions.push({ speaker: 'Sam', quote: `Hold on - we can't finalise the rest until ${owner} takes a look.`, at: new Date().toISOString() });
        });
    }
    if (c1) {
        after(70, () => {
            meeting.nudges.push({
                text: `[CLARUS] One thing still open - "${c1.label}". Can we pin it down before we lose the room?`,
                conditionId: c1.id, steered: false, at: new Date().toISOString(),
            });
            c1.nudges++;
            c1.note = 'Agent has raised it - waiting on the room.';
            c1.why = 'It has been raised once but the discussion moved on without an answer.';
        });
        after(78, () => say('Maya', "Let's take that offline - next item."));
        after(86, () => {
            meeting.nudges.push({
                text: `[CLARUS] Flagging again before we wrap - "${c1.label}" is still open. Can someone own it now?`,
                conditionId: c1.id, steered: false, at: new Date().toISOString(),
            });
            c1.nudges++; // second nudge while open → the cockpit turns this card red: NEEDS YOU
            c1.why = 'Nudged twice and the room keeps deferring it - this is the one that needs the owner.';
        });
    }
    if (c2) {
        after(92, () => say('Jordan', `On ${c2.label.toLowerCase()} - we're close, just waiting on one confirmation.`));
        after(94, () => {
            c2.note = 'Close - waiting on one confirmation.';
            c2.why = 'Jordan says it is nearly there; one confirmation outstanding before it can close.';
        });
    }
    // Phase 13: closed conditions stay alive - the room revises its first
    // decision and the jade card updates in place.
    if (c0) {
        after(104, () => say('Jordan', `One thing on ${c0.label.toLowerCase()} - I think we were too hasty earlier.`));
        after(108, () => say('Maya', "Fair - let's revise it: keep it agreed, but at the higher figure we discussed.", true));
        after(110, () => {
            c0.note = 'Revised by Maya - still agreed, now at the higher figure.';
            c0.why = 'The room revisited the earlier decision and agreed a revised figure; the condition stays settled with the new facts.';
            c0.evidence = [{ speaker: 'Maya', quote: "Fair - let's revise it: keep it agreed, but at the higher figure we discussed." }];
        });
    }
};

/**
 * ================================================
 * Phase 9: the chat-mode briefing brain (hub edition).
 * Same conversation design as the local Nudger.briefChat, in plain JS -
 * and, now the hub has the calendar too, the SAME calendar-aware prompt:
 * the model matches what the owner says against their upcoming meetings
 * (by index - join links never leave the server) and only falls back to
 * a pasted link when there is no calendar to read.
 * One in-memory conversation per signed-in browser session.
 * ================================================
 */
const chatSessions = new Map(); // session token -> { history: [{from, text}], meetings: [UpcomingMeeting] }

const briefChatCall = async (history, meetingsMeta, calendarConnected) => {
    const inProgress = (m) => {
        const startMs = Date.parse(m.start);
        return startMs <= Date.now() && Date.now() < startMs + m.durationMinutes * 60000;
    };
    // Several Outlook accounts can be connected - say whose calendar each
    // meeting is from, so "my brother's standup" resolves correctly.
    const manyAccounts = new Set(meetingsMeta.map((m) => m.account).filter(Boolean)).size > 1;
    const calendarLines = meetingsMeta.length
        ? [
            `Upcoming meetings (${manyAccounts ? 'across every connected calendar' : 'the connected calendar'}):`,
            ...meetingsMeta.map((m) => `  ${m.index}: "${m.subject}" - ${m.start} (${m.durationMinutes} min)${manyAccounts && m.account ? ` [calendar: ${m.account}]` : ''}${inProgress(m) ? ' [IN PROGRESS right now - the agent joins immediately]' : ''}${m.hasTeamsLink ? '' : ' [NO Teams link - cannot be chosen]'}`),
        ]
        : calendarConnected
            ? ["The owner's calendar IS connected but shows NOTHING in the next two weeks. Say so plainly if they describe a meeting (\"your calendar shows nothing in the next two weeks - is it on a different account? Paste the Teams link instead\") and take a pasted link."]
            : ["The owner's calendar is NOT connected - they must paste a Teams meeting link in the chat."];

    const system = [
        'Punctuation rule: NEVER use an em dash ("\u2014") anywhere you write. Use a comma, full stop, or hyphen instead.',
        "You are Clarus bot's briefing assistant. Your owner - a busy person, often on their phone - is",
        'briefing you, by chat, for a meeting you will attend and drive for them. Keep every message',
        'short and direct: 1-2 sentences, one question at a time. Do NOT over-interview.',
        '',
        'The flow, in order:',
        '1. UNDERSTAND THE SITUATION. Ask AT MOST 1-2 follow-up questions across the WHOLE conversation,',
        '   and only if the answer would materially change the conditions (e.g. "Who holds the budget',
        '   decision?" or "Is there a figure already in play?"). If their first message is enough, skip',
        '   questions entirely.',
        '2. PROPOSE CONDITIONS. Set proposeConditions to 2-3 specific, concrete conditions - things that',
        '   must be TRUE by the end of the meeting, framed as outcomes.',
        '   Good: "Event budget confirmed with a number" / "Launch date agreed" / "Owner assigned for follow-ups".',
        '   Bad: "Discuss the budget" / "Talk about the timeline".',
        "   The owner sees them as editable cards with a confirm button - your reply should invite",
        '   tweaks ("Here\'s what I\'ll drive the room to close - edit anything"). When their next',
        '   message starts "Confirmed conditions:", those exact conditions are final - do not re-propose.',
        '3. WHICH MEETING. If their words clearly match exactly ONE meeting in the calendar list below,',
        '   set proposeMeeting to its index and ask for confirmation, naming it with its day and time',
        '   ("I\'ll assume you mean \'Marketing Launch Sync\', Thu 15:00 - right?"). NEVER guess between',
        '   several plausible matches and never invent meetings - if nothing matches confidently, set',
        '   showList true and ask them to tap one. A pasted Teams link also works; without a calendar,',
        '   ask them to paste the link ("Last thing - paste the meeting link and I\'ll send the agent',
        '   in."). Meetings marked [NO Teams link] cannot be chosen. When the owner confirms your',
        '   proposal (yes / that one / correct), the meeting is resolved.',
        '   You may resolve the meeting before or after the conditions - take whichever the owner gives',
        '   first, but never skip the condition-confirm step.',
        '4. Their name and extra context are optional - fold at most ONE ask for them into another',
        '   question; never spend a whole turn on them. Scheduled length comes from the calendar; for a',
        '   pasted link default to 30 unless they say otherwise.',
        '',
        '5. REASONS REQUIRED. Set brief.reasonsRequired to true ONLY if the owner asked for it (a',
        '   "Confirmed conditions" message ending "Reasons required: yes", or words like "I need a',
        '   reason for every decision"). It makes the agent ask the room why for every decision that',
        '   closes without a stated reason. Otherwise false. Never spend a turn asking about it.',
        '',
        '6. PROJECT. Decisions are filed in a company ledger by project. Set brief.project from the',
        '   meeting title when it names one ("Atlas steering committee" -> "Project Atlas"), or from',
        '   what the owner says. Mention it once in your send-off so they can correct it ("Filing this',
        '   under Project Atlas."). If the owner corrects it, use their wording. "" when there is no',
        '   obvious project - do not invent one and never spend a turn asking.',
        '',
        ...calendarLines,
        '',
        `Today is ${new Date().toISOString().slice(0, 10)} (times are UTC).`,
        '',
        'Reply with ONLY strict JSON on one line, exactly this shape:',
        '{"reply": "...", "proposeMeeting": <calendar index>|null, "showList": true|false,',
        ' "proposeConditions": ["..."]|null,',
        ' "brief": null | {"meetingIndex": <index>|null, "meetingUrl": "<pasted link>"|null,',
        '   "meetingName": "...", "lengthMinutes": <n>, "ownerName": "...", "conditions": ["..."],',
        '   "context": "...", "reasonsRequired": true|false, "project": "..."}}',
        'Set "brief" ONLY once the meeting is resolved (confirmed index, or pasted link) AND the owner',
        'has confirmed the conditions. Its reply is still shown - make it the send-off ("Sending the',
        "agent in now. You'll see it on your board.\").",
    ].join('\n');
    const conversation = history.map((m) => `${m.from === 'owner' ? 'Owner' : 'You'}: ${m.text}`).join('\n');
    const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
            'x-api-key': ANTHROPIC_API_KEY,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            model: 'claude-opus-4-8',
            max_tokens: 600,
            system,
            messages: [{ role: 'user', content: `Conversation so far:\n${conversation}` }],
        }),
    });
    if (!response.ok) {
        console.error(`brief-chat: Anthropic answered ${response.status}`);
        return null;
    }
    const data = await response.json();
    // The model must never put an em dash in front of the owner.
    const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('').trim().replace(/\u2014/g, '-');
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        if (typeof parsed.reply !== 'string' || !parsed.reply.trim()) return null;
        return parsed;
    } catch {
        return null;
    }
};

/**
 * ================================================
 * The access-code screen (served until the code is entered)
 * ================================================
 */
const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#faf8f3">
<title>Clarus - Command Centre</title>
<link href="https://fonts.googleapis.com/css2?family=Newsreader:ital,opsz,wght@0,6..72,400..700;1,6..72,400..600&family=Instrument+Sans:wght@400..700&family=IBM+Plex+Mono:wght@400&display=swap" rel="stylesheet" media="print" onload="this.media='all'">
<style>
/* Clarus design system - tokens mirror apps/teams-bot/src/cockpit.html */
*{box-sizing:border-box;margin:0;padding:0;}
html,body{height:100%;background:#faf8f3;color:#1c1a16;font-family:'Instrument Sans',sans-serif;font-size:14px;}
body{display:flex;align-items:center;justify-content:center;}
.card{width:min(400px,90vw);padding:28px;background:#fff;border:1px solid #e3ded2;border-radius:18px;box-shadow:0 30px 70px rgba(60,50,30,.09);}
.mark{font-family:'Newsreader',serif;font-style:italic;font-weight:600;font-size:23px;letter-spacing:-.02em;margin-bottom:22px;}
.mark em{color:#2b3fc4;}
h1{font-family:'Newsreader',serif;font-weight:500;font-size:26px;letter-spacing:-.02em;margin-bottom:6px;}
p{font-size:13px;color:#5d5849;line-height:1.5;margin-bottom:22px;}
input{width:100%;background:#fcfbf7;border:1px solid #e3ded2;border-radius:10px;padding:12px 13px;color:#1c1a16;font-size:16px;outline:none;font-family:'IBM Plex Mono',monospace;letter-spacing:2px;}
input:focus{border-color:#2b3fc4;}
input::placeholder{color:#a39d8f;}
button{margin-top:12px;width:100%;background:#2b3fc4;border:none;border-radius:999px;padding:13px;font-weight:600;font-size:15px;color:#fff;cursor:pointer;font-family:'Instrument Sans',sans-serif;}
button:hover{filter:brightness(1.07);}
.err{margin-top:12px;font-size:12px;color:#a8503a;text-align:center;min-height:16px;}
</style>
</head>
<body>
<div class="card">
  <div class="mark">Clarus<em>.</em></div>
  <h1>Private cockpit</h1>
  <p>Enter the access code to open the command centre.</p>
  <input id="code" type="password" placeholder="access code" autocomplete="off" autofocus>
  <button onclick="go()">Enter →</button>
  <div class="err" id="err"></div>
</div>
<script>
async function go(){
  const code = document.getElementById('code').value.trim();
  if(!code) return;
  const r = await fetch('/login', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({code})});
  if(r.ok){ location.reload(); }
  else{ document.getElementById('err').textContent = 'Wrong code - try again.'; }
}
document.getElementById('code').addEventListener('keydown', (e) => { if(e.key==='Enter') go(); });
</script>
</body>
</html>`;

/**
 * ================================================
 * The web server
 * ================================================
 */
const readBody = (req) => new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => resolve(body));
});

const answer = (res, code, payload) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
};

/** Pulls the trailing /<meetingId> off a path like /state/ab12cd34; null if absent */
const idFrom = (url, prefix) => {
    if (!url.startsWith(prefix + '/')) return null;
    const id = url.slice(prefix.length + 1);
    return /^[0-9a-f]{8}$/.test(id) ? id : null;
};

const server = http.createServer(async (req, res) => {
    const url = (req.url || '/').split('?')[0];

    // The front door: access code first, cockpit after.
    if (url === '/' || url === '/index.html') {
        // no-store: phones must always fetch the CURRENT page - a cached
        // copy from before a redeploy looks exactly like "the fix didn't
        // work" (no chat, old layout) with nothing wrong server-side.
        if (!isAuthed(req)) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(LOGIN_PAGE);
            return;
        }
        fs.readFile(COCKPIT_PAGE, (error, html) => {
            if (error) {
                res.writeHead(500, { 'content-type': 'text/plain' });
                res.end('cockpit.html is missing');
                return;
            }
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(html);
        });
        return;
    }

    if (url === '/login' && req.method === 'POST') {
        const body = await readBody(req);
        let code = '';
        try { code = String(JSON.parse(body).code || ''); } catch { /* fall through */ }
        if (code !== ACCESS_CODE) {
            answer(res, 403, { ok: false });
            return;
        }
        const token = crypto.randomBytes(24).toString('hex');
        sessions.add(token);
        const secure = (req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : '';
        res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': `zeus_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200${secure}`,
        });
        res.end(JSON.stringify({ ok: true }));
        return;
    }

    // ── The cloud bot's endpoints - shared-secret auth, not cookies ──
    if (url.startsWith('/bot/')) {
        if (!BOT_TOKEN || req.headers['x-bot-token'] !== BOT_TOKEN) {
            answer(res, 403, { ok: false, error: 'bad bot token' });
            return;
        }
        // Phase 18 M4: the cloud bot's live clash check reads the project's
        // current decisions from here (the ledger lives on the hub).
        if (url === '/bot/ledger' && req.method === 'GET') {
            const project = new URL(req.url || '/', 'http://localhost').searchParams.get('project') || '';
            answer(res, 200, { entries: project ? ledger.list({ project }).entries : [] });
            return;
        }
        // 12 Dec: follow-ups offered IN the call. The Outlook sign-in lives
        // here on the hub, so the bot asks who can send, and hands over the
        // owner-confirmed actions to send (the bot already held them 30 s).
        if (url === '/bot/sender' && req.method === 'GET') {
            const calStatus = await calendar.status().catch(() => ({ connected: false }));
            answer(res, 200, { sender: calStatus.connected ? await calendar.sender().catch(() => null) : null });
            return;
        }
        if (url === '/bot/followups' && req.method === 'POST') {
            try {
                const body = JSON.parse(await readBody(req));
                const meta = { meetingName: String(body.meetingName || 'the meeting'), ownerName: String(body.ownerName || '') };
                const actions = Array.isArray(body.actions) ? body.actions.slice(0, 5) : [];
                const events = [];
                for (const action of actions) {
                    if (!action || action.status !== 'sending') continue;
                    events.push(...await followups.deliverAction(action, meta, calendar));
                }
                answer(res, 200, { ok: true, actions, events });
            } catch {
                answer(res, 400, { ok: false, error: 'body must be JSON' });
            }
            return;
        }
        if (url === '/bot/brief' && req.method === 'GET') {
            // Hand each brief over exactly once; the bot then owns that meeting.
            // Milestone 3: a scheduled follow-up may still be waiting for its
            // Teams link (the calendar watcher attaches it) - never hand the
            // bot a brief with nowhere to go.
            const unclaimed = meetingList().reverse().find((m) => !m.briefClaimed && m.meetingUrl); // oldest first
            if (unclaimed) {
                unclaimed.briefClaimed = true;
                console.log(`BOT >>> collected brief ${unclaimed.id} ("${unclaimed.meetingName}")`);
                answer(res, 200, {
                    brief: {
                        meetingId: unclaimed.id,
                        meetingName: unclaimed.meetingName,
                        labels: unclaimed.conditions.map((c) => c.label),
                        context: unclaimed.context,
                        lengthMinutes: unclaimed.scheduledMinutes,
                        ownerName: unclaimed.ownerName,
                        reasonsRequired: unclaimed.reasonsRequired === true,
                        project: unclaimed.project || '',
                        meetingUrl: unclaimed.meetingUrl,
                        meetingStart: unclaimed.meetingStart, // the bot holds off joining until near this
                        attendees: unclaimed.attendees, // Phase 14: follow-up recipient suggestions
                        parent: unclaimed.parent, // Milestone 3: decision-graph edge for the child record
                    },
                });
            } else {
                answer(res, 200, { brief: null });
            }
            return;
        }
        const stateId = idFrom(url, '/bot/state');
        if ((stateId || url === '/bot/state') && req.method === 'POST') {
            // The bot's snapshot replaces that meeting's hub copy; steers ride back.
            const meeting = stateId ? meetings.get(stateId) : defaultMeeting();
            if (!meeting) {
                answer(res, 404, { ok: false, error: 'meeting not found (ended?)' });
                return;
            }
            try {
                const snap = JSON.parse(await readBody(req));
                if (typeof snap.meetingStatus === 'string') meeting.meetingStatus = snap.meetingStatus;
                if (snap.meetingJoinedAt !== undefined) meeting.meetingJoinedAt = snap.meetingJoinedAt;
                if (Array.isArray(snap.conditions)) meeting.conditions = snap.conditions;
                if (Array.isArray(snap.nudges)) meeting.nudges = snap.nudges;
                if (Array.isArray(snap.transcript)) meeting.transcript = snap.transcript;
                if (Array.isArray(snap.mentions)) meeting.mentions = snap.mentions;
                const steers = meeting.steerQueue;
                meeting.steerQueue = [];
                const edits = meeting.editQueue;
                meeting.editQueue = [];
                // kill rides back on the check-in; the bot wraps the meeting
                // up (record + reset) exactly as if the call had ended.
                // meetingStart is the CURRENT calendar truth - a waiting bot
                // follows it when the event gets moved.
                answer(res, 200, {
                    ok: true, steers, edits,
                    kill: Boolean(meeting.killRequested),
                    killReason: meeting.killReason,
                    meetingStart: meeting.meetingStart,
                });
            } catch {
                answer(res, 400, { ok: false, error: 'body must be JSON' });
            }
            return;
        }
        const recordId = idFrom(url, '/bot/record');
        if (recordId && req.method === 'POST') {
            // The finished meeting's audit record - persist it to disk.
            try {
                const record = JSON.parse(await readBody(req));
                if (!record || typeof record !== 'object' || !record.endedAt || !record.id) {
                    answer(res, 400, { ok: false, error: 'not a meeting record' });
                    return;
                }
                const savedPath = writeRecordFile(record);
                answer(res, savedPath ? 200 : 500, { ok: Boolean(savedPath) });
                // Phase 18 M3: file the meeting's decisions in the company
                // ledger - one API call for crisp wording (plain wording
                // without a key). After the answer: the bot is not kept waiting.
                if (savedPath) {
                    ledger.writeFromRecord(record, path.basename(savedPath), { apiKey: ANTHROPIC_API_KEY })
                        .then((result) => {
                            if (!result.entries.length) return;
                            ledger.noteOnRecord(savedPath, result);
                            // Phase 18 M6: draft a Slack post of what was decided.
                            // A PROPOSED action only - nothing is posted unapproved.
                            const draft = slack.draftPost(record, result.entries);
                            if (!draft) return;
                            const onDisk = JSON.parse(fs.readFileSync(savedPath, 'utf8'));
                            onDisk.actions = Array.isArray(onDisk.actions) ? onDisk.actions : [];
                            const drafted = { id: `a${onDisk.actions.length + 1}`, ...draft };
                            onDisk.actions.push(drafted);
                            onDisk.events.push({ at: new Date().toISOString(), type: 'action-drafted', detail: `Drafted a Slack post of ${result.entries.filter((e) => e.status === 'decided').length} decision(s) (waiting for your approval)`, data: { actionId: drafted.id } });
                            fs.writeFileSync(savedPath, JSON.stringify(onDisk, null, 2));
                        })
                        .catch((error) => console.error('Could not write the decision ledger:', error));
                }
            } catch {
                answer(res, 400, { ok: false, error: 'body must be JSON' });
            }
            return;
        }
        const resetId = idFrom(url, '/bot/reset');
        if ((resetId || url === '/bot/reset') && req.method === 'POST') {
            // Meeting over - drop its drawer entirely; its memory goes with it.
            const meeting = resetId ? meetings.get(resetId) : defaultMeeting();
            if (meeting) {
                meetings.delete(meeting.id);
                console.log(`BOT >>> meeting ${meeting.id} ended and removed (${meetings.size} still running)`);
            }
            answer(res, 200, { ok: true });
            return;
        }
        answer(res, 404, { ok: false, error: 'unknown bot endpoint' });
        return;
    }

    // Everything below is the cockpit API - access code required.
    // Phase 18 M6: Slack calls in here. Its gate is Slack's own signature
    // on every request (not the access-code session), so these sit before
    // the session check. Slack wants an answer within 3 seconds: each is
    // acknowledged at once and the real work happens after.
    if ((url === '/slack/events' || url === '/slack/commands') && req.method === 'POST') {
        const raw = await readBody(req);
        if (!slack.verify(req, raw)) {
            answer(res, 401, { ok: false, error: 'bad Slack signature' });
            return;
        }
        const deps = {
            ledger,
            apiKey: ANTHROPIC_API_KEY,
            // The audit trail: outside proof is noted on the decision's meeting record.
            onProof: (outcome) => {
                if (!outcome.entry.sourceRecord) return;
                ledger.appendRecordEvent(path.join(RECORDS_DIR, outcome.entry.sourceRecord), {
                    type: 'proof-attached',
                    detail: outcome.attached
                        ? `Slack proof attached to "${outcome.entry.statement}": ${outcome.proof.who} confirmed${outcome.proof.channel ? ` in #${outcome.proof.channel}` : ''} - now decided`
                        : `Possible Slack confirmation for "${outcome.entry.statement}" from ${outcome.proof.who} - waiting for the owner`,
                    data: { entryId: outcome.entry.id, source: 'slack', link: outcome.proof.link, attached: outcome.attached === true },
                });
            },
        };
        if (url === '/slack/events') {
            let payload = null;
            try { payload = JSON.parse(raw); } catch { /* answered below */ }
            if (payload && payload.type === 'url_verification') {
                res.writeHead(200, { 'content-type': 'text/plain' });
                res.end(String(payload.challenge || '')); // Slack's one-time handshake
                return;
            }
            answer(res, 200, { ok: true });
            if (payload) slack.handleEvent(payload, deps).catch((error) => console.error('SLACK >>> event failed:', error instanceof Error ? error.message : error));
        } else {
            const form = new URLSearchParams(raw);
            const { question, reply } = slack.commandAck(form.get('text'));
            answer(res, 200, reply);
            if (question && form.get('response_url')) {
                slack.answerCommand(question, form.get('response_url'), deps).catch((error) => console.error('SLACK >>> command failed:', error instanceof Error ? error.message : error));
            }
        }
        return;
    }

    // Phase 18 M5: the read-only ledger API for other tools (and the MCP
    // server). It has its OWN gate - the API token, not the access-code
    // session - so it sits before the session check. GET only.
    if (url === '/api/ledger' || url.startsWith('/api/ledger/')) {
        if (req.method !== 'GET') {
            answer(res, 405, { ok: false, error: 'The ledger API is read-only.' });
        } else if (!ledger.checkToken(ledger.bearer(req.headers.authorization))) {
            answer(res, 401, { ok: false, error: 'A valid ledger API token is required (Authorization: Bearer <token>).' });
        } else if (url === '/api/ledger') {
            const params = new URL(req.url || '/', 'http://localhost').searchParams;
            const listed = ledger.list({ project: params.get('project') || '', status: params.get('status') || '', q: params.get('q') || '' });
            answer(res, 200, { entries: listed.entries, projects: listed.projects, counts: listed.counts });
        } else {
            const entry = ledger.get(decodeURIComponent(url.slice('/api/ledger/'.length)));
            answer(res, entry ? 200 : 404, entry || { ok: false, error: 'ledger entry not found' });
        }
        return;
    }

    if (!isAuthed(req)) {
        answer(res, 401, { ok: false, error: 'access code required' });
        return;
    }

    // Per-meeting state, and the ID-less legacy form (newest meeting).
    const stateId = idFrom(url, '/state');
    if (url === '/state' || stateId) {
        if (stateId) {
            const meeting = meetings.get(stateId);
            if (!meeting) {
                answer(res, 404, { ok: false, error: 'meeting not found - it may have ended' });
                return;
            }
            answer(res, 200, buildStateJson(meeting));
            return;
        }
        const meeting = defaultMeeting();
        answer(res, 200, meeting ? buildStateJson(meeting) : emptyStateJson());
        return;
    }

    // The overseer rollup (one row per running meeting).
    if (url === '/summary') {
        answer(res, 200, buildSummaryJson());
        return;
    }

    if (url === '/setup' && req.method === 'POST') {
        try {
            const parsed = JSON.parse(await readBody(req));
            // The ceiling - checked AFTER the body arrives so two
            // near-simultaneous submits can't both slip through.
            if (meetings.size >= MAX_MEETINGS) {
                answer(res, 409, { ok: false, error: MAX_MEETINGS === 1 ? 'The agent is already handling a meeting - try again once it finishes.' : `${MAX_MEETINGS} meetings are already running - try again when one finishes.` });
                return;
            }
            const meetingUrl = typeof parsed.meetingUrl === 'string' ? parsed.meetingUrl.trim() : '';
            if (!DEMO_MODE && (!meetingUrl || !meetingUrl.includes('teams.'))) {
                answer(res, 400, { ok: false, error: 'A Teams meeting link is required so the agent knows where to go.' });
                return;
            }
            const labels = (Array.isArray(parsed.conditions) ? parsed.conditions : [])
                .filter((label) => typeof label === 'string')
                .map((label) => label.trim())
                .filter(Boolean);
            if (labels.length < 1 || labels.length > MAX_CONDITIONS) {
                answer(res, 400, { ok: false, error: `Give the agent 1 to ${MAX_CONDITIONS} conditions.` });
                return;
            }
            const rawLength = Number(parsed.lengthMinutes);
            const meeting = createMeeting({
                meetingName: (typeof parsed.meetingName === 'string' && parsed.meetingName.trim()) ? parsed.meetingName.trim() : 'Untitled meeting',
                labels,
                context: typeof parsed.context === 'string' ? parsed.context.trim() : '',
                lengthMinutes: Number.isFinite(rawLength) && rawLength > 0 ? Math.min(480, Math.max(1, Math.round(rawLength))) : 30,
                ownerName: typeof parsed.ownerName === 'string' ? parsed.ownerName.trim() : '',
                reasonsRequired: parsed.reasonsRequired === true,
                project: parsed.project,
                meetingUrl,
                meetingStart: (typeof parsed.meetingStart === 'string' && Number.isFinite(Date.parse(parsed.meetingStart))) ? parsed.meetingStart : null,
                calendarEventId: typeof parsed.calendarEventId === 'string' ? parsed.calendarEventId : null,
            });
            // Phase 14: the form pick doesn't carry attendees - fetch them by
            // event id in the background for follow-up recipient suggestions.
            if (meeting.calendarEventId && !meeting.attendees.length) {
                calendar.getEvent(meeting.calendarEventId)
                    .then((event) => { if (event && Array.isArray(event.attendees) && event.attendees.length) meeting.attendees = event.attendees; })
                    .catch(() => { /* attendees are a nice-to-have, never a blocker */ });
            }
            console.log(`BRIEFED >>> ${meeting.id} "${meeting.meetingName}" - ${labels.join(' | ')}${DEMO_MODE ? ' (demo meeting starting)' : ''} (${meetings.size}/${MAX_MEETINGS} running)`);
            // A future-start brief stays "scheduled" - the demo playback
            // would contradict the card, so it only runs for now-meetings.
            if (DEMO_MODE && meeting.meetingStatus !== 'scheduled') {
                runDemoMeeting(meeting);
            }
            answer(res, 200, { ok: true, meetingId: meeting.id });
        } catch {
            answer(res, 400, { ok: false, error: 'body must be JSON' });
        }
        return;
    }

    // Phase 9: the chat-mode briefing (hub edition - no calendar, so the
    // conversation always ends with a pasted link). A finished brief goes
    // through the same rules as /setup: max meetings, link required.
    if (url === '/brief-chat/reset' && req.method === 'POST') {
        // A freshly-loaded page starts a fresh conversation.
        chatSessions.delete(parseCookies(req).zeus_session || '');
        answer(res, 200, { ok: true });
        return;
    }
    if (url === '/brief-chat' && req.method === 'POST') {
        const token = parseCookies(req).zeus_session || '';
        if (!ANTHROPIC_API_KEY) {
            answer(res, 200, { reply: 'Chat briefing is not set up on this server - use the form.', propose: null, showList: false, meetings: [], briefed: false });
            return;
        }
        let text = '';
        try { text = String(JSON.parse(await readBody(req)).text || '').trim(); } catch { /* empty check below */ }
        if (!text) {
            answer(res, 400, { ok: false, error: 'text required' });
            return;
        }
        const session = chatSessions.get(token) || { history: [], meetings: [] };
        session.history.push({ from: 'owner', text });
        chatSessions.set(token, session);

        // Refresh the calendar view each turn (it may have just been
        // connected in another tab). Join URLs stay in session.meetings -
        // the model and the page only ever see index + metadata.
        let calendarConnected = false;
        try {
            const calStatus = await calendar.status();
            calendarConnected = calStatus.connected;
            if (calStatus.connected) {
                session.meetings = await calendar.upcomingMeetings();
            }
        } catch (error) {
            // The convenience failing must not kill the chat - but say WHY
            // in the log, or this is undebuggable.
            console.error('BRIEF-CHAT >>> calendar fetch failed:', error instanceof Error ? error.message : error);
        }
        const meetingsMeta = session.meetings.map((m, index) => ({
            index, subject: m.subject, start: m.start, durationMinutes: m.durationMinutes, hasTeamsLink: Boolean(m.joinUrl), account: m.account ?? null,
        }));
        console.log(`BRIEF-CHAT >>> calendar ${calendarConnected ? 'connected' : 'not connected'}, ${meetingsMeta.length} meeting(s) in view (${meetingsMeta.filter((m) => m.hasTeamsLink).length} with a Teams link)`);

        let result = null;
        try { result = await briefChatCall(session.history, meetingsMeta, calendarConnected); } catch (error) { console.error('brief-chat failed:', error); }
        if (!result) {
            const reply = 'Sorry - I tripped over myself there. Say that again?';
            session.history.push({ from: 'agent', text: reply });
            answer(res, 200, { reply, propose: null, showList: false, meetings: [], briefed: false });
            return;
        }
        session.history.push({ from: 'agent', text: result.reply });

        let briefedNow = false;
        let briefError = null;
        let meetingId = null;
        if (result.brief && typeof result.brief === 'object') {
            const b = result.brief;
            // Resolve the join link server-side: a confirmed calendar index
            // wins (its URL never left this process), then a pasted link.
            const picked = (typeof b.meetingIndex === 'number' && session.meetings[b.meetingIndex])
                ? session.meetings[b.meetingIndex]
                : undefined;
            const meetingUrl = (picked && picked.joinUrl)
                ? picked.joinUrl
                : (typeof b.meetingUrl === 'string' ? b.meetingUrl.trim() : '');
            const labels = (Array.isArray(b.conditions) ? b.conditions : [])
                .filter((l) => typeof l === 'string').map((l) => l.trim()).filter(Boolean);
            if (meetings.size >= MAX_MEETINGS) {
                briefError = `${MAX_MEETINGS} meetings are already running - try again when one finishes.`;
            } else if (!DEMO_MODE && (!meetingUrl || !meetingUrl.includes('teams.'))) {
                briefError = 'That link does not look like a Teams meeting link - paste it again?';
            } else if (labels.length < 1 || labels.length > MAX_CONDITIONS) {
                briefError = `I need 1 to ${MAX_CONDITIONS} conditions before I go in.`;
            } else {
                const rawLength = Number(picked ? picked.durationMinutes : b.lengthMinutes);
                const meeting = createMeeting({
                    meetingName: (typeof b.meetingName === 'string' && b.meetingName.trim()) ? b.meetingName.trim() : (picked ? picked.subject : 'Untitled meeting'),
                    labels,
                    context: typeof b.context === 'string' ? b.context.trim() : '',
                    lengthMinutes: Number.isFinite(rawLength) && rawLength > 0 ? Math.min(480, Math.max(1, Math.round(rawLength))) : 30,
                    ownerName: typeof b.ownerName === 'string' ? b.ownerName.trim() : '',
                    reasonsRequired: b.reasonsRequired === true,
                    project: b.project,
                    meetingUrl,
                    meetingStart: (picked && picked.start) || null,
                    calendarEventId: (picked && picked.id) || null,
                    attendees: (picked && picked.attendees) || [], // Phase 14
                });
                console.log(`BRIEFED (chat) >>> ${meeting.id} "${meeting.meetingName}" - ${labels.join(' | ')} (${meetings.size}/${MAX_MEETINGS} running)`);
                if (DEMO_MODE && meeting.meetingStatus !== 'scheduled') runDemoMeeting(meeting);
                briefedNow = true;
                meetingId = meeting.id;
                chatSessions.delete(token); // fresh conversation for the next brief
            }
            if (briefError) session.history.push({ from: 'agent', text: `Hmm - ${briefError}` });
        }
        // A clear single match → the one-tap confirm; unsure → the tappable list.
        const proposed = (typeof result.proposeMeeting === 'number' && meetingsMeta[result.proposeMeeting])
            ? meetingsMeta[result.proposeMeeting]
            : null;
        answer(res, 200, {
            reply: result.reply,
            propose: proposed,
            showList: Boolean(result.showList) && meetingsMeta.length > 0,
            proposeConditions: Array.isArray(result.proposeConditions) && result.proposeConditions.length
                ? result.proposeConditions.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim())
                : null,
            meetings: result.showList ? meetingsMeta : [],
            briefed: briefedNow,
            meetingId,
            error: briefError,
        });
        return;
    }

    // ── Phase 10 on the hub: the owner's Outlook calendar (read-only) ──
    // Same endpoints and shapes as the local cockpit, so the shared page
    // lights up the calendar UI on the hosted URL too. All behind the
    // access code (the OAuth callback is a top-level redirect, so the
    // SameSite=Lax session cookie rides along).
    if (url === '/calendar/status') {
        const calStatus = await calendar.status().catch(() => ({ configured: true, connected: false, account: null, accounts: [], selected: 'all' }));
        // 12 Dec: canSend = this cockpit can send approved follow-ups; sender = from whom (null = not allowed yet).
        const sender = calStatus.connected ? await calendar.sender().catch(() => null) : null;
        answer(res, 200, { ...calStatus, canSend: Boolean(calStatus.configured), sender });
        return;
    }
    // Which calendar feeds the pick-list: 'all' or one signed-in account.
    if (url === '/calendar/select' && req.method === 'POST') {
        try {
            const choice = String(JSON.parse(await readBody(req)).account || 'all');
            answer(res, 200, { ok: true, selected: await calendar.setSelected(choice) });
        } catch (error) {
            console.error('Calendar select failed:', error);
            answer(res, 400, { ok: false, error: error instanceof Error ? error.message : 'select failed' });
        }
        return;
    }
    // Sign one account out; its meetings drop from the pick-list.
    if (url === '/calendar/disconnect' && req.method === 'POST') {
        try {
            const username = String(JSON.parse(await readBody(req)).account || '');
            await calendar.removeAccount(username);
            answer(res, 200, { ok: true });
        } catch (error) {
            console.error('Calendar disconnect failed:', error);
            answer(res, 400, { ok: false, error: error instanceof Error ? error.message : 'disconnect failed' });
        }
        return;
    }
    if (url === '/calendar/auth') {
        try {
            res.writeHead(302, { location: await calendar.authUrl(req) });
            res.end();
        } catch (error) {
            console.error('Calendar auth URL failed:', error);
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end('Calendar is not configured - set MS_CLIENT_ID and MS_CLIENT_SECRET on the cockpit service');
        }
        return;
    }
    if (url === '/calendar/send-auth') {
        // "Allow Clarus to send from Outlook" - the opt-in wider sign-in.
        try {
            res.writeHead(302, { location: await calendar.sendAuthUrl(req) });
            res.end();
        } catch (error) {
            console.error('Send sign-in URL failed:', error);
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end('Calendar is not configured - set MS_CLIENT_ID and MS_CLIENT_SECRET on the cockpit service');
        }
        return;
    }
    if (url === '/auth/callback') {
        const params = new URL(req.url || '/', 'http://localhost').searchParams;
        const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        // The owner is on a phone - the deploy log is the WRONG place for
        // the reason. Put Microsoft's own words on the page.
        const failPage = (why) => {
            res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(`<body style="background:#faf8f3;color:#1c1a16;font-family:'Instrument Sans',sans-serif;padding:24px;line-height:1.6">
              <h2 style="color:#a8503a">Calendar sign-in failed</h2>
              <p style="font-family:monospace;font-size:13px;color:#a07826;word-break:break-word">${escapeHtml(why).slice(0, 600)}</p>
              <p style="color:#5d5849;font-size:14px">The usual suspects: (1) MS_CLIENT_SECRET on this service is the secret's <b>ID</b>, not its <b>Value</b> - Entra shows both columns; (2) the redirect URI is registered under the <b>SPA</b> platform instead of <b>Web</b> in the Entra app; (3) the registered URI doesn't exactly match this site's /auth/callback.</p>
              <p><a href="/" style="color:#2b3fc4">← Back to the cockpit</a></p>
            </body>`);
        };
        // Microsoft can come back with an error instead of a code (consent
        // declined, bad redirect URI...) - show its words, don't throw.
        if (params.get('error')) {
            console.error(`Calendar sign-in failed: ${params.get('error')} - ${params.get('error_description') || ''}`);
            failPage(`${params.get('error')}: ${params.get('error_description') || '(no description from Microsoft)'}`);
            return;
        }
        try {
            const state = params.get('state');
            const account = await calendar.handleCallback(req, params.get('code') || '', state);
            const what = state === 'send' ? 'Clarus may now send approved follow-ups from' : 'Calendar connected as';
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(`<meta http-equiv="refresh" content="2;url=/"><body style="background:#faf8f3;color:#1c1a16;font-family:'Instrument Sans',sans-serif;display:flex;align-items:center;justify-content:center;height:100vh"><p>${what} <b>${escapeHtml(account)}</b> - taking you back…</p></body>`);
        } catch (error) {
            console.error('Calendar sign-in failed:', error);
            failPage((error && (error.errorCode ? `${error.errorCode}: ${error.errorMessage || error.message}` : error.message)) || 'unknown error');
        }
        return;
    }
    if (url === '/calendar/meetings') {
        try {
            answer(res, 200, { meetings: await calendar.upcomingMeetings() });
        } catch (error) {
            console.error('Calendar fetch failed:', error);
            answer(res, 409, { ok: false, error: 'Calendar not connected - click Connect calendar on the briefing screen.' });
        }
        return;
    }

    // Past-meeting history + the metrics strip (read from the records dir).
    // Phase 18 M3: the company decision ledger. Same shapes as the local
    // cockpit. The backfill fills it from the records already on disk.
    // Phase 18 M6: is Slack connected? (drives the Ledger view's status line)
    if (url === '/slack/status') {
        answer(res, 200, slack.status());
        return;
    }
    // Phase 18 M6: the owner accepts or dismisses a "possible confirmation".
    if (url === '/ledger/proof' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse(await readBody(req)); } catch { /* validated below */ }
        const by = (typeof body.by === 'string' && body.by.trim()) ? body.by.trim().slice(0, 60) : 'the owner';
        const result = ledger.resolvePossibleProof(String(body.entryId || ''), String(body.proofId || ''), body.op === 'accept' ? 'accept' : 'dismiss', by);
        if (result.ok && result.accepted && result.entry.sourceRecord) {
            ledger.appendRecordEvent(path.join(RECORDS_DIR, result.entry.sourceRecord), {
                type: 'proof-attached',
                detail: `${by} accepted ${result.proof.who}'s ${result.proof.source} message as proof for "${result.entry.statement}"`,
                data: { entryId: result.entry.id, source: result.proof.source, link: result.proof.link, acceptedBy: by },
            });
        }
        answer(res, result.ok ? 200 : result.status, result.ok ? { ok: true } : result);
        return;
    }
    // Phase 18 M5: ask the ledger - ONE API call, answered only from entries.
    if (url === '/ledger/ask' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse(await readBody(req)); } catch { /* validated in ask() */ }
        const result = await ledger.ask(typeof body.question === 'string' ? body.question : '', {
            project: typeof body.project === 'string' ? body.project : '',
            apiKey: ANTHROPIC_API_KEY,
        });
        answer(res, result.ok ? 200 : result.status, result);
        return;
    }
    // The API token: status (GET), create (POST), revoke (DELETE). The
    // token itself is returned ONCE, by POST, and never again.
    if (url === '/ledger/token') {
        answer(res, 200, req.method === 'POST' ? { ok: true, ...ledger.createToken() }
            : req.method === 'DELETE' ? ledger.revokeToken()
            : ledger.tokenStatus());
        return;
    }
    if (url === '/ledger') {
        const params = new URL(req.url || '/', 'http://localhost').searchParams;
        answer(res, 200, ledger.list({ project: params.get('project') || '', status: params.get('status') || '', q: params.get('q') || '' }));
        return;
    }
    if (url === '/ledger/backfill' && req.method === 'POST') {
        try {
            // { polish: true } spends one API call per record on crisper wording; default is free.
            let polish = false;
            try { polish = JSON.parse(await readBody(req)).polish === true; } catch { /* no body = plain wording */ }
            const totals = await ledger.backfill(RECORDS_DIR, { apiKey: polish ? ANTHROPIC_API_KEY : '' });
            answer(res, 200, { ok: true, ...totals });
        } catch (error) {
            console.error('Ledger backfill failed:', error);
            answer(res, 500, { ok: false, error: 'backfill failed' });
        }
        return;
    }
    // Phase 18 M4: a PERSON settles a clash - confirm which decision
    // stands, say it is not a clash, or draft a message to the decider
    // (filed as a proposed Phase 14 action: nothing goes out unapproved).
    if ((url === '/ledger/resolve' || url === '/ledger/dismiss-clash' || url === '/ledger/ask-decider') && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse(await readBody(req)); } catch { /* validated below */ }
        const clashId = typeof body.clashId === 'string' ? body.clashId : '';
        const by = (typeof body.by === 'string' && body.by.trim()) ? body.by.trim().slice(0, 60) : 'the owner';
        if (url === '/ledger/ask-decider') {
            const drafted = ledger.draftAskDecider(clashId, RECORDS_DIR);
            answer(res, drafted.ok ? 200 : drafted.status, drafted);
        } else if (url === '/ledger/dismiss-clash') {
            const dismissed = ledger.dismissClash(clashId, by);
            answer(res, dismissed.ok ? 200 : dismissed.status, dismissed);
        } else {
            const result = ledger.resolveClash(clashId, typeof body.standsId === 'string' ? body.standsId : '', by);
            if (!result.ok) { answer(res, result.status, result); return; }
            for (const entry of [result.stands, result.replaced]) {
                if (entry.sourceRecord) {
                    ledger.appendRecordEvent(path.join(RECORDS_DIR, entry.sourceRecord), {
                        type: 'decision-superseded',
                        detail: `${result.confirmedBy} confirmed "${result.stands.statement}" stands; "${result.replaced.statement}" is superseded`,
                        data: { standsId: result.stands.id, supersededId: result.replaced.id, confirmedBy: result.confirmedBy },
                    });
                }
            }
            answer(res, 200, { ok: true });
        }
        return;
    }
    if (url.startsWith('/ledger/')) {
        const entry = ledger.get(decodeURIComponent(url.slice('/ledger/'.length)));
        answer(res, entry ? 200 : 404, entry || { ok: false, error: 'ledger entry not found' });
        return;
    }
    if (url === '/history') {
        const entries = listRecords();
        // durable: false = no volume behind RECORDS_DIR, so Railway wipes
        // history on every redeploy. The page shows a warning saying so.
        answer(res, 200, { entries, metrics: computeMetrics(entries), durable: Boolean(process.env.RECORDS_DIR) });
        return;
    }
    if (url.startsWith('/history/') && url.endsWith('/action') && req.method === 'POST') {
        // Phase 14 M2: the owner's verdict on one drafted action - approve /
        // dismiss / edit / Add-Clarus toggle, audit-logged into the record.
        // Plain-JS mirror of applyActionUpdate in MeetingRecord.ts - change BOTH.
        const file = url.slice('/history/'.length, -'/action'.length);
        try {
            const parsed = JSON.parse(await readBody(req));
            const record = readRecord(file);
            if (!record) { answer(res, 404, { ok: false, error: 'record not found' }); return; }
            const action = (record.actions || []).find((a) => a.id === parsed.actionId);
            if (!action) { answer(res, 404, { ok: false, error: 'action not found' }); return; }
            // 12 Dec: Send (held 30 s on the server) and Cancel - mirror of the local cockpit.
            if (parsed.op === 'send' || parsed.op === 'cancel') {
                const result = parsed.op === 'send'
                    ? followups.startSend(record, { actionId: action.id, recipients: parsed.recipients, when: parsed.when })
                    : followups.cancelSend(record, action.id);
                if (!result.ok) { answer(res, result.status, { ok: false, error: result.error }); return; }
                try { fs.writeFileSync(path.join(RECORDS_DIR, file), JSON.stringify(record, null, 2)); } catch { answer(res, 500, { ok: false, error: 'could not write the record' }); return; }
                if (parsed.op === 'send') {
                    followups.schedule(file, action.id, {
                        load: readRecord,
                        save: (f, r) => fs.writeFileSync(path.join(RECORDS_DIR, f), JSON.stringify(r, null, 2)),
                        calendar,
                    });
                } else {
                    followups.clear(file, action.id);
                }
                answer(res, 200, { ok: true, record, holdMs: followups.SEND_HOLD_MS });
                return;
            }
            const stamp = (type, detail, data) => {
                record.events.push({ at: new Date().toISOString(), type, detail, ...(data ? { data } : {}) });
            };
            if (parsed.op === 'edit') {
                if (action.status !== 'proposed') { answer(res, 409, { ok: false, error: 'only a proposed action can be edited' }); return; }
                const body = typeof parsed.body === 'string' ? parsed.body.trim() : '';
                if (!body) { answer(res, 400, { ok: false, error: 'the edited draft cannot be empty' }); return; }
                stamp('action-edited', `Action draft edited: [${action.type}] ${action.title}`, { actionId: action.id, before: action.body, after: body });
                action.body = body;
            } else if (parsed.op === 'approve') {
                if (action.status === 'dismissed') { answer(res, 409, { ok: false, error: 'this action was dismissed' }); return; }
                if (action.status === 'proposed') { // approved / sending / sent: nothing to do (never re-sent)
                    // Phase 18 M6: approving a Slack post SENDS it - the one
                    // action that leaves Clarus, and only on this tap. If
                    // Slack refuses, the action stays proposed and says why.
                    if (action.type === 'slack-post') {
                        try {
                            const channel = (typeof parsed.channel === 'string' && parsed.channel.trim()) ? parsed.channel : action.channel;
                            action.slack = await slack.post(channel, action.body);
                            action.channel = action.slack.channel;
                            stamp('slack-posted', `Posted to Slack #${action.slack.channel} after approval`, { actionId: action.id, channel: action.slack.channel, permalink: action.slack.permalink });
                        } catch (error) {
                            answer(res, 502, { ok: false, error: error instanceof Error ? error.message : 'Slack refused the post' });
                            return;
                        }
                    }
                    action.status = 'approved';
                    // Milestone 3: an approved booking with Add Clarus ON schedules
                    // the follow-up agent NOW - a new drawer in 'scheduled' state,
                    // pre-loaded with the unresolved condition. It waits for its
                    // Teams link: the calendar watcher attaches the real event
                    // once the owner's booked invite lands on their calendar.
                    let scheduledChild = null;
                    let scheduleNote = null;
                    if (action.type === 'calendar' && action.addClarus !== false) {
                        const when = (typeof parsed.when === 'string' && Number.isFinite(Date.parse(parsed.when)))
                            ? new Date(parsed.when).toISOString()
                            : null;
                        if (meetings.size >= MAX_MEETINGS) {
                            scheduleNote = `no agent slot free (${MAX_MEETINGS} in use) - booked without an agent`;
                        } else if (!when) {
                            scheduleNote = 'no time given - booked without an agent';
                        } else {
                            const condition = (action.preloadCondition || String(action.source || '').replace(/^Open condition:\s*/i, '')).trim();
                            scheduledChild = createMeeting({
                                meetingName: action.title,
                                labels: [condition || 'Follow-up outcome agreed'],
                                context: `Follow-up booked from "${record.meetingName}". It exists to settle what stayed open there.`,
                                lengthMinutes: action.suggestedDurationMinutes || 15,
                                ownerName: record.ownerName || '',
                                meetingUrl: '', // pending - the calendar watcher fills it in
                                meetingStart: when,
                                calendarEventId: null,
                                attendees: action.recipients || [],
                                parent: { meetingId: record.id, recordFile: file, actionId: action.id, meetingName: record.meetingName },
                            });
                            scheduledChild.meetingStatus = 'scheduled';
                            action.childMeetingId = scheduledChild.id;
                            console.log(`FOLLOW-UP SCHEDULED >>> ${scheduledChild.id} "${action.title}" at ${when} - pre-loaded: "${condition}" (parent record ${record.id})`);
                        }
                    }
                    stamp('action-approved', `Action approved: [${action.type}] ${action.title}`, {
                        actionId: action.id, type: action.type,
                        ...(action.type === 'calendar' ? {
                            addClarus: action.addClarus !== false,
                            ...(scheduledChild ? { childMeetingId: scheduledChild.id } : {}),
                            ...(scheduleNote ? { scheduleNote } : {}),
                        } : {}),
                    });
                }
            } else if (parsed.op === 'dismiss') {
                if (action.status !== 'proposed' && action.status !== 'dismissed') { answer(res, 409, { ok: false, error: 'this action was already approved' }); return; }
                if (action.status !== 'dismissed') {
                    action.status = 'dismissed';
                    stamp('action-dismissed', `Action dismissed: [${action.type}] ${action.title}`, { actionId: action.id });
                }
            } else if (parsed.op === 'toggle-clarus') {
                if (action.type !== 'calendar') { answer(res, 400, { ok: false, error: 'only calendar actions carry the Add Clarus toggle' }); return; }
                const on = Boolean(parsed.addClarus);
                action.addClarus = on;
                stamp('action-toggled', `Add Clarus turned ${on ? 'ON' : 'OFF'} for: ${action.title}`, { actionId: action.id, addClarus: on });
            } else {
                answer(res, 400, { ok: false, error: 'unknown op' });
                return;
            }
            try {
                fs.writeFileSync(path.join(RECORDS_DIR, file), JSON.stringify(record, null, 2));
            } catch {
                answer(res, 500, { ok: false, error: 'could not write the record' });
                return;
            }
            answer(res, 200, { ok: true, record });
        } catch {
            answer(res, 400, { ok: false, error: 'body must be JSON' });
        }
        return;
    }
    if (url.startsWith('/history/')) {
        const recordFile = url.slice('/history/'.length);
        const record = readRecord(recordFile);
        // A send left 'sending' by a redeploy is marked failed, never left hanging.
        if (record && followups.recover(recordFile, record)) {
            try { fs.writeFileSync(path.join(RECORDS_DIR, recordFile), JSON.stringify(record, null, 2)); } catch { /* next read tries again */ }
        }
        answer(res, record ? 200 : 404, record ?? { ok: false, error: 'record not found' });
        return;
    }

    // Live board edits - per meeting, with the ID-less legacy form.
    const conditionsId = idFrom(url, '/conditions');
    if ((url === '/conditions' || conditionsId) && req.method === 'POST') {
        const meeting = conditionsId ? meetings.get(conditionsId) : defaultMeeting();
        if (!meeting) {
            answer(res, 409, { ok: false, error: 'Brief the agent first.' });
            return;
        }
        try {
            const parsed = JSON.parse(await readBody(req));
            const label = typeof parsed.label === 'string' ? parsed.label.trim() : '';
            if (!label) {
                answer(res, 400, { ok: false, error: 'The condition needs some words.' });
                return;
            }
            if (parsed.op === 'add' && meeting.conditions.length + meeting.editQueue.filter((e) => e.op === 'add').length >= MAX_CONDITIONS) {
                answer(res, 400, { ok: false, error: `The board is full - the agent tracks at most ${MAX_CONDITIONS} conditions.` });
                return;
            }
            if (parsed.op === 'edit' && !meeting.conditions.some((c) => c.id === parsed.id)) {
                answer(res, 404, { ok: false, error: 'No such condition.' });
                return;
            }
            if (parsed.op !== 'edit' && parsed.op !== 'add') {
                answer(res, 400, { ok: false, error: 'op must be "edit" or "add"' });
                return;
            }
            if (meeting.briefClaimed) {
                // The bot owns this meeting's state - queue the edit; it is
                // applied (and audit-logged) on the bot's next 2s check-in.
                meeting.editQueue.push(parsed.op === 'edit' ? { op: 'edit', id: parsed.id, label } : { op: 'add', label });
                console.log(`EDIT queued >>> (${meeting.id}) ${parsed.op} ${parsed.id ?? ''} "${label}"`);
            } else {
                // No bot attached (demo mode) - apply directly to hub state.
                if (parsed.op === 'edit') {
                    const condition = meeting.conditions.find((c) => c.id === parsed.id);
                    if (condition.status !== 'open') { // closed OR held (Phase 18)
                        condition.status = 'open';
                        condition.nudges = 0;
                        delete condition.heldOn; delete condition.rationale; delete condition.rationaleEvidence; delete condition.rationaleAsked;
                        delete condition.note; delete condition.why; delete condition.evidence;
                    }
                    condition.label = label;
                } else {
                    meeting.conditions.push({ id: `c${meeting.conditions.length}`, label, status: 'open', nudges: 0 });
                }
                console.log(`EDIT applied (demo) >>> (${meeting.id}) ${parsed.op} "${label}"`);
            }
            answer(res, 200, { ok: true });
        } catch {
            answer(res, 400, { ok: false, error: 'body must be JSON' });
        }
        return;
    }

    // The hosted kill switch - per meeting. With a cloud bot attached the
    // shutdown is queued for its next 2s check-in; in demo mode (no bot)
    // the meeting's drawer is dropped on the spot.
    const killId = idFrom(url, '/kill');
    if ((url === '/kill' || killId) && req.method === 'POST') {
        const meeting = killId ? meetings.get(killId) : defaultMeeting();
        if (!meeting) {
            answer(res, 404, { ok: false, error: 'meeting not found - it may have already ended' });
            return;
        }
        if (meeting.briefClaimed) {
            meeting.killRequested = true;
            console.log(`KILL queued >>> (${meeting.id}) "${meeting.meetingName}" - the bot wraps up on its next check-in`);
        } else {
            meetings.delete(meeting.id);
            console.log(`KILL applied (demo) >>> (${meeting.id}) "${meeting.meetingName}" removed (${meetings.size} still running)`);
        }
        answer(res, 200, { ok: true });
        return;
    }

    // Steers - per meeting, with the ID-less legacy form (newest meeting).
    const commandId = idFrom(url, '/command');
    if ((url === '/command' || commandId) && req.method === 'POST') {
        const meeting = commandId ? meetings.get(commandId) : defaultMeeting();
        if (!meeting) {
            answer(res, 409, { ok: false, error: 'Brief the agent first.' });
            return;
        }
        try {
            const parsed = JSON.parse(await readBody(req));
            const instruction = typeof parsed.instruction === 'string' ? parsed.instruction.trim() : '';
            if (!instruction) {
                answer(res, 400, { ok: false, error: 'instruction required' });
                return;
            }
            meeting.steerQueue.push(instruction);
            // Echo the owner's message into the feed immediately, chat-style.
            meeting.ownerMessages.push({ text: instruction, at: new Date().toISOString() });
            console.log(`STEER queued >>> (${meeting.id}) ${instruction}`);
            answer(res, 200, { ok: true });
        } catch {
            answer(res, 400, { ok: false, error: 'body must be JSON' });
        }
        return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
});

server.listen(PORT, () => {
    // The chat-briefing state is in this line ON PURPOSE: "the chat is not
    // appearing" is answered by the first line of the deploy logs.
    const chat = ANTHROPIC_API_KEY ? 'ON' : 'OFF - set ANTHROPIC_API_KEY on this service to enable it';
    console.log(`Clarus hosted cockpit listening on port ${PORT} (demo mode: ${DEMO_MODE ? 'ON' : 'off'}, max meetings: ${MAX_MEETINGS}, chat briefing: ${chat})`);
    if (!process.env.RECORDS_DIR) {
        console.warn('WARNING >>> RECORDS_DIR is not set: meeting history (and the Outlook sign-in) is WIPED on every redeploy. Attach a Volume to this service (mount path /data) and set RECORDS_DIR=/data.');
    }
});
