/**
 * One account's private Clarus: its own lock, its own unlocked folder, its own
 * running copy of Clarus. Nothing in here can reach another account's.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Vault } from './vault';
import { Clarus, TOOLS, type Tool } from './clarus';
import type { StoredAuth } from '../../apps/teams-bot/src/connectors/orvaly/auth';

export type Note = { at: string, who: string, what: string };
type Settings = { team?: string, aiKey?: string, tools?: Tool[], use?: Tool, calls?: number, chat?: { day: string, count: number } };
const readJson = <T>(file: string, otherwise: T): T => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return otherwise; } };
export const isTool = (t: unknown): t is Tool => typeof t === 'string' && Object.hasOwn(TOOLS, t);

/** Calls anyone gets on our AI key before adding their own. */
export const FREE_CALLS = Number(process.env.FREE_CALLS ?? 5);
const FREE_QUESTIONS_A_DAY = 80;

export class Space {
    readonly vault: Vault;
    readonly clarus: Clarus;
    failedWhileLocked = 0;
    /** Someone is logging in this moment: not to be tidied away under them. */
    arriving = 0;

    constructor(readonly id: string, disk: string, memory: string, port: number, private readonly say: (line: string) => void) {
        this.vault = new Vault(path.join(disk, id), path.join(memory, id));
        this.clarus = new Clarus({
            vault: this.vault, memory: path.join(memory, id), port, tokenFile: this.file('orvaly.json'),
            tool: () => this.using(), aiKey: () => this.settings().aiKey, say, onMeeting: () => this.countCall(),
        });
    }

    private file(name: string) { return path.join(this.vault.memory, 'secrets', name); }
    keep(name: string, value: unknown) { fs.writeFileSync(this.file(name), JSON.stringify(value), { mode: 0o600 }); }
    has(name: string) { return fs.existsSync(this.file(name)); }
    drop(name: string) { fs.rmSync(this.file(name), { force: true }); }

    settings() { return readJson<Settings>(this.file('settings.json'), {}); }
    change(some: Partial<Settings>) { this.keep('settings.json', { ...this.settings(), ...some }); }
    orvaly() { return readJson<StoredAuth | null>(this.file('orvaly.json'), null); }

    /** What happened, for their own eyes (kept inside the lock). */
    notes() { return readJson<Note[]>(this.file('activity.json'), []); }
    note(who: string, what: string) {
        if (this.vault.unlocked()) this.keep('activity.json', [...this.notes(), { at: new Date().toISOString(), who, what }].slice(-500));
    }

    // ── where they meet ─────────────────────────────────────────────────
    tools(): Tool[] { return (this.settings().tools ?? []).filter(isTool); }
    /** Orvaly needs their sign-in first. (A practice call does not.) */
    usable(t: Tool) { return t !== 'orvaly' || Boolean(this.orvaly()?.refreshToken) || Boolean(process.env.ORVALY_MCP_URL); }
    /** The kind of meeting Clarus is ready for now. */
    using(): Tool | null {
        const can = this.tools().filter((t) => this.usable(t)), want = this.settings().use;
        return want && can.includes(want) ? want : can[0] ?? null;
    }

    // ── what the free start covers ──────────────────────────────────────
    callsLeft(): number { return Math.max(0, FREE_CALLS - (this.settings().calls ?? 0)); }
    private countCall() { if (!this.settings().aiKey) this.change({ calls: (this.settings().calls ?? 0) + 1 }); }
    /** Why Clarus cannot think for them right now, or ''. */
    held(asking: boolean): string {
        if (this.settings().aiKey) return '';
        if (!process.env.ANTHROPIC_API_KEY) return 'Clarus needs an AI key before it can start. Add one in Settings.';
        if (!this.callsLeft()) return `You've used your ${FREE_CALLS} free calls. Add your own AI key in Settings to keep going.`;
        if (!asking) return '';
        const day = new Date().toISOString().slice(0, 10), was = this.settings().chat;
        const count = was?.day === day ? was.count + 1 : 1;
        if (count > FREE_QUESTIONS_A_DAY) return "That's a lot of questions for one day. Try again tomorrow, or add your own AI key in Settings.";
        this.change({ chat: { day, count } });
        return '';
    }
}

/** Every account, found by email. Emails are read from the locked accounts' own files at the start. */
export class Spaces {
    private readonly byEmail = new Map<string, Space>();
    private readonly all = new Map<string, Space>();
    private readonly ports: number[];
    private readonly disk: string;

    constructor(disk: string, private readonly memory: string, firstPort: number, readonly mostAccounts: number, readonly mostOpen: number, private readonly say: (line: string) => void) {
        this.disk = path.join(disk, 'accounts');
        fs.rmSync(memory, { recursive: true, force: true }); // anything a crash left unlocked
        fs.mkdirSync(this.disk, { recursive: true, mode: 0o700 });
        this.ports = Array.from({ length: mostAccounts }, (_, i) => firstPort + i);
        for (const id of fs.readdirSync(this.disk)) {
            const s = this.add(id);
            if (!s.vault.exists()) { this.forget(s); fs.rmSync(path.join(this.disk, id), { recursive: true, force: true }); continue; } // a sign-up that never finished
            for (const p of s.vault.people()) this.byEmail.set(p.email, s);
        }
    }
    private add(id: string): Space {
        const s = new Space(id, this.disk, this.memory, this.ports.shift()!, this.say);
        this.all.set(id, s);
        return s;
    }
    private forget(s: Space) { this.all.delete(s.id); this.ports.push(s.clarus.port); }

    list() { return [...this.all.values()]; }
    size() { return this.all.size; }
    get(id: string) { return this.all.get(id); }
    find(email: string) { return this.byEmail.get(email.trim().toLowerCase()); }
    /** Room to open one more? One already open always has room. */
    room(s?: Space) { return Boolean(s?.vault.unlocked()) || this.list().filter((x) => x.vault.unlocked()).length < this.mostOpen; }
    knows(email: string, s: Space) { this.byEmail.set(email.toLowerCase(), s); }
    gone(email: string) { this.byEmail.delete(email.toLowerCase()); }

    async create(who: { name: string, email: string, password: string }) {
        const email = who.email.toLowerCase();
        if (this.byEmail.has(email) || this.all.size >= this.mostAccounts) return null;
        const s = this.add(crypto.randomUUID());
        this.byEmail.set(email, s); // taken from this moment: two sign-ups cannot race for it
        try { return { space: s, ...await s.vault.create(who) }; } catch (e) { this.byEmail.delete(email); this.forget(s); throw e; }
    }
    destroy(s: Space) {
        for (const p of s.vault.people()) this.gone(p.email);
        s.vault.destroy();
        fs.rmSync(path.join(this.disk, s.id), { recursive: true, force: true });
        this.forget(s);
    }
}
