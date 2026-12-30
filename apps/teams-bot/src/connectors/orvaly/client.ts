import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ToolNames } from './types';
import { RateLimiter } from './rateLimiter';
import { readSeat, resultText } from './parse';

export const DEFAULT_URL = 'https://mcp.orvaly.ai/mcp';

export interface OrvalyClientOptions {
    url?: string;
    /** Called before each connect so an expired token can be refreshed. */
    getToken?: () => Promise<string | undefined>;
    toolNames?: Partial<ToolNames>;
    sayLimiter?: RateLimiter;
    sleep?: (ms: number) => Promise<void>;
}

export type ToolInfo = { name: string; description?: string; inputSchema?: any };

/**
 * Wraps Orvaly's MCP server. The listen/say tools are found by name pattern
 * (ASSUMED until the real tool list is captured) and can be overridden with
 * ORVALY_LISTEN_TOOL / ORVALY_SAY_TOOL.
 */
export class OrvalyClient {
    private client = new Client({ name: 'clarus', version: '0.2.0' });
    private tools?: ToolNames;
    private keepFresh?: ReturnType<typeof setInterval>;
    private toolList: ToolInfo[] = [];
    /** The seat from join_call; every call tool is refused without it. */
    private seat?: string;
    private limiter: RateLimiter;
    private sleep: (ms: number) => Promise<void>;

    constructor(private opts: OrvalyClientOptions = {}) {
        this.limiter = opts.sayLimiter ?? new RateLimiter();
        this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    }

    async connect() {
        const token = await this.opts.getToken?.();
        const headers: Record<string, string> = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        const transport = new StreamableHTTPClientTransport(new URL(this.opts.url ?? DEFAULT_URL), { requestInit: { headers } });
        await this.client.connect(transport);
        // The sign-in lasts an hour and calls run longer: keep the header fresh
        // (21 Dec). The transport reads this same object on every request.
        if (token && this.opts.getToken) {
            clearInterval(this.keepFresh);
            const keepFresh = this.keepFresh = setInterval(() => {
                void this.opts.getToken!().then((t) => { if (t) headers.Authorization = `Bearer ${t}`; }).catch((e) => console.error('Orvaly sign-in renewal error:', e instanceof Error ? e.message : e));
            }, 30_000);
            keepFresh.unref();
        }
        const res = await this.client.listTools();
        this.toolList = res.tools as ToolInfo[];
        this.tools = this.resolve();
    }

    /** Every tool exactly as Orvaly reports it. */
    allTools() { return this.toolList; }

    private resolve(): ToolNames {
        const has = (name: string) => this.toolList.some((x) => x.name === name);
        /**
         * `preferred` is the real tool name captured in docs/orvaly-tools.md.
         * The pattern is only the fallback if Orvaly renames things - it is
         * what picked say_in_chat (Orvaly's TEXT chat) over say_in_call on
         * 4 Dec, which would have left Clarus talking where nobody is looking.
         */
        const find = (preferred: string, re: RegExp, override?: string) => {
            if (override) return override;
            if (has(preferred)) return preferred;
            const byName = this.toolList.find((x) => re.test(x.name));
            const t = byName ?? this.toolList.find((x) => re.test(x.description ?? ''));
            if (!t) throw new Error(`Orvaly has no tool matching ${re}. Tools: ${this.toolList.map((x) => x.name).join(', ')}`);
            return t.name;
        };
        const optional = (name: string, override?: string) => {
            const picked = override ?? name;
            return has(picked) ? picked : undefined;
        };
        return {
            listen: find('listen_call', /listen/i, this.opts.toolNames?.listen ?? process.env.ORVALY_LISTEN_TOOL),
            // NOT /say/ alone: say_in_chat sorts first and posts to the wrong place.
            say: find('say_in_call', /say_in_call|speak_in_call/i, this.opts.toolNames?.say ?? process.env.ORVALY_SAY_TOOL),
            join: optional('join_call', this.opts.toolNames?.join ?? process.env.ORVALY_JOIN_TOOL),
            leave: optional('leave_call', this.opts.toolNames?.leave ?? process.env.ORVALY_LEAVE_TOOL),
        };
    }

