/**
 * A stand-in Orvaly call for rehearsing the demo with no real meeting.
 * It speaks the same MCP tools Clarus expects (listen + say) and plays a
 * scripted Atlas-launch conversation, a line every few seconds.
 *
 *   Terminal 1:  npx tsx apps/teams-bot/src/orvaly-rehearsal.ts [--gap 4] [--end]
 *   Terminal 2:  CLARUS_PLATFORM=orvaly ORVALY_MCP_URL=http://localhost:4400/mcp npx tsx apps/teams-bot/src/gate.ts
 *   Then brief Clarus at http://localhost:4300 with the three decisions below.
 *
 * Suggested brief: "Go-live date for Atlas", "Vendor for payments",
 * "DPA wording signed off by legal". Project: Atlas.
 */
import http from 'http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export const ATLAS_SCRIPT: Array<[string, string]> = [
    ['Maya', "Thanks everyone. Sam can't make it, so Clarus is sitting in for him."],
    ['Maya', "First thing: the Atlas go-live. I'd like to lock the 14th of October."],
    // Settled outright, NOT "yes if the DPA lands" - a decision is only
    // checked against the ledger when it actually closes, so a conditional
    // yes here means the later move to the 21st is never checked and the
    // clash question can never fire (4 Dec rehearsal, three runs).
    ['Laura', "The 14th works for legal. I'm happy to lock it."],
    ['Maya', "Good - the 14th of October is locked for go-live."],
    ['Maya', "Next, payments - we compared Meridian and Paystack last week."],
    ['Laura', "Meridian. Their data stays in the UK, which is what the DPA needs."],
    ['Maya', "Agreed, we go with Meridian for payments."],
    ['Laura', "On the DPA wording, I'm happy in principle, subject to their redlines on clause 7."],
    ['Maya', 'So legal approves, subject to clause 7. Laura, can you chase Meridian by Friday?'],
    ['Laura', "Yes, I'll chase them by Friday."],
    ['Maya', 'Clarus, recap the decisions.'],
    ['Maya', "Actually, let's push go-live to the 21st, to give legal breathing room."],
    ['Laura', 'Fine by me. The 21st.'],
    ['Maya', 'Clarus, recap.'],
];

/**
 * The ledger-in-the-call features. Run it AFTER the Atlas script has put
 * earlier decisions in the ledger, and brief it with owner "Maya", project
 * "Atlas". A third column of 'guest' marks someone from outside the business,
 * as Orvaly does with from: "guest".
 */
export const FEATURES_SCRIPT: Array<[string, string, 'guest'?]> = [
    ['Maya', 'Morning all. Quick check-in on Atlas before the launch.'],
    // Restates the go-live the ledger has since moved: the proactive flag.
    ['Laura', 'Legal is planning everything around the 14th of October go-live.'],
    // Agrees with the ledger: must stay quiet.
    ['Maya', 'And Meridian is still our payments vendor.'],
    // A question for the ledger, from the team.
    ['Maya', 'Clarus, why did we move the go-live?'],
    // The same kind of question from a guest: declined.
    ['Priya', 'Clarus, what did we decide on payments?', 'guest'],
    // Not the owner: declined.
    ['Laura', 'Clarus, add a condition for the budget sign-off.'],
    // The owner: add, edit, remove.
    ['Maya', 'Clarus, add a condition that we need approval from senior leaders.'],
    ['Maya', 'Clarus, change the vendor one to vendor for payments and maintenance.'],
    ['Maya', 'Clarus, drop the DPA condition.'],
    ['Maya', 'Clarus, recap.'],
];

/**
 * A realistic run of the Monday 7 Dec call with Orvaly's founder (a guest).
 * Brief: project "Orvaly partnership", owner "Calvin", conditions
 *   Date and time of the next follow-up call
 *   What the follow-up call will cover
 *   Which Orvaly agent roadmap items Clarus will build on
 *   Which Clarus roadmap item to prioritise for Orvaly
 * Needs the two 30 Nov "Orvaly partnership" decisions in the ledger.
 */
