/**
 * Runs Clarus itself for one account, out of reach of the internet, working
 * only in the memory-only folder. What it prints can contain what people said,
 * so nothing it prints is passed on: known lines become a fixed phrase, and
 * everything else is dropped.
 */
import fs from 'fs';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import type { Vault } from './vault';

const ROOT = path.resolve(__dirname, '../..');

const SAFE_LINES: Array<[RegExp, string]> = [
    [/^>>> COCKPIT:/, 'ready'],
    [/^BRIEFED >>>/, 'briefed'],
    [/^RESUMED >>>/, 'carried on after a restart'],
    [/^ORVALY >>> connected/, 'connected to Orvaly'],
    [/^ORVALY >>> waiting for the join code/, 'waiting for a join code'],
    [/^ORVALY >>> waiting in the lobby/, 'in the lobby'],
    [/^ORVALY >>> back in the lobby/, 'back in the lobby'],
    [/^ORVALY >>> Transcription is not running/, 'the call is not being transcribed'],
    [/^>>> STATUS: In the waiting room/, 'in the lobby'],
    [/^>>> STATUS: Admitted!/, 'in the meeting'],
    [/^>>> STATUS: Live captions are ON/, 'following the captions'],
    [/^>>> PROBLEM: Could not turn on/, 'could not read the captions'],
    [/^MEET >>> could not join/, 'could not join the Google Meet call'],
    [/^DROPPED >>>/, 'dropped out of the call'],
    [/^>>> PROBLEM: could not connect to Orvaly/, 'could not connect to Orvaly'],
    [/^>>> PROBLEM: could not take a seat/, 'could not join the call'],
    [/^PROBLEM >>> Out of Anthropic API credit/, 'out of AI credit'],
    [/^RECORD SAVED >>>/, 'meeting saved'],
    [/^LEARNED >>>/, 'learned from the call'],
    [/^=== Clarus bot shutting down/, 'finished'],
];
/** The fixed phrase for a line, or null. Exported so the tests can try to get content through it. */
export const safeLine = (line: string): string | null => SAFE_LINES.find(([re]) => re.test(line))?.[1] ?? null;

/** Where people meet. Each one here is something Clarus can really join. */
export const TOOLS = { teams: 'Microsoft Teams', meet: 'Google Meet', orvaly: 'Orvaly' } as const;
export type Tool = keyof typeof TOOLS;

export class Clarus {
    private child: ChildProcess | null = null;
    private stopping = false;
    private crashes = 0;
    private owner = '';
    /** Briefed for a meeting or in one: never locked or restarted from under it. */
    busy = false;

    constructor(private readonly o: {
        vault: Vault, memory: string, port: number, tokenFile: string, tool: () => Tool | null, aiKey: () => string | undefined, say: (line: string) => void, onMeeting: () => void,
    }) {}
    get port() { return this.o.port; }

    /** Whoever signed in is who Clarus works for, unless it is already in someone's meeting. */
    belongTo(firstName: string) {
        if (this.child && (this.busy || this.owner === firstName)) return;
        const changed = this.owner !== firstName;
        this.owner = firstName;
        if (this.child && changed) void this.restart(); else this.start();
    }

