/**
 * Orvaly as a meeting platform for Clarus - the same job the Teams
 * join/captions/chat procedures do, done through Orvaly's MCP tools.
 *
 *  - Finished lines go out through `onFinishedLine` in exactly the shape the
 *    Teams captions produce, so gate.ts feeds them to the SAME brain
 *    (Nudger, cockpit, record, ledger, clash checks).
 *  - `sendMessage` / `sendMessageReliably` mirror ChatProcedure, so every
 *    nudge, reason-ask, clash-ask and steer posts into the Orvaly call.
 *  - `run()` resolves when the call ends (or `stop()` is called).
 */
import { OrvalyClient } from './client';
import { parseTranscript, isCallEnded, isNotTranscribing, resultText, readSince, readAddressed, rawLineCount } from './parse';
import type { FinishedCaptionLine } from '../../procedures/captions-procedure';

export interface OrvalyMeetingOptions {
    client: OrvalyClient;
    onFinishedLine: (line: FinishedCaptionLine & { fromAgent?: boolean }) => void;
    /**
     * Orvaly's stitched "said to the agent" sentence. Use it for requests
     * like recap: the transcript may split "Clarus." from "can you recap"
     * across two lines, so neither line alone names Clarus AND the request.
     * NOT a transcript line - its words are already in the talk.
     */
    onAddressed?: (address: { id: string; by?: string; text: string }) => void;
    /** Extra args for the listen tool (the seat is added by the client). */
    listenArgs?: Record<string, unknown>;
    /**
     * How long each listen waits at Orvaly, in seconds (1-50). listen_call
     * returns the moment someone says the agent's name, but ORDINARY lines
     * only come back when the wait ends - so a long wait would leave the
     * cockpit up to that many seconds behind the room. Short keeps the board
     * live; a listen is cheap.
     */
    waitS?: number;
    /** ORVALY_DEBUG: print each raw listen reply (seat redacted) to see Orvaly's real format. */
    debug?: boolean;
    pollMs?: number;
    maxErrors?: number;
    sleep?: (ms: number) => Promise<void>;
    log?: (msg: string) => void;
}

export type OrvalyStatus = 'connecting' | 'listening' | 'not-transcribing' | 'ended' | 'stopped' | 'failed';

export class OrvalyMeeting {
    public status: OrvalyStatus = 'connecting';
    public stats = { polls: 0, lines: 0, said: 0, errors: 0 };
    private seen = new Set<string>();
    private stopped = false;
    private unreadWarnings = 0;
    /** An address can come back on more than one listen; act on it once. */
    private seenAddresses = new Set<string>();
    /** Everyone Orvaly has marked `from: "guest"` - outside the owner's business. */
    private guests = new Set<string>();

    /**
     * Whether a speaker is a guest. Only by what Orvaly has said so far: a
     * name never seen as a guest counts as team. An address carries only the
     * name, so this is how an ask gets matched to the asker's own lines.
     */
    isGuest(name: string | undefined) {
        if (!name) return false;
        const key = name.toLowerCase();
        if (this.guests.has(key)) return true;
        // An agent is outside the team unless its owner has spoken as team.
        // Checked when asked, not when first seen: on 7 Dec the founder's
        // agent spoke before the founder did.
        const owner = this.agentOwners.get(key);
        return Boolean(owner) && !this.team.has(owner!.toLowerCase());
    }
    /** Is this name one of the AI agents in the call? An address carries only its call name ("Boris"). */
    isAgent(name: string | undefined) {
        const key = (name ?? '').trim().toLowerCase();
        return Boolean(key) && [...this.agentOwners.keys()].some((k) => k === key || k.split('·')[0].trim() === key);
    }
    /** Each agent's owner (Orvaly's agent.owner), and the people Orvaly marks as the owner's own team. */
    private agentOwners = new Map<string, string>();
    private team = new Set<string>();
    /** Each speaker's latest Orvaly `line` id - the ask a document or Canvas step serves. */
    private lastLines = new Map<string, string>();
    lineOf(name: string | undefined) { return name ? this.lastLines.get(name.toLowerCase()) : undefined; }
    /** The client, for the call's documents and Canvas. */
    get client() { return this.o.client; }
    private sleep: (ms: number) => Promise<void>;
    private log: (msg: string) => void;

    constructor(private o: OrvalyMeetingOptions) {
        this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
        this.log = o.log ?? ((m) => console.log(`ORVALY >>> ${m}`));
    }

    /** Orvaly's own word for why the seat ended: call_ended, owner_left, removed, owner_unconfirmed... */
    endReason = '';
    stop() { this.stopped = true; if (this.status !== 'ended') this.status = 'stopped'; }

    async sendMessage(text: string) {
        await this.o.client.say(forTheRoom(text));
        this.stats.said++;
    }

    /**
     * Answer something a person asked: ahead of any waiting non-urgent post,
     * and threaded to Orvaly's address via reply_to when there is one.
     */
    async answer(text: string, addressId?: string) {
        await this.o.client.say(forTheRoom(text), addressId ? { reply_to: addressId } : {}, true);
        this.stats.said++;
    }

