/**
 * Clarus online: one site, a private Clarus for everyone who signs up. See README.md.
 *
 * This is the only thing the internet can reach. It signs people up and in,
 * unlocks their account, runs their own copy of Clarus on a private address
 * inside the container, and passes through only the requests on ALLOWED - to
 * their copy and nobody else's. Meeting content never goes in its logs.
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { pretendToCheck, type Person } from './vault';
import { TOOLS, type Tool } from './clarus';
import { FREE_CALLS, isTool, Spaces, type Space } from './space';
import { page, bar, brand, STYLE, SCRIPT, LOOK, ICON } from './pages';
import { fetchMeetings, goodIcsLink } from '../../apps/teams-bot/src/lib/IcsCalendar';
import { authorizeUrl, exchangeCode, makePkce, registerClient, type StoredAuth } from '../../apps/teams-bot/src/connectors/orvaly/auth';

const PORT = Number(process.env.PORT || 4600);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const ORIGIN = new URL(PUBLIC_URL).origin;
const SECURE = PUBLIC_URL.startsWith('https://');
const DISK = process.env.VAULT_DIR || path.join(process.cwd(), 'vault');
// /dev/shm is memory, never disk. (On Windows, for trying it out only, the temp folder.)
const MEMORY = path.join(process.env.MEMORY_DIR || (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir()), `clarus-open-${PORT}`);
const COOKIE = SECURE ? '__Host-clarus' : 'clarus';
const IDLE_MS = 2 * 3600_000;
const LONGEST_MS = 12 * 3600_000;
/** 'closed' stops new sign-ups; invitations still work. */
const SIGNUPS = process.env.SIGNUPS !== 'closed';

const say = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const spaces = new Spaces(DISK, MEMORY, Number(process.env.INNER_PORT || PORT + 1), Number(process.env.MAX_ACCOUNTS || 200), Number(process.env.MAX_OPEN || 12), say);

