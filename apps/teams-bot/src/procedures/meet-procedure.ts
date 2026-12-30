/**
 * Clarus in a Google Meet call: joins from the web page as a guest under its own
 * name, waits to be let in, reads the live captions and posts in the chat.
 *
 * It never signs in and never pretends to be a person. If Google or the host
 * says no, that is the answer: it says so on the board and stops.
 *
 * Meet's class names change often, so everything here goes by the labels a
 * screen reader would use, in English (the browser asks for the English page).
 */
import type { Page } from 'playwright';
import type { FinishedCaptionLine } from './captions-procedure';

export const MEET_NAME = 'Clarus (AI agent)';

/** What the page says when Clarus is not getting in, and what to tell the owner. */
const REFUSALS: Array<[RegExp, string]> = [
    [/you can.?t join this (?:video )?call/i, 'Google Meet would not let Clarus ask to join. Check the link is right. If it is, this call does not accept guests who are not signed in to Google.'],
    [/(?:denied your request|request to join was denied|not allowed to join)/i, 'Someone in the call said no to Clarus.'],
    [/no one responded|didn.?t respond to your request/i, 'Nobody let Clarus in. Send it again and press Admit.'],
    [/check your meeting code|invalid video call name|meeting code (?:has )?expired/i, 'Google Meet does not recognise that link. Copy it again from the invite.'],
    [/you.?ve been removed|removed from the meeting/i, 'Clarus was removed from the call.'],
    [/sign in to (?:join|continue)|you need to be signed in/i, 'This call only lets in people signed in to Google, so Clarus cannot join it.'],
];
const OVER = /you.?ve left the (?:meeting|call)|you left the (?:meeting|call)|the (?:meeting|call) has ended|return(?:ing)? to home screen/i;
const LOBBY = /asking to (?:be let in|join)|when someone (?:lets you in|admits you)|let you in soon|wait until a meeting host/i;

export class MeetCall {
    constructor(private readonly page: Page) {}

    private words() { return this.page.locator('body').innerText({ timeout: 2000 }).catch(() => ''); }
    private async press(name: RegExp, wait = 1500): Promise<boolean> {
        const button = this.page.getByRole('button', { name }).first();
        try { await button.waitFor({ state: 'visible', timeout: wait }); await button.click({ timeout: 3000 }); return true; } catch { return false; }
    }

    /** Opens the link and asks to join. Returns why not, or ''. */
    public async askToJoin(link: string): Promise<string> {
        const url = new URL(link);
        url.searchParams.set('hl', 'en');
        await this.page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: 45_000 });
        const name = this.page.getByRole('textbox', { name: /your name/i }).first();
        for (let i = 0; i < 40; i++) {
            if (await name.isVisible().catch(() => false)) break;
            const no = await this.refused();
            if (no) return no;
            await this.press(/^continue without microphone and camera$/i, 300);
            await this.page.waitForTimeout(700);
        }
        if (!await name.isVisible().catch(() => false)) return (await this.refused()) || 'Google Meet did not show the page for joining as a guest.';
        await this.press(/^continue without microphone and camera$/i, 500);
        await this.press(/^got it$/i, 300);
        await name.fill(MEET_NAME);
        // Each of these is only there while the thing is still on.
        await this.press(/^turn off microphone/i, 700);
        await this.press(/^turn off camera/i, 700);
        if (!await this.press(/^(?:ask to join|join now|join anyway)$/i, 10_000)) return 'Google Meet did not offer a way to ask to join.';
        return '';
    }

    public async refused(): Promise<string> {
        const text = await this.words();
        return REFUSALS.find(([re]) => re.test(text))?.[1] ?? '';
    }

    public async where(): Promise<'lobby' | 'in-meeting' | 'over' | 'unknown'> {
        const text = await this.words();
        if (OVER.test(text)) return 'over';
        if (LOBBY.test(text)) return 'lobby';
        return await this.page.getByRole('button', { name: /^leave call/i }).first().isVisible().catch(() => false) ? 'in-meeting' : 'unknown';
    }

    /** Closes the tips Meet shows first, which can sit on top of the buttons. */
    public async settleIn() {
        for (let i = 0; i < 4; i++) if (!await this.press(/^(?:got it|dismiss|close dialog)$/i, 600)) break;
    }

    // ── captions ────────────────────────────────────────────────────────
    private reader: CaptionReader | null = null;
    public async readCaptions(onLine: (line: FinishedCaptionLine) => void) {
        const region = this.page.getByRole('region', { name: /captions/i }).first();
        if (!await region.isVisible().catch(() => false)) {
            if (!await this.press(/^turn on captions/i, 4000)) {
                await this.page.keyboard.press('c'); // Meet's own shortcut
            }
        }
        await region.waitFor({ state: 'attached', timeout: 15_000 });
        this.reader = new CaptionReader(onLine);
        await this.page.exposeFunction('clarusCaption', (id: string, speaker: string, text: string) => this.reader?.seen(id, speaker, text));
        // A string, not a function: the TypeScript runner rewrites functions with helpers the page does not have.
        await this.page.evaluate(`(() => {
            let next = 1;
            const skip = (n) => { for (let e = n.parentElement; e; e = e.parentElement) { if (e.matches('button,[role=button],i,svg,style,script')) return true; if (e.matches('[role=region]')) return false; } return false; };
            setInterval(() => {
                const region = [...document.querySelectorAll('[role=region]')].find((r) => /captions/i.test(r.getAttribute('aria-label') || ''));
                if (!region) return;
                // One picture per person speaking. Their block is the biggest box holding only that picture.
                for (const img of region.querySelectorAll('img')) {
                    let row = img;
                    while (row.parentElement && row.parentElement !== region && row.parentElement.querySelectorAll('img').length === 1) row = row.parentElement;
                    if (!img.dataset.clarus) img.dataset.clarus = String(next++);
                    const walk = document.createTreeWalker(row, NodeFilter.SHOW_TEXT), bits = [];
                    while (walk.nextNode()) { const t = walk.currentNode.textContent.trim(); if (t && !skip(walk.currentNode)) bits.push(t); }
                    if (bits.length > 1) window.clarusCaption(img.dataset.clarus, bits[0], bits.slice(1).join(' '));
                }
            }, 400);
        })()`);
    }
    public stop() { this.reader?.stop(); }

    // ── chat ────────────────────────────────────────────────────────────
    private queue: Promise<unknown> = Promise.resolve();
    private box() { return this.page.getByRole('textbox', { name: /send a message/i }).first(); }
    private async post(text: string): Promise<boolean> {
        if (!await this.box().isVisible().catch(() => false)) {
            await this.press(/^chat with everyone/i, 4000);
            await this.box().waitFor({ state: 'visible', timeout: 6000 });
        }
        for (const part of inParts(text)) {
            await this.box().fill(part);
            await this.box().press('Enter');
            await this.page.waitForTimeout(500);
            if ((await this.box().inputValue().catch(() => '')).trim()) return false; // still sitting there: not sent
        }
        return true;
    }
    public sendMessage(text: string): Promise<void> { return this.sendMessageReliably(text, 2).then(() => undefined); }
    public sendMessageReliably(text: string, attempts = 3): Promise<boolean> {
        const work = async () => {
            for (let i = 0; i < attempts; i++) {
                try { if (await this.post(text)) return true; } catch { /* try again */ }
                await this.page.waitForTimeout(1200);
            }
            return false;
        };
        const next = this.queue.then(work, work); // one message at a time
        this.queue = next.catch(() => undefined);
        return next;
    }
}