    async sendMessageReliably(text: string, attempts = 3): Promise<boolean> {
        for (let i = 0; i < attempts; i++) {
            try { await this.sendMessage(text); return true; } catch (e: any) {
                this.log(`say failed (attempt ${i + 1}): ${e?.message ?? e}`);
                await this.sleep(1500);
            }
        }
        return false;
    }

    /** Poll listen until the call ends, too many errors, or stop(). */
    async run(): Promise<OrvalyStatus> {
        let errors = 0;
        let warnedNotTranscribing = false;
        /** Orvaly's own marker for "only what is new" - threaded listen to listen. */
        let since: string | undefined;
        this.status = 'listening';
        while (!this.stopped) {
            try {
                const res = await this.o.client.listen({
                    wait_s: this.o.waitS ?? 5,
                    ...(since ? { since } : {}),
                    ...(this.o.listenArgs ?? {}),
                });
                this.stats.polls++;
                errors = 0;
                since = readSince(res) ?? since;
                const raw = resultText(res);
                if (this.o.debug) this.log(`raw listen #${this.stats.polls}: ${redactSeat(raw).slice(0, 800)}`);
                const chunks = parseTranscript(res);
                // Before the address: a guest whose first words ARE the ask
                // arrives in this same reply, and must already count as a guest.
                for (const c of chunks) {
                    if ((c.origin === 'guest' || c.origin === 'other') && c.speaker) this.guests.add(c.speaker.toLowerCase());
                    if (c.line && c.speaker) this.lastLines.set(c.speaker.toLowerCase(), c.line);
                }
                // A guest's agent is a guest too (7 Dec: the founder's agents Raz
                // and Evan came as from "agent", owner "Rasan", and counted as team).
                // `isGuest` decides; this only remembers who owns which agent.
                for (const c of chunks) {
                    if (!c.speaker) continue;
                    if (c.origin === 'agent' && c.agentOwner) this.agentOwners.set(c.speaker.toLowerCase(), c.agentOwner);
                    if (c.origin === 'owner' || c.origin === 'team' || c.origin === 'member') this.team.add(c.speaker.toLowerCase());
                }
                const address = readAddressed(res);
                if (address && !this.seenAddresses.has(address.id)) {
                    this.seenAddresses.add(address.id);
                    // Another agent naming Clarus is not a person asking it something
                    // (21 Dec: Boris introduced itself and Clarus answered as if asked).
                    if (!this.isAgent(address.by)) this.o.onAddressed?.(address);
                }
                if (isCallEnded(res)) {
                    this.status = 'ended';
                    this.endReason = /"end_reason"\s*:\s*"([^"]+)"/.exec(resultText(res))?.[1] ?? 'none given';
                    this.log(`Clarus's place in the call has ended (reason: ${this.endReason}).`);
                    break;
                }
                if (isNotTranscribing(res)) {
                    this.status = 'not-transcribing';
                    if (!warnedNotTranscribing) {
                        warnedNotTranscribing = true;
                        this.log('Transcription is not running - ask the host to press record > Start.');
                    }
                } else {
                    this.status = 'listening';
                    // Lines came back but none could be read: Clarus would be
                    // deaf while looking healthy. Say so, loudly, a few times.
                    if (!chunks.length && rawLineCount(res) > 0 && this.unreadWarnings < 3) {
                        this.unreadWarnings++;
                        this.log(`WARNING: Orvaly sent lines Clarus could not read - run with ORVALY_DEBUG=1 to see them. ${redactSeat(raw).slice(0, 300)}`);
                    }
                    for (const c of chunks) {
                        if (this.seen.has(c.id)) continue;
                        this.seen.add(c.id);
                        this.stats.lines++;
                        this.o.onFinishedLine({ speaker: c.speaker ?? 'Someone', text: c.text, ts: c.ts ?? new Date().toISOString(), ...(c.origin === 'agent' ? { fromAgent: true } : {}) });
                    }
                }
            } catch (e: any) {
                errors++;
                this.stats.errors++;
                this.log(`listen error ${errors}: ${e?.message ?? e}`);
                if (errors >= (this.o.maxErrors ?? 6)) { this.status = 'failed'; break; }
                await this.sleep(Math.min(30_000, 1000 * 2 ** errors));
                continue;
            }
            await this.sleep(this.o.pollMs ?? 2000);
        }
        return this.status;
    }
}

/**
 * Clarus's internal condition labels (c0, c1...) mean nothing to the room,
 * but leaked live: "On the open roadmap items (c2/c3)..." (6 Dec). Strip a
 * bracketed group of them from anything posted.
 */
export const forTheRoom = (text: string) =>
    text.replace(/\s*\(\s*c\d+(?:\s*(?:\/|,|&|and)\s*c\d+)*\s*\)/gi, '').replace(/\s{2,}/g, ' ');

/** The seat lets anyone holding it act as the agent - never print it. */
const redactSeat = (text: string) => text.replace(/("seat"\s*:\s*")[^"]+(")/g, '$1[seat]$2');

export { resultText };