// ── signed-in people ────────────────────────────────────────────────────
type Session = {
    space: Space, person: { id: string, name: string, email: string }, startedAt: number, seenAt: number,
    connect?: { state: string, verifier: string, auth: StoredAuth },
};
const sessions = new Map<string, Session>();
const digest = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const cookieOf = (req: http.IncomingMessage) => (req.headers.cookie ?? '').split(';').map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? '';
/** Two hours without a touch, or twelve in all. A running meeting only stretches the two. */
const expired = (s: Session) => Date.now() - s.startedAt > LONGEST_MS || (Date.now() - s.seenAt > IDLE_MS && !s.space.clarus.busy);
const sessionOf = (req: http.IncomingMessage): Session | null => {
    const key = digest(cookieOf(req));
    const s = sessions.get(key);
    if (!s) return null;
    if (expired(s)) { sessions.delete(key); return null; }
    s.seenAt = Date.now();
    return s;
};
const setCookie = (res: http.ServerResponse, value: string, seconds: number) =>
    // Lax, not Strict: coming back from Orvaly's own sign-in page has to keep you signed in.
    res.setHeader('set-cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${SECURE ? '; Secure' : ''}`);
const startSession = (res: http.ServerResponse, space: Space, person: Person) => {
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(digest(token), { space, person: { id: person.id, name: person.name, email: person.email }, startedAt: Date.now(), seenAt: Date.now() });
    setCookie(res, token, LONGEST_MS / 1000);
};
const endSessions = (match: (s: Session) => boolean) => { for (const [k, s] of sessions) if (match(s)) sessions.delete(k); };
const inUse = (space: Space) => space.clarus.busy || space.arriving > 0 || [...sessions.values()].some((s) => s.space === space);

// ── slowing down guessers ───────────────────────────────────────────────
const WINDOW_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const tries = new Map<string, number[]>();
const recent = (key: string, window = WINDOW_MS) => (tries.get(key) ?? []).filter((t) => Date.now() - t < window);
const tooMany = (key: string, limit: number, window = WINDOW_MS) => recent(key, window).length >= limit;
const tried = (key: string) => { tries.set(key, [...(tries.get(key) ?? []).slice(-50), Date.now()]); };
setInterval(() => { for (const k of tries.keys()) if (!recent(k, DAY_MS).length) tries.delete(k); }, 60_000).unref();
/** The host's proxy adds the real address last; anything before it can be made up by the visitor. */
const addressOf = (req: http.IncomingMessage) => String(req.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim() || req.socket.remoteAddress || '?';
// Checking a password takes memory on purpose: one at a time.
let queue: Promise<unknown> = Promise.resolve();
const inTurn = <T>(work: () => Promise<T>): Promise<T> => { const next = queue.then(work, work); queue = next.catch(() => undefined); return next; };

const lockUp = async (space: Space, why: string) => { await space.clarus.stop(); space.vault.lock(); say(`[vault] locked: ${why}`); };
setInterval(() => { for (const s of spaces.list()) { try { s.vault.save(); } catch { say('[vault] could not save'); } } }, 3000).unref();
let tidying = false;
setInterval(() => {
    if (tidying) return;
    tidying = true;
    void (async () => {
        endSessions(expired);
        await Promise.all(spaces.list().filter((s) => s.vault.unlocked()).map(async (s) => {
            await s.clarus.look();
            if (s.vault.unlocked() && !inUse(s)) await lockUp(s, 'nobody is signed in');
        }));
    })().finally(() => { tidying = false; });
}, 5000).unref();

// ── what may pass through to Clarus ─────────────────────────────────────
// Left out on purpose: /api/ledger and /ledger/token (reading the ledger with a
// token instead of a sign-in), and anything not listed.
const ALLOWED: Array<[string, RegExp]> = [
    ['GET', /^\/(?:state|history|ledger)?$/],
    ['GET', /^\/history\/[\w.-]+\.json$/],
    ['POST', /^\/history\/[\w.-]+\.json\/action$/],
    ['GET', /^\/ledger\/(?!token$)[\w-]+$/],
    ['POST', /^\/ledger\/(?:ask|resolve|dismiss-clash|ask-decider)$/],
    ['POST', /^\/(?:command|setup|brief-chat|brief-chat\/reset|conditions|rejoin|shutdown)$/],
    ['GET', /^\/calendar\/(?:status|meetings)$/],
    ['GET', /^\/business(?:\/upcoming)?$/],
    ['POST', /^\/business$/],
];
const dress = (html: string, me: Session) => brand(html)
    .replace('</head>', () => `<style>${LOOK}</style></head>`)
    .replace(/<body([^>]*)>/, (tag) => `${tag}${bar(me.space.tools().map((t) => [t, t === 'teams' ? 'Teams' : t === 'meet' ? 'Meet' : TOOLS[t]]), me.space.using(), me.space.settings().team || me.person.name)}`);
const pass = (me: Session, method: string, p: string, body: Buffer, res: http.ServerResponse) => {
    const port = me.space.clarus.port;
    const up = http.request({
        host: '127.0.0.1', port, method, path: p, // no cookies and no query: Clarus needs neither
        headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': body.length },
    }, (r) => {
        const parts: Buffer[] = [];
        r.on('data', (c: Buffer) => parts.push(c));
        r.on('end', () => {
            const out = Buffer.concat(parts);
            res.writeHead(r.statusCode ?? 502, { 'content-type': String(r.headers['content-type'] ?? 'application/json') });
            res.end(p === '/' ? dress(out.toString('utf8'), me) : out);
        });
    });
    up.setTimeout(90_000, () => up.destroy());
    up.on('error', () => {
        if (res.headersSent) return;
        if (p !== '/') { answer(res, 503, { ok: false, error: 'Clarus is starting. Try again in a moment.' }); return; }
        res.setHeader('refresh', '2');
        show(res, 'starting', 503);
    });
    up.end(body);
};

const answer = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
};
const show = (res: http.ServerResponse, name: Parameters<typeof page>[0], status = 200) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page(name));
};
const go = (res: http.ServerResponse, to: string) => { res.writeHead(303, { location: to }); res.end(); };
const readBody = (req: http.IncomingMessage, max = 256 * 1024): Promise<Buffer | null> => new Promise((ok) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > max) { ok(null); req.pause(); } else parts.push(c);
    });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', () => ok(null));
});