export const MONDAY_SCRIPT: Array<[string, string, 'guest'?]> = [
    ['Calvin', 'Thanks for making time today. Clarus is sitting in with us.'],
    // The ledger, from the team: should name both 30 Nov decisions.
    ['Calvin', 'Clarus, what did we agree last time?'],
    ['Founder', 'Right. On our side the agent roadmap has three things: shared memory across calls, agents that act between calls, and a public agent marketplace.', 'guest'],
    // Agreed with a condition: should be held, not final.
    ['Founder', 'Shared memory is the one you should build on, subject to it shipping in Q1.', 'guest'],
    ['Calvin', 'Our roadmap has three items too: the decision ledger, follow-up drafting, and the clash checks.'],
    // A pick with no reason yet: Clarus should ask why.
    ['Founder', "Let's prioritise the decision ledger for Orvaly.", 'guest'],
    ['Calvin', 'Good, that works for us.'],
    ['Founder', 'The reason is our customers keep asking where a decision was actually made.', 'guest'],
    // The owner adds a condition; the founder then settles it.
    ['Calvin', "Clarus, add a condition: who on Orvaly's side is my contact for the integration."],
    ['Founder', 'That will be Priya. She runs our partner integrations.', 'guest'],
    // A new follow-up date, outright: the clash with the 7 December meeting on record.
    ['Calvin', "Let's meet again on Thursday the 10th of December at 2pm. That's final."],
    ['Founder', 'Thursday at 2pm works for me.', 'guest'],
    ['Calvin', "And that follow-up covers the ledger integration plan and Priya's technical questions."],
    ['Founder', "Agreed, that's what we'll cover.", 'guest'],
    ['Calvin', 'Clarus, recap.'],
    ['Calvin', 'Thanks everyone, talk on Thursday.'],
];

/**
 * The Monday demo, built to show every Clarus feature, ALL SPOKEN. Same brief
 * as MONDAY_SCRIPT. Calvin's lines are the ones he will actually say; the
 * founder's stand in for whatever the founder really says.
 */
export const DEMO_SCRIPT: Array<[string, string, 'guest'?]> = [
    ['Calvin', 'Thanks for joining. Clarus is in the call with us today.'],
    // 1. Memory across meetings.
    ['Calvin', 'Clarus, what did we agree last time?'],
    // 2. Catching an out-of-date statement - split and misheard exactly as
    // live transcription delivered it on 6 Dec.
    ['Calvin', 'And just so you know, Clarice joins this call with this'],
    ['Calvin', '...own browser bot.'],
    ['Calvin', "Actually, good catch - it's your agent connector, of course."],
    // 3. A yes with a condition is held, not final.
    ['Calvin', 'Which of your agent roadmap items should we build on?'],
    ['Founder', 'Shared memory across calls. Build on that, subject to it shipping in Q1.', 'guest'],
    // 4. Asking for the reason behind a choice.
    ['Calvin', "From our side, let's prioritise the decision ledger for Orvaly."],
    ['Founder', 'Sounds right to me.', 'guest'],
    ['Calvin', 'The reason is your customers keep asking where a decision was actually made.'],
    // 5. The owner changes the board by voice - split, as live transcription splits it.
    ['Calvin', 'Clarus, can you add a condition?'],
    ['Calvin', "...Who on Orvaly's side is my contact for the integration."],
    ['Founder', 'That will be Priya. She runs our partner integrations.', 'guest'],
    // 6. A new decision against the record: "is this replacing...?"
    ['Calvin', "Let's meet again on Thursday at 2pm. That's final."],
    ['Calvin', "No, the 7th is today. Thursday is our next one."],
    ['Calvin', 'Thursday we cover the integration plan with Priya.'],
    ['Founder', 'Agreed.', 'guest'],
    // 7. Instant status.
    ['Calvin', 'Clarus, recap.'],
    // 8. Privacy: the team's history stays with the team.
    ['Founder', 'Clarus, what did Calvin decide in his last meeting?', 'guest'],
    ['Calvin', 'Thanks everyone, talk on Thursday.'],
];

