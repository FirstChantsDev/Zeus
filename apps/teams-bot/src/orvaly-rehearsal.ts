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

/** The stand-in seat join_call hands back, exactly as the real one does. */
const SEAT = 'rehearsal-seat';

export async function startRehearsal(opts: { port?: number, gapMs?: number, endAfter?: boolean, script?: Array<[string, string, 'guest'?]>, log?: (m: string) => void } = {}) {
    const script = opts.script ?? ATLAS_SCRIPT;
    const gapMs = opts.gapMs ?? 4000;
    const log = opts.log ?? ((m: string) => console.log(m));
    const said: string[] = [];
    let startedAt: number | null = null;
    let delivered = 0;
    let nextId = 1;

    const build = () => {
        // `any`: the SDK's zod generics are too deep for this repo's TypeScript.
        const s: any = new McpServer({ name: 'orvaly-rehearsal', version: '0' });
        // The tool NAMES and shapes are the real ones captured in
        // docs/orvaly-tools.md (4 Dec): join first for a seat, then listen
        // and say carry that seat. Rehearsing against the real shape is the
        // whole point - a stand-in with invented names proves nothing.
        s.tool('join_call', 'Join a call (rehearsal)', { call: z.string() }, async () => ({
            content: [{ type: 'text' as const, text: JSON.stringify({ seat: SEAT, status: 'in_call' }) }],
        }));
        s.tool('listen_call', 'Listen in a call (rehearsal)', { seat: z.string(), since: z.string().optional(), wait_s: z.number().optional() }, async () => {
            startedAt = startedAt ?? Date.now();
            const due = Math.min(script.length, Math.floor((Date.now() - startedAt) / gapMs) + 1);
            if (delivered >= script.length && opts.endAfter) {
                return { content: [{ type: 'text' as const, text: 'The call has ended.' }] };
            }
            const batch = script.slice(delivered, due).map(([speaker, text, origin]) => ({
                id: `r${nextId++}`, who: speaker, from: origin === 'guest' ? 'guest' : 'team', text, ts: new Date().toISOString(),
            }));
            delivered = Math.max(delivered, due);
            for (const b of batch) log(`  ${b.who}${b.from === 'guest' ? ' (guest)' : ''}: ${b.text}`);
            // Like real Orvaly, a line said to the agent ALSO comes back as
            // `addressed` - so the rehearsal proves Clarus answers it once.
            const said = [...batch].reverse().find((b) => /\bclarus\b/i.test(b.text));
            const addressed = said ? { id: `addr_${said.id}`, by: said.who, text: said.text } : null;
            return { content: [{ type: 'text' as const, text: JSON.stringify({ addressed, talk: batch, chat: [], since: `s${delivered}` }) }] };
        });
        s.tool('say_in_call', 'Say in a call (rehearsal)', { seat: z.string(), text: z.string() }, async ({ text }: { text: string }) => {
            said.push(text);
            log(`\n  CLARUS SAYS: ${text.replace(/\n/g, '\n               ')}\n`);
            return { content: [{ type: 'text' as const, text: JSON.stringify({ posted: true }) }] };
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
    return { url: `http://localhost:${port}/mcp`, said, close: () => server.close() };
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const gi = args.indexOf('--gap');
    const gapMs = gi >= 0 ? Number(args[gi + 1]) * 1000 : 4000;
    // --script features: the ledger-in-the-call run (after an Atlas run).
    const si = args.indexOf('--script');
    const script = si >= 0 && args[si + 1] === 'features' ? FEATURES_SCRIPT : ATLAS_SCRIPT;
    void startRehearsal({ gapMs, endAfter: args.includes('--end'), script }).then(({ url }) => {
        console.log(`Rehearsal Orvaly call on ${url} - the script starts when Clarus first listens.\n`);
    });
}