const EASY = 'That is too easy to guess. Leave out your name, your email and common words.';
const weakPassword = (p: string, name = '', email = ''): string => {
    if (p.length < 12) return 'Use at least 12 characters. Three or four random words works well.';
    if (p.length > 200) return 'That is too long.';
    const low = p.toLowerCase();
    const first = name.toLowerCase().split(' ')[0], mailbox = email.split('@')[0].toLowerCase();
    if (new Set(p).size < 6 || /^(?:password|qwerty|letmein|clarus|orvaly|1234)/.test(low)
        || (first.length > 2 && low.startsWith(first)) || (mailbox.length > 2 && low.includes(mailbox))) return EASY;
    return '';
};
type Who = { name: string, email: string, password: string };
const cleanWho = (b: Record<string, unknown>): { who?: Who, error?: string } => {
    const name = String(b.name ?? '').trim().slice(0, 60);
    const email = String(b.email ?? '').trim().toLowerCase().slice(0, 200);
    const password = String(b.password ?? '');
    if (!name) return { error: 'Enter your name.' };
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) return { error: 'Enter your email address.' };
    const weak = weakPassword(password, name, email);
    return weak ? { error: weak } : { who: { name, email, password } };
};
const FULL = 'Clarus is at its limit right now. Try again in a few minutes.';
const TAKEN = "That email can't be used for a new account. If it's yours, log in instead.";

/** Signing up, logging in, recovering, or arriving from an invitation. */
const letIn = async (p: string, b: Record<string, unknown>, from: string, res: http.ServerResponse) => {
    const text = (k: string, max = 200) => String(b[k] ?? '').slice(0, max);
    const about = `account:${text('email').trim().toLowerCase()}`;
    if (tooMany(`from:${from}`, 10) || tooMany(about, 20)) { answer(res, 429, { ok: false, error: 'Too many tries. Wait 15 minutes.' }); return; }
    const no = (status: number, error: string) => answer(res, status, { ok: false, error });
    const wrong = (error: string, space?: Space) => {
        tried(`from:${from}`); tried(about);
        if (space?.vault.unlocked()) space.note('Someone', 'tried to get in and failed'); else if (space) space.failedWhileLocked++;
        no(401, error);
    };
    const arrived = (space: Space, person: Person, what: string) => {
        if (space.failedWhileLocked) { space.note('Someone', `tried to get in and failed (${space.failedWhileLocked} times)`); space.failedWhileLocked = 0; }
        space.note(person.name, what);
        startSession(res, space, person);
        space.clarus.belongTo(person.name.split(' ')[0]);
        say('[vault] unlocked');
    };
    /** Opening an account takes a moment: it must not be tidied away before the session exists. */
    const opening = async <T>(space: Space, work: () => Promise<T>): Promise<T> => {
        space.arriving++;
        try { return await inTurn(work); } finally { setImmediate(() => { space.arriving--; }); }
    };

    if (p === '/account/signup') {
        if (!SIGNUPS) { no(403, 'New accounts are closed right now.'); return; }
        const c = cleanWho(b);
        if (!c.who) { no(400, c.error!); return; }
        // One office is fine; a script making hundreds is not.
        if (tooMany(`signup:${from}`, 5, DAY_MS)) { no(429, 'Too many new accounts from here today. Try again tomorrow.'); return; }
        if (spaces.find(c.who.email)) { tried(`from:${from}`); no(409, TAKEN); return; }
        if (spaces.size() >= spaces.mostAccounts || !spaces.room()) { no(503, FULL); return; }
        tried(`signup:${from}`);
        const made = await inTurn(async () => {
            const m = await spaces.create(c.who!);
            if (m) { m.space.change({ team: text('team', 60).trim() || undefined }); arrived(m.space, m.person, 'created this Clarus'); }
            return m;
        });
        if (!made) { no(409, TAKEN); return; }
        answer(res, 200, { ok: true, recovery: made.recovery });
        return;
    }
    if (p === '/account/login') {
        const space = spaces.find(text('email'));
        const noMatch = "That email and password don't match.";
        if (!space) { await inTurn(() => pretendToCheck(text('password'))); wrong(noMatch); return; }
        if (!spaces.room(space)) { no(503, FULL); return; }
        const person = await opening(space, () => space.vault.signIn(text('email'), text('password')));
        if (!person) { wrong(noMatch, space); return; }
        arrived(space, person, 'logged in');
    } else if (p === '/account/recover') {
        const weak = weakPassword(String(b.password ?? ''), '', text('email'));
        if (weak) { no(400, weak); return; }
        const space = spaces.find(text('email'));
        const noMatch = "That email and recovery code don't match.";
        if (!space) { await inTurn(() => pretendToCheck(text('code'))); wrong(noMatch); return; }
        if (!spaces.room(space)) { no(503, FULL); return; }
        const person = await opening(space, () => space.vault.recover(text('email'), text('code'), String(b.password)));
        if (!person) { wrong(noMatch, space); return; }
        endSessions((s) => s.person.id === person.id);
        arrived(space, person, 'used the recovery code to set a new password');
    } else {
        const c = cleanWho(b);
        if (!c.who) { no(400, c.error!); return; }
        const [id, ...rest] = text('invite', 400).split('.');
        const space = spaces.get(id);
        const dead = 'This invitation has been used or cancelled, or has expired.';
        if (!space) { wrong(dead); return; }
        if (spaces.find(c.who.email)) { tried(`from:${from}`); no(409, TAKEN); return; }
        if (!spaces.room(space)) { no(503, FULL); return; }
        const person = await opening(space, () => space.vault.accept(rest.join('.'), c.who!));
        if (person === 'taken') { no(409, TAKEN); return; }
        if (!person) { wrong(dead, space); return; }
        spaces.knows(person.email, space);
        arrived(space, person, 'joined from an invitation');
    }
    answer(res, 200, { ok: true });
};

