import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ToolNames } from './types';
import { RateLimiter } from './rateLimiter';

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
    private toolList: ToolInfo[] = [];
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
        const res = await this.client.listTools();
        this.toolList = res.tools as ToolInfo[];
        this.tools = this.resolve();
    }

    /** Every tool exactly as Orvaly reports it. */
    allTools() { return this.toolList; }

    private resolve(): ToolNames {
        const find = (re: RegExp, override?: string) => {
            if (override) return override;
            const byName = this.toolList.find((x) => re.test(x.name));
            const t = byName ?? this.toolList.find((x) => re.test(x.description ?? ''));
            if (!t) throw new Error(`Orvaly has no tool matching ${re}. Tools: ${this.toolList.map((x) => x.name).join(', ')}`);
            return t.name;
        };
        return {
            listen: find(/listen/i, this.opts.toolNames?.listen ?? process.env.ORVALY_LISTEN_TOOL),
            say: find(/\bsay\b|speak|post|_say|say_/i, this.opts.toolNames?.say ?? process.env.ORVALY_SAY_TOOL),
        };
    }

    toolNames() {
        if (!this.tools) throw new Error('OrvalyClient.connect() first');
        return this.tools;
    }

    async callTool(name: string, args: Record<string, unknown> = {}) {
        return this.client.callTool({ name, arguments: args });
    }

    async listen(args: Record<string, unknown> = {}) {
        return this.callTool(this.toolNames().listen, args);
    }

    /** Rate limited: waits rather than flooding the call. */
    async say(text: string, extra: Record<string, unknown> = {}) {
        const wait = this.limiter.waitMs();
        if (wait > 0) await this.sleep(wait);
        this.limiter.record();
        return this.callTool(this.toolNames().say, { text, ...extra });
    }

    async close() { await this.client.close(); }
}