    start() {
        const tool = this.o.tool();
        if (this.child || !tool || !this.o.vault.unlocked()) return;
        this.stopping = false;
        const work = path.join(this.o.memory, 'work'); // logs and scratch: memory only, never saved
        fs.mkdirSync(work, { recursive: true, mode: 0o700 });
        const env: NodeJS.ProcessEnv = {
            // A short list, not a copy of ours: Clarus never sees the setup code.
            PATH: process.env.PATH, HOME: work, NODE_ENV: 'production', TZ: process.env.TZ || 'Europe/London',
            ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, USERPROFILE: work, TEMP: work, TMP: work, PROGRAMFILES: process.env.PROGRAMFILES, 'PROGRAMFILES(X86)': process.env['PROGRAMFILES(X86)'], LOCALAPPDATA: process.env.LOCALAPPDATA } : {}),
            // Teams and Meet have no way in for an agent but the web page, so they need a browser.
            ...(tool !== 'orvaly' ? { DISPLAY: process.env.DISPLAY, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH, ZEUS_BROWSER_CHANNEL: process.env.ZEUS_BROWSER_CHANNEL, CLARUS_BROWSER_SANDBOX: process.env.CLARUS_BROWSER_SANDBOX } : {}),
            CLARUS_STRICT_LINKS: '1',
            CLARUS_PLATFORM: tool, CLARUS_COCKPIT_PORT: String(this.o.port), COCKPIT_HOST: '127.0.0.1',
            ZEUS_RECORDS_DIR: path.join(this.o.memory, 'records'), LEDGER_DIR: path.join(this.o.memory, 'ledger'),
            ORVALY_TOKEN_FILE: this.o.tokenFile, ZEUS_CAL_TOKEN_FILE: path.join(this.o.memory, 'secrets', 'calendar.json'),
            CLARUS_ICS_FILE: path.join(this.o.memory, 'secrets', 'ics.json'),
            CLARUS_OWNER_NAME: this.owner,
            CLARUS_GREETING_NOTE: "I'm an AI agent: I follow what's said to track decisions, and keep short quotes as proof.",
            ...(this.o.aiKey() ? {} : { CLARUS_SHARED_KEY: '1' }),
            ANTHROPIC_API_KEY: this.o.aiKey() || process.env.ANTHROPIC_API_KEY || '',
            // Practice calls only.
            ...(process.env.ORVALY_MCP_URL ? { ORVALY_MCP_URL: process.env.ORVALY_MCP_URL } : {}),
        };
        const child = spawn(process.execPath, ['-r', require.resolve('tsx/cjs', { paths: [ROOT] }), path.join(ROOT, 'apps/teams-bot/src/gate.ts')],
            { cwd: work, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        this.child = child;
        let rest = '';
        child.stdout!.on('data', (chunk: Buffer) => {
            const lines = (rest + chunk.toString('utf8')).split(/\r?\n/);
            rest = (lines.pop() ?? '').slice(-2000);
            for (const l of lines) { const safe = safeLine(l); if (safe) this.o.say(`[clarus] ${safe}`); }
        });
        child.stderr!.on('data', (chunk: Buffer) => {
            if (/error/i.test(chunk.toString('utf8'))) this.o.say('[clarus] reported an error (details withheld: they can contain meeting content)');
        });
        child.on('exit', (code, signal) => {
            if (this.child !== child) return;
            this.child = null;
            this.busy = false;
            try { this.o.vault.save(); } catch { this.o.say('[vault] could not save'); }
            if (this.stopping || !this.o.vault.unlocked()) return;
            this.o.say(`[clarus] stopped (${code ?? signal})`);
            this.crashes = code === 0 ? 0 : this.crashes + 1;
            setTimeout(() => this.start(), Math.min(30_000, 500 * 2 ** this.crashes));
        });
    }

    async stop() {
        this.stopping = true;
        const child = this.child;
        if (child) {
            await new Promise<void>((done) => {
                const force = setTimeout(() => { child.kill('SIGKILL'); }, 5000);
                child.once('exit', () => { clearTimeout(force); done(); });
                child.kill();
            });
        }
        this.child = null;
        this.busy = false;
    }

    async restart() { await this.stop(); this.start(); }

    /** Asks Clarus whether it has a meeting on. */
    async look() {
        if (!this.child) { this.busy = false; return; }
        try {
            const s = await (await fetch(`http://127.0.0.1:${this.o.port}/state`, { signal: AbortSignal.timeout(3000) })).json() as { briefed?: boolean };
            const now = s.briefed === true;
            if (now && !this.busy) this.o.onMeeting();
            this.busy = now;
        } catch { /* starting up, or finishing: leave it as it was */ }
    }
}