/** The buttons on the settings page. */
const change = async (what: string, b: Record<string, unknown>, me: Session, req: http.IncomingMessage, res: http.ServerResponse) => {
    const { space } = me, { vault, clarus } = space;
    const no = (status: number, error: string) => answer(res, status, { ok: false, error });
    const inMeeting = () => { if (clarus.busy) no(409, 'Clarus is in a meeting. Do this when it has finished.'); return clarus.busy; };
    // Anything serious asks for the password again: an unlocked laptop is not enough.
    const proven = async () => {
        const key = `again:${me.person.id}`;
        if (tooMany(key, 8)) { no(429, 'Too many tries. Wait 15 minutes.'); return false; }
        if (await inTurn(() => vault.checkPassword(me.person.id, String(b.password ?? '').slice(0, 200)))) return true;
        tried(key);
        no(401, 'That is not your password.');
        return false;
    };
    const did = (words: string) => space.note(me.person.name, words);

    switch (what) {
        case 'logout':
            did('logged out');
            sessions.delete(digest(cookieOf(req)));
            setCookie(res, '', 0);
            if (!inUse(space)) await lockUp(space, 'logged out');
            break;
        case 'team':
            space.change({ team: String(b.team ?? '').trim().slice(0, 60) || undefined });
            did('changed the team name');
            break;
        case 'password': {
            const weak = weakPassword(String(b.next ?? ''), me.person.name, me.person.email);
            if (weak) { no(400, weak); return; }
            if (!await proven()) return;
            await inTurn(() => vault.changePassword(me.person.id, String(b.password), String(b.next)));
            endSessions((s) => s.person.id === me.person.id && s !== me);
            did('changed their password');
            break;
        }
        case 'invite': {
            const name = String(b.name ?? '').trim().slice(0, 60);
            if (!name) { no(400, 'Who is it for?'); return; }
            if (!await proven()) return;
            // The secret goes after the #, so it never reaches a server log on the way.
            const link = `${PUBLIC_URL}/join#${space.id}.${await inTurn(() => vault.invite(name))}`;
            did(`invited ${name}`);
            answer(res, 200, { ok: true, link });
            return;
        }
        case 'invite-cancel':
            vault.cancelInvite(String(b.id ?? ''));
            did('cancelled an invitation');
            break;
        case 'remove': {
            if (!await proven()) return;
            const id = String(b.id ?? '');
            const who = vault.people().find((x) => x.id === id);
            if (!who || !vault.remove(id)) { no(409, 'The last person cannot be removed.'); return; }
            spaces.gone(who.email);
            endSessions((s) => s.person.id === id);
            did(`removed ${who.name}`);
            break;
        }
        case 'ai-key': {
            if (inMeeting()) return;
            const key = String(b.key ?? '').trim();
            if (key && !/^sk-ant-[\w-]{20,}$/.test(key)) { no(400, 'That does not look like an Anthropic key.'); return; }
            space.change({ aiKey: key || undefined });
            did(key ? 'added their own AI key' : 'removed their AI key');
            void clarus.restart();
            break;
        }
        case 'tools': {
            if (inMeeting()) return;
            const chosen = (Object.keys(TOOLS) as Tool[]).filter((t) => b[t]);
            if (!chosen.length) { no(400, 'Pick at least one.'); return; }
            const before = space.using();
            space.change({ tools: chosen });
            did(`chose ${chosen.map((t) => TOOLS[t]).join(' and ')}`);
            if (space.using() !== before) void clarus.restart();
            answer(res, 200, { ok: true, next: chosen.every((t) => space.usable(t)) ? '' : '/orvaly/connect' });
            return;
        }
        case 'use': {
            if (inMeeting()) return;
            if (!isTool(b.id) || !space.tools().includes(b.id)) { no(400, 'Add it in Settings first.'); return; }
            if (!space.usable(b.id)) { answer(res, 200, { ok: true, next: '/settings#start' }); return; }
            space.change({ use: b.id });
            await clarus.restart();
            break;
        }
        case 'calendar': {
            const link = goodIcsLink(String(b.link ?? '').slice(0, 2000));
            if (!link) { no(400, 'Paste the private iCal link from Google Calendar or Outlook. It starts with https://calendar.google.com or https://outlook.'); return; }
            const meetings = await fetchMeetings(link).catch(() => null);
            if (!meetings) { no(400, "That link didn't open a calendar. Copy it again: in Google it's the secret address in iCal format."); return; }
            space.keep('ics.json', { url: link });
            did('connected a calendar');
            answer(res, 200, { ok: true, count: meetings.length });
            return;
        }
        case 'calendar-remove':
            space.drop('ics.json');
            did('disconnected their calendar');
            break;
        case 'orvaly-disconnect':
            if (inMeeting()) return;
            space.drop('orvaly.json');
            did('disconnected Orvaly');
            void clarus.restart();
            break;
        case 'delete':
            if (inMeeting()) return;
            if (String(b.confirm ?? '').trim().toLowerCase() !== 'delete everything') { no(400, 'Type the words: delete everything'); return; }
            if (!await proven()) return;
            endSessions((s) => s.space === space);
            await clarus.stop();
            spaces.destroy(space);
            setCookie(res, '', 0);
            say('[vault] an account was deleted by its owner');
            break;
        default:
            no(404, 'not found');
            return;
    }
    answer(res, 200, { ok: true });
};