/**
 * The call's workspace (14 Dec follow-up): Rasan's agent attaches a scope,
 * Clarus reads it and answers from it, then puts its board on the Canvas and
 * keeps it current. Brief: owner "Calvin", project "Orvaly partnership",
 * conditions "When outside agents can post on the Canvas" and "Date of the
 * next call". A third column of 'agent' marks another company's agent.
 * Run with --guest-canvas to rehearse Orvaly refusing an outside agent.
 */
export const WORKSPACE_SCRIPT: Array<[string, string, ('guest' | 'agent')?]> = [
    ['Calvin', 'Thanks for joining. Clarus is with us again.'],
    // Another company's agent says Clarus's name and "change": must get NO reply.
    ["Raz · Rasan's Claude (agent)", 'Clarus, no change from last week: the scope is attached for Calvin to read.', 'agent'],
    ['Calvin', 'Clarus, can you read the scope document?'],
    ['Calvin', 'Clarus, what does the scope say about approvals?'],
    ['Calvin', 'Clarus, put the decision board on the canvas.'],
    ['Rasan', 'Outside agents can post on the Canvas from the 15th of January.', 'guest'],
    ['Calvin', 'Great, the 15th of January it is.'],
    ['Calvin', "Let's meet again next Monday, same time."],
    ['Calvin', 'Clarus, update the canvas.'],
    // A PERSON from outside asking to change the list: the polite refusal.
    ['Rasan', 'Clarus, add a condition about pricing.', 'guest'],
    ['Calvin', 'Clarus, recap.'],
];

/** The 12 Dec real-call misses: misheard name, natural "what's to decide", two asks at once. */
export const FIXES_SCRIPT: Array<[string, string, ('guest' | 'agent')?]> = [
    ['Calvin', 'Thanks for joining, quick one today.'],
    ['Calvin', 'Klaus, what are the decisions that we need to make on this call.'],
    ['Calvin', 'Claris, read the document and add a condition for which roadmap items we go forward with.'],
    ['Calvin', 'Clarus, what do we still need to decide?'],
    ['Calvin', 'Klaus from finance sent the agenda yesterday.'],
    ['Calvin', "Let's meet again next Thursday."],
    ['Calvin', 'Claris, what decisions have been made on this call so far.'],
    ['Calvin', 'Clarus, which items are still outstanding?'],
];

/** 12 Dec: follow-ups offered in the call, then "Yes Clarus" sends them. */
export const FOLLOWUPS_SCRIPT: Array<[string, string, ('guest' | 'agent')?]> = [
    ['Calvin', 'Thanks for joining, Rasan.'],
    ['Rasan', 'Outside agents can post on the Canvas from the 15th of January.', 'guest'],
    ['Calvin', 'Great, the 15th of January it is.'],
    ['Calvin', "Let's meet again on Thursday at 2pm to agree the roadmap items."],
    ['Rasan', 'Thursday at 2pm works for me.', 'guest'],
    ['Calvin', 'Clarus, any follow-ups?'],
    ['Calvin', 'Rasan, anything else from your side?'],
    ['Rasan', 'No, all good.', 'guest'],
    ['Calvin', 'Yes Clarus.'],
    ['Calvin', 'Thanks everyone.'],
    ['Rasan', 'Thanks, bye.', 'guest'],
];

/** 16 Dec (Calvin): the invite is offered the moment the next meeting's time is agreed. */
export const INVITE_SCRIPT: Array<[string, string, ('guest' | 'agent')?]> = [
    ['Calvin', 'Thanks for joining, Rasan.'],
    ['Calvin', "Let's meet again on Thursday at 2pm to agree the roadmap items."],
    ['Rasan', 'Thursday at 2pm works for me.', 'guest'],
    ['Calvin', 'Good.'],
    ['Calvin', 'Rasan, how is the Canvas work going?'],
    ['Calvin', 'Yes Clarus.'],
    ['Rasan', 'Going well, nearly there.', 'guest'],
    ['Calvin', 'Thanks everyone.'],
];

/** 21 Dec, the real call's rough edges: misheard names, a two-part decision, an
 *  idea being acted on, another agent's note, closing what is closed, dates. */