/** Meet cuts chat messages off at 500 characters. */
export const inParts = (text: string, most = 480): string[] => {
    const parts: string[] = [];
    let rest = text.trim();
    while (rest.length > most) {
        const cut = Math.max(rest.lastIndexOf('\n', most), rest.lastIndexOf('. ', most) + 1, 0) || rest.lastIndexOf(' ', most);
        const at = cut > 0 ? cut : most;
        parts.push(rest.slice(0, at).trim());
        rest = rest.slice(at).trim();
    }
    return rest ? [...parts, rest] : parts;
};

const plain = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/**
 * Meet keeps ONE growing block of text for as long as someone talks, and tidies
 * the words as it goes. This passes on only what is new, a finished piece at a time.
 */
export class CaptionReader {
    private readonly rows = new Map<string, { speaker: string, text: string, said: string[], changedAt: number }>();
    private readonly timer: NodeJS.Timeout;
    constructor(private readonly onLine: (line: FinishedCaptionLine) => void, private readonly quietMs = 1500) {
        this.timer = setInterval(() => this.sweep(), 300);
    }
    stop() { clearInterval(this.timer); this.sweep(true); }

    seen(id: string, speaker: string, text: string) {
        if (/^you$/i.test(speaker.trim())) return; // Clarus itself
        const row = this.rows.get(id);
        if (!row) {
            // Someone else started: whatever was being said is finished.
            for (const r of this.rows.values()) this.pass(r);
            this.rows.set(id, { speaker: speaker.trim(), text, said: [], changedAt: Date.now() });
        } else if (row.text !== text) { row.text = text; row.changedAt = Date.now(); }
    }
    private sweep(all = false) {
        for (const r of this.rows.values()) {
            const quiet = all || Date.now() - r.changedAt >= this.quietMs;
            // Someone talking without a pause: pass on whole sentences every so often.
            if (quiet) this.pass(r); else if (this.fresh(r).join(' ').length > 280) this.pass(r, true);
        }
    }
    /** The words in the block that have not been passed on. */
    private fresh(r: { text: string, said: string[] }): string[] {
        const words = r.text.split(/\s+/).filter(Boolean);
        if (!r.said.length) return words;
        // Usually the start is unchanged. If Meet reworded it or dropped the
        // beginning, find the last few words passed on and carry on after them.
        for (let n = Math.min(4, r.said.length); n > 0; n--) {
            const tail = r.said.slice(-n).map(plain).join('|');
            for (let i = words.length - n; i >= 0; i--) if (words.slice(i, i + n).map(plain).join('|') === tail) return words.slice(i + n);
        }
        return words.slice(r.said.length);
    }
    private pass(r: { speaker: string, text: string, said: string[] }, sentencesOnly = false) {
        let words = this.fresh(r);
        if (sentencesOnly) {
            let end = words.length - 1;
            while (end >= 0 && !/[.?!]$/.test(words[end])) end--;
            words = words.slice(0, end + 1);
        }
        if (!words.some((w) => plain(w))) return;
        r.said = [...r.said, ...words];
        this.onLine({ speaker: r.speaker, text: words.join(' '), ts: new Date().toISOString() });
    }
}