const PAGES_OUT: Record<string, 'signup' | 'login' | 'recover' | 'join'> = { '/signup': 'signup', '/login': 'login', '/recover': 'recover', '/join': 'join' };
const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', PUBLIC_URL);
    const p = url.pathname, method = req.method ?? 'GET';
    const headers: Record<string, string> = {
        'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store',
        'permissions-policy': 'camera=(), geolocation=(), microphone=(self)',
        // Our own pages run only our script file. The board (at /) carries its script inside
        // the page, but still cannot send anything to another website.
        'content-security-policy': `default-src 'none'; script-src 'self'${p === '/' ? " 'unsafe-inline'" : ''}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
        ...(SECURE ? { 'strict-transport-security': 'max-age=31536000' } : {}),
    };
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);

    const file = (type: string, body: string) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' }); res.end(body); };
    if (method === 'GET' && p === '/health') { answer(res, 200, { ok: true }); return; }
    if (method === 'GET' && p === '/app.css') { file('text/css; charset=utf-8', STYLE); return; }
    if (method === 'GET' && p === '/app.js') { file('text/javascript; charset=utf-8', SCRIPT); return; }
    if (method === 'GET' && p === '/favicon.svg') { file('image/svg+xml', ICON); return; }
    if (method === 'GET' && p === '/privacy') { show(res, 'privacy'); return; }
    if (method !== 'GET' && method !== 'POST') { answer(res, 405, { ok: false, error: 'not allowed' }); return; }
    // Another website cannot press buttons here on someone's behalf.
    if (method === 'POST' && req.headers.origin !== ORIGIN) { answer(res, 403, { ok: false, error: 'This request did not come from this site.' }); return; }

    const me = sessionOf(req);
    if (method === 'GET' && !me) {
        if (Object.hasOwn(PAGES_OUT, p)) show(res, p === '/signup' && !SIGNUPS ? 'closed' : PAGES_OUT[p]);
        // Been here before, and it ran out: log in. Otherwise this is the front door.
        else if (p === '/') go(res, cookieOf(req) ? '/login' : '/signup');
        else if (/^\/(?:start$|settings$|orvaly\/|export$)/.test(p)) go(res, '/login');
        else answer(res, 401, { ok: false, error: 'Log in first.' });
        return;
    }
    const raw = method === 'POST' ? await readBody(req) : Buffer.alloc(0);
    if (!raw) { res.setHeader('connection', 'close'); answer(res, 413, { ok: false, error: 'Too large.' }); return; }
    let b: Record<string, unknown> = {};
    try { const j = JSON.parse(raw.toString('utf8')); if (j && typeof j === 'object') b = j; } catch { /* empty or not JSON */ }

    if (!me) {
        if (/^\/account\/(?:signup|login|recover|join)$/.test(p)) await letIn(p, b, addressOf(req), res);
        else answer(res, 401, { ok: false, error: 'Log in first.' });
        return;
    }
    const { space } = me;

    if (method === 'POST' && p.startsWith('/account/')) { await change(p.slice(9), b, me, req, res); return; }
    if (method === 'GET') {
        if (Object.hasOwn(PAGES_OUT, p)) { go(res, '/'); return; }
        if (p === '/start') { show(res, 'start'); return; }
        if (p === '/settings') { show(res, 'settings'); return; }
        if (p === '/account') {
            const s = space.settings();
            answer(res, 200, {
                ok: true, me: me.person, team: s.team ?? '', people: space.vault.people(), invites: space.vault.invites(), orvaly: Boolean(space.orvaly()?.refreshToken), tools: space.tools(), calendar: space.has('ics.json'),
                aiKey: s.aiKey ? `ending ${s.aiKey.slice(-4)}` : '', sharedKey: Boolean(process.env.ANTHROPIC_API_KEY), callsLeft: space.callsLeft(), freeCalls: FREE_CALLS,
                busy: space.clarus.busy, activity: space.notes().slice(-60).reverse(),
            });
            return;
        }
        if (p === '/export') {
            space.note(me.person.name, 'downloaded everything');
            res.setHeader('content-disposition', 'attachment; filename="clarus-export.json"');
            answer(res, 200, space.vault.export());
            return;
        }
        if (p === '/orvaly/connect') {
            const redirectUri = `${PUBLIC_URL}/orvaly/callback`;
            const had = space.orvaly();
            const clientId = had?.clientId && had.redirectUri === redirectUri ? had.clientId : await registerClient(redirectUri);
            const k = makePkce();
            me.connect = { state: k.state, verifier: k.verifier, auth: { clientId, redirectUri } };
            go(res, authorizeUrl(clientId, k.challenge, k.state, redirectUri));
            return;
        }
        if (p === '/orvaly/callback') {
            const c = me.connect;
            delete me.connect; // one use
            const code = url.searchParams.get('code');
            const ours = c && code && digest(url.searchParams.get('state') ?? '') === digest(c.state);
            const auth = ours ? await exchangeCode(c.auth, code, c.verifier).catch(() => null) : null;
            if (!auth?.accessToken) { go(res, '/settings#orvaly-failed'); return; }
            space.keep('orvaly.json', auth);
            space.note(me.person.name, 'connected Orvaly');
            if (!space.clarus.busy && space.using() === 'orvaly') void space.clarus.restart();
            go(res, '/settings#orvaly-connected');
            return;
        }
    }

    // ── Clarus's own screens ──
    if (p === '/' && !space.tools().length) { go(res, '/start'); return; }
    if (p === '/' && !space.using()) { go(res, '/settings#start'); return; }
    if (!ALLOWED.some(([m, re]) => m === method && re.test(p))) { answer(res, 404, { ok: false, error: 'not found' }); return; }
    if (method === 'POST' && ['/setup', '/brief-chat', '/ledger/ask'].includes(p)) {
        const why = space.held(p !== '/setup');
        if (why && p === '/brief-chat') { answer(res, 200, { reply: why, propose: null, showList: false, meetings: [], briefed: false }); return; }
        if (why) { answer(res, 402, { ok: false, error: why }); return; }
    }
    pass(me, method, p, raw, res);
};

const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
        say('[server] a request failed'); // no details: they could hold meeting content
        if (!res.headersSent) answer(res, 500, { ok: false, error: 'Something went wrong. Try again.' });
    });
});
server.requestTimeout = 30_000;
server.listen(PORT, () => say(`[server] Clarus is up at ${PUBLIC_URL} (${spaces.size()} accounts, sign-ups ${SIGNUPS ? 'open' : 'closed'}, shared AI key ${process.env.ANTHROPIC_API_KEY ? 'set' : 'NOT set'})`));

let leaving = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
        if (leaving) return;
        leaving = true;
        void Promise.all(spaces.list().filter((s) => s.vault.unlocked()).map((s) => lockUp(s, 'the server is stopping'))).finally(() => process.exit(0));
    });
}