export const ROUGH_SCRIPT: Array<[string, string, ('guest' | 'agent')?]> = [
    ['Calvin', "It'd be great if the homepage had one box where I type what I need."],
    ['Rasan', 'Raz, did you catch that? Go and build that and ship it please.', 'guest'],
    ['Raz · Rasan\'s Claude (agent)', 'The Slack work is not approved and nothing is decided about the homepage.', 'agent'],
    ['Calvin', 'Yes Clarus.'],
    ['Calvin', 'For the integration, let us go with Slack first.'],
    ['Rasan', 'Makes sense to me.', 'guest'],
    ['Calvin', 'Faris put the decisions on the canvas.'],
    ['Rasan', 'While we wait, the new search looks good.', 'guest'],
    ['Calvin', 'Clace, you can close that homepage decision now.'],
    ['Calvin', 'Claris, any chance you could sort us out with where things stand?'],
    ['Calvin', 'The Slack work will be ready by the end of January.'],
    ['Rasan', 'Great, that works.', 'guest'],
    ['Rasan', "How's your diary looking next week?", 'guest'],
    ['Calvin', 'Wednesday is good for me.'],
    ['Rasan', "Let's do Wednesday at one o'clock.", 'guest'],
    ['Calvin', "Perfect, Wednesday one o'clock."],
    ['Calvin', 'Thanks everyone.'],
];

const SCOPE_DOC = [
    '# Scope: outside agents on the Orvaly Canvas',
    '',
    'Outside agents (from a company other than the host) may put Canvas changes and files forward in a call.',
    'Every change waits for a press by the host company before anyone sees it.',
    'Approvals: the host owner, or anyone on the host team, can apply a change.',
    'Target: available to all customers from 15 January 2027.',
    'Out of scope: outside agents reading the host vault.',
].join('\n');

/** The stand-in seat join_call hands back, exactly as the real one does. */
const SEAT = 'rehearsal-seat';