    toolNames() {
        if (!this.tools) throw new Error('OrvalyClient.connect() first');
        return this.tools;
    }

    async callTool(name: string, args: Record<string, unknown> = {}) {
        return this.client.callTool({ name, arguments: args });
    }

    /**
     * Take a seat in the call. `call` is the "Bring my agent" code, the
     * call's link, or its meeting id. Orvaly holds the agent in the lobby
     * until someone on the team admits it, and every other call tool needs
     * the seat this returns.
     */
    async join(call: string) {
        const join = this.toolNames().join;
        if (!join) throw new Error('Orvaly offers no join tool, so there is no seat to take.');
        const res = await this.callTool(join, { call });
        const seat = readSeat(res);
        if (!seat) throw new Error(`Orvaly did not return a seat from ${join}: ${resultText(res).slice(0, 300)}`);
        this.seat = seat;
        return res;
    }

    /** A fresh connection after losing the old one; the seat has to be taken again. */
    async reconnect() {
        await this.client.close().catch(() => { /* already gone */ });
        this.client = new Client({ name: 'clarus', version: '0.2.0' });
        this.seat = undefined;
        await this.connect();
    }

    /** True once a seat is held - listen and say both need one. */
    hasSeat() { return Boolean(this.seat); }

    /** The seat is required by listen/say/leave, so every call carries it. */
    private withSeat(args: Record<string, unknown>) {
        return this.seat ? { seat: this.seat, ...args } : args;
    }

    /** Whether Orvaly offers a tool by this name (the Canvas and document tools are newer). */
    hasTool(name: string) { return this.toolList.some((t) => t.name === name); }

    /** Any other call tool (documents, Canvas), with the seat added. Not rate-limited like say. */
    async callWithSeat(name: string, args: Record<string, unknown> = {}) {
        return this.callTool(name, this.withSeat(args));
    }

    async listen(args: Record<string, unknown> = {}) {
        return this.callTool(this.toolNames().listen, this.withSeat(args));
    }

    /**
     * Rate limited: Orvaly allows 6 posts a minute, so posts queue rather
     * than flood the call, and go out one at a time. `urgent` is for answers
     * to something a person just asked (a recap, a ledger answer, "Done: now
     * tracking..."): they go ahead of every waiting non-urgent post. In a
     * busy rehearsal the brain's own optional questions had used the
     * minute's budget, and the owner's confirmations waited behind them.
     * Nothing is dropped - non-urgent posts just wait their turn.
     */
    say(text: string, extra: Record<string, unknown> = {}, urgent = false): Promise<unknown> {
        return new Promise((resolve, reject) => {
            const job = { run: () => this.callTool(this.toolNames().say, this.withSeat({ text, ...extra })), urgent, resolve, reject };
            const firstNormal = urgent ? this.pending.findIndex((j) => !j.urgent) : -1;
            if (firstNormal >= 0) this.pending.splice(firstNormal, 0, job);
            else this.pending.push(job);
            void this.pump();
        });
    }
    private pending: Array<{ run: () => Promise<unknown>, urgent: boolean, resolve: (v: unknown) => void, reject: (e: unknown) => void }> = [];
    private pumping = false;

    private async pump() {
        if (this.pumping) return;
        this.pumping = true;
        try {
            while (this.pending.length) {
                const wait = this.limiter.waitMs();
                // After waiting, pick again: an urgent post may have arrived meanwhile.
                if (wait > 0) { await this.sleep(wait); continue; }
                const job = this.pending.shift()!;
                this.limiter.record();
                try { job.resolve(await job.run()); } catch (e) { job.reject(e); }
            }
        } finally {
            this.pumping = false;
        }
    }

    /** Give the seat up. Never throws - shutdown must not fail on it. */
    async leave() {
        const leave = this.tools?.leave;
        if (!leave || !this.seat) return;
        try { await this.callTool(leave, { seat: this.seat }); } catch { /* the call may already be over */ }
        this.seat = undefined;
    }

    async close() { await this.client.close(); }
}