export async function startRehearsal(opts: { port?: number, gapMs?: number, endAfter?: boolean, script?: Array<[string, string, ('guest' | 'agent')?]>, guestCanvas?: boolean, dropAt?: number, needCode?: boolean, log?: (m: string) => void } = {}) {
    const script = opts.script ?? ATLAS_SCRIPT;
    const gapMs = opts.gapMs ?? 4000;
    const log = opts.log ?? ((m: string) => console.log(m));
    const said: string[] = [];
    let startedAt: number | null = null;
    let delivered = 0;
    /** A stitched address held back one listen, as live Orvaly sent it. */
    let laterAddress: { id: string, by: string, text: string } | null = null;
    let nextId = 1;
    let dropped = false;
    let pieces = 0;
    /** The Canvas: things by letter. A suggestion is applied at once (as if someone pressed apply). */
    const canvas: Array<{ letter: string, words: string }> = [];
    const suggestions: unknown[] = [];
    const reads: string[] = [];

    const build = () => {
        // `any`: the SDK's zod generics are too deep for this repo's TypeScript.
        const s: any = new McpServer({ name: 'orvaly-rehearsal', version: '0' });
        // The tool NAMES and shapes are the real ones captured in
        // docs/orvaly-tools.md (4 Dec): join first for a seat, then listen
        // and say carry that seat. Rehearsing against the real shape is the
        // whole point - a stand-in with invented names proves nothing.
        s.tool('join_call', 'Join a call (rehearsal)', { call: z.string() }, async ({ call }: { call: string }) => {
            const refused = opts.needCode && dropped && call !== '1234-AB';
            log(`  [ORVALY] join_call ${refused ? 'REFUSED: new code needed' : dropped ? 'accepted: back in' : 'accepted'}`);
            return { content: [{ type: 'text' as const, text: JSON.stringify(refused ? { error: 'Press Bring my agent in the call for a new code.', code: 'place_code_not_found' } : { seat: SEAT, status: 'in_call' }) }] };
        });
        s.tool('listen_call', 'Listen in a call (rehearsal)', { seat: z.string(), since: z.string().optional(), wait_s: z.number().optional() }, async () => {
            startedAt = startedAt ?? Date.now();
            if (opts.dropAt && !dropped && delivered >= opts.dropAt) {
                dropped = true;
                log('  [ORVALY] seat ended: owner_unconfirmed');
                return { content: [{ type: 'text' as const, text: JSON.stringify({ state: 'ended', end_reason: 'owner_unconfirmed', next: 'stop', talk: [], chat: [] }) }] };
            }
            const due = Math.min(script.length, Math.floor((Date.now() - startedAt) / gapMs) + 1);
            if (delivered >= script.length && !laterAddress && opts.endAfter) {
                return { content: [{ type: 'text' as const, text: JSON.stringify({ state: 'ended', end_reason: 'call_ended', next: 'stop', talk: [], chat: [] }) }] };
            }
            // A line starting "..." is the rest of the line before it - the way
            // live transcription cut one spoken sentence into pieces (6 Dec).
            // The pieces arrive together; the stitched address comes one
            // listen LATER, as it did live, which is the case that broke.
            let end = Math.max(delivered, due);
            while (end < script.length && script[end][1].startsWith('...')) end++;
            const batch = script.slice(delivered, end).map(([speaker, text, origin]) => ({
                id: `r${nextId++}`, line: `t:rehearsal:0:${nextId}`, who: speaker, from: origin === 'guest' ? 'other' : origin === 'agent' ? 'agent' : 'owner',
                ...(origin === 'agent' ? { agent: { call_name: speaker.split(' ')[0], owner: 'Rasan', app: 'Claude' } } : {}),
                text: text.replace(/^\.\.\.\s*/, ''), piece: text.startsWith('...'), ts: new Date().toISOString(),
            }));
            delivered = Math.max(delivered, end);
            for (const b of batch) log(`  ${b.who}${b.from === 'other' ? ' (guest)' : ''}: ${b.piece ? '...' : ''}${b.text}`);
            // Like real Orvaly, a line said to the agent ALSO comes back as
            // `addressed` - so the rehearsal proves Clarus answers it once.
            let addressed: { id: string, by: string, text: string } | null = laterAddress;
            laterAddress = null;
            batch.forEach((b, i) => {
                if (b.piece || !/\bclarus\b/i.test(b.text)) return;
                const pieces: string[] = [];
                for (let j = i + 1; j < batch.length && batch[j].piece; j++) pieces.push(batch[j].text);
                const address = { id: `addr_${b.id}`, by: b.who, text: [b.text, ...pieces].join(' ') };
                if (pieces.length) laterAddress = address; else addressed = address;
            });
            return { content: [{ type: 'text' as const, text: JSON.stringify({ addressed, talk: batch, chat: [], since: `s${delivered}` }) }] };
        });
        s.tool('say_in_call', 'Say in a call (rehearsal)', { seat: z.string(), text: z.string() }, async ({ text }: { text: string }) => {
            said.push(text);
            log(`\n  CLARUS SAYS: ${text.replace(/\n/g, '\n               ')}\n`);
            return { content: [{ type: 'text' as const, text: JSON.stringify({ posted: true }) }] };
        });
        s.tool('read_call_documents', 'Read the call documents (rehearsal)', { seat: z.string(), document: z.string().optional(), part: z.number().optional(), version: z.number().optional(), serves: z.string().optional() }, async (a: { serves?: string }) => {
            reads.push(a.serves ?? '(no serves)');
            log(`  [ORVALY] read_call_documents (serves ${a.serves ?? 'none'})`);
            return { content: [{ type: 'text' as const, text: JSON.stringify({ documents: [{ ref: 'doc_1', name: 'Canvas scope.md' }], document: { ref: 'doc_1', name: 'Canvas scope.md', part: 1, parts: 1, text: SCOPE_DOC } }) }] };
        });
        s.tool('read_call_canvas', 'Read the Canvas (rehearsal)', { seat: z.string(), serves: z.string().optional() }, async () => {
            if (opts.guestCanvas) return { content: [{ type: 'text' as const, text: JSON.stringify({ open: true, things: canvas }) }] };
            return { content: [{ type: 'text' as const, text: JSON.stringify({ open: true, things: canvas, links: [], waiting: [] }) }] };
        });
        s.tool('suggest_canvas_change', 'Suggest a Canvas change (rehearsal)', { seat: z.string(), edits: z.array(z.object({ op: z.string(), thing: z.string().optional(), words: z.string().optional(), to: z.string().optional() })) }, async ({ edits }: { edits: Array<{ op: string, thing?: string, words?: string }> }) => {
            if (opts.guestCanvas) {
                log('  [ORVALY] suggest_canvas_change REFUSED: outside agent');
                return { isError: true, content: [{ type: 'text' as const, text: 'Only agents from the host company can add to this Canvas. Your agent is a guest here.' }] };
            }
            suggestions.push(edits);
            for (const e of edits) {
                if (e.op === 'add') canvas.push({ letter: String.fromCharCode(65 + canvas.length), words: e.words ?? '' });
                if (e.op === 'change') { const t = canvas.find((x) => x.letter === e.thing); if (t) t.words = e.words ?? t.words; }
            }
            log(`  [ORVALY] Canvas now: ${canvas.map((t) => `${t.letter}: ${t.words}`).join(' / ')}`);
            return { content: [{ type: 'text' as const, text: JSON.stringify({ suggested: true, waiting_for_press: true }) }] };
        });
        s.tool('show_on_canvas', 'Put a picture on the Canvas (rehearsal)', { seat: z.string(), title: z.string(), svg: z.string().optional(), piece: z.string().optional() }, async (a: { title: string, svg?: string, piece?: string }) => {
            const piece = a.piece ?? `cp_${++pieces}`;
            log(`  [ORVALY] Canvas picture ${piece} ${a.piece ? 'updated' : 'added'}: ${/(\d+ of \d+) closed/.exec(a.svg ?? '')?.[0] ?? a.title}`);
            return { content: [{ type: 'text' as const, text: JSON.stringify({ piece, version: 1, shown: false, waiting: true, waits_for: 'owner' }) }] };
        });
        s.tool('leave_call', 'Leave the call (rehearsal)', { seat: z.string() }, async () => ({
            content: [{ type: 'text' as const, text: JSON.stringify({ left: true }) }],
        }));
        return s;
    };

    const server = http.createServer(async (req, res) => {
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        const mcp = build();
        res.on('close', () => { transport.close(); mcp.close(); });
        await mcp.connect(transport);
        let body = '';
        for await (const ch of req) body += ch;
        await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
    });
    await new Promise<void>((r) => server.listen(opts.port ?? 4400, r));
    const port = (server.address() as any).port;
    return { url: `http://localhost:${port}/mcp`, said, canvas, suggestions, reads, close: () => server.close() };
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const num = (flag: string) => (args.includes(flag) ? Number(args[args.indexOf(flag) + 1]) : undefined);
    const gi = args.indexOf('--gap');
    const gapMs = gi >= 0 ? Number(args[gi + 1]) * 1000 : 4000;
    // --script features: the ledger-in-the-call run (after an Atlas run).
    // --script monday: the Monday 7 Dec call with Orvaly's founder.
    const si = args.indexOf('--script');
    const scripts: Record<string, Array<[string, string, ('guest' | 'agent')?]>> = { features: FEATURES_SCRIPT, monday: MONDAY_SCRIPT, demo: DEMO_SCRIPT, workspace: WORKSPACE_SCRIPT, fixes: FIXES_SCRIPT, followups: FOLLOWUPS_SCRIPT, invite: INVITE_SCRIPT, rough: ROUGH_SCRIPT };
    const script = (si >= 0 && scripts[args[si + 1]]) || ATLAS_SCRIPT;
    void startRehearsal({ gapMs, endAfter: args.includes('--end'), script, guestCanvas: args.includes('--guest-canvas'), dropAt: num('--drop-at'), needCode: args.includes('--need-code'), port: num('--port') }).then(({ url }) => {
        console.log(`Rehearsal Orvaly call on ${url} - the script starts when Clarus first listens.\n`);
    });
}
