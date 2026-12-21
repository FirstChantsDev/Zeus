/**
 * One customer's own Clarus, online. See README.md.
 *
 * This is the only thing the internet can reach. It signs people in, unlocks
 * their vault, runs Clarus on a private address inside the container, and passes
 * through only the requests on ALLOWED. Meeting content never goes in its logs.
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { Vault, type Person } from './vault';
import { Clarus, TOOLS, type Tool } from './clarus';
import { page, bar, STYLE, SCRIPT, LOOK } from './pages';
import { authorizeUrl, exchangeCode, makePkce, registerClient, type StoredAuth } from '../../apps/teams-bot/src/connectors/orvaly/auth';

const PORT = Number(process.env.PORT || 4600);
const INNER = Number(process.env.INNER_PORT || PORT + 1);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const ORIGIN = new URL(PUBLIC_URL).origin;
const SECURE = PUBLIC_URL.startsWith('https://');
const SETUP_CODE = process.env.SETUP_CODE || '';
const DISK = process.env.VAULT_DIR || path.join(process.cwd(), 'vault');
// /dev/shm is memory, never disk. (On Windows, for trying it out only, the temp folder.)
const MEMORY = path.join(process.env.MEMORY_DIR || (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir()), `clarus-open-${PORT}`);
const COOKIE = SECURE ? '__Host-clarus' : 'clarus';
const IDLE_MS = 2 * 3600_000;
const LONGEST_MS = 12 * 3600_000;

const vault = new Vault(DISK, MEMORY);
const say = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const readJson = <T>(file: string, otherwise: T): T => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return otherwise; } };
const inVault = (name: string) => path.join(MEMORY, 'secrets', name);
const keep = (name: string, value: unknown) => fs.writeFileSync(inVault(name), JSON.stringify(value), { mode: 0o600 });

// ── what happened, for the customer's own eyes (kept inside the vault) ──
type Note = { at: string, who: string, what: string };
const notes = () => readJson<Note[]>(inVault('activity.json'), []);
const note = (who: string, what: string) => {
    if (vault.unlocked()) keep('activity.json', [...notes(), { at: new Date().toISOString(), who, what }].slice(-500));
};
let failedWhileLocked = 0;

const settings = () => readJson<{ aiKey?: string, tools?: Tool[], use?: Tool }>(inVault('settings.json'), {});
const orvaly = () => readJson<StoredAuth | null>(inVault('orvaly.json'), null);

// ── where they meet ─────────────────────────────────────────────────────
const isTool = (t: unknown): t is Tool => typeof t === 'string' && Object.hasOwn(TOOLS, t);
const tools = (): Tool[] => (settings().tools ?? []).filter(isTool);
/** Orvaly needs their sign-in first. (A practice call does not.) */
const usable = (t: Tool) => t !== 'orvaly' || Boolean(orvaly()?.refreshToken) || Boolean(process.env.ORVALY_MCP_URL);
/** The kind of meeting Clarus is ready for now. */
const using = (): Tool | null => {
    const can = tools().filter(usable), want = settings().use;
    return want && can.includes(want) ? want : can[0] ?? null;
};

const clarus = new Clarus({ vault, memory: MEMORY, port: INNER, tokenFile: inVault('orvaly.json'), tool: using, aiKey: () => settings().aiKey, say });

// ── signed-in people ────────────────────────────────────────────────────
type Session = {
    person: { id: string, name: string, email: string }, startedAt: number, seenAt: number,
    connect?: { state: string, verifier: string, auth: StoredAuth },
};
const sessions = new Map<string, Session>();
const digest = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const cookieOf = (req: http.IncomingMessage) => (req.headers.cookie ?? '').split(';').map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? '';
/** Two hours without a touch, or twelve in all. A running meeting only stretches the two. */
const expired = (s: Session) => Date.now() - s.startedAt > LONGEST_MS || (Date.now() - s.seenAt > IDLE_MS && !clarus.busy);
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
const startSession = (res: http.ServerResponse, person: Person) => {
    const token = crypto.randomBytes(32).toString('base64url');
    sessions.set(digest(token), { person: { id: person.id, name: person.name, email: person.email }, startedAt: Date.now(), seenAt: Date.now() });
    setCookie(res, token, LONGEST_MS / 1000);
};
const endSessions = (match: (s: Session) => boolean) => { for (const [k, s] of sessions) if (match(s)) sessions.delete(k); };

// ── slowing down guessers ───────────────────────────────────────────────
const WINDOW_MS = 15 * 60_000;
const tries = new Map<string, number[]>();
const recent = (key: string) => (tries.get(key) ?? []).filter((t) => Date.now() - t < WINDOW_MS);
const tooMany = (key: string, limit: number) => recent(key).length >= limit;
const failed = (key: string) => { tries.set(key, [...recent(key), Date.now()]); };
setInterval(() => { for (const k of tries.keys()) if (!recent(k).length) tries.delete(k); }, 60_000).unref();
/** The host's proxy adds the real address last; anything before it can be made up by the visitor. */
const addressOf = (req: http.IncomingMessage) => String(req.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim() || req.socket.remoteAddress || '?';
// Checking a password takes memory on purpose: one at a time.
let queue: Promise<unknown> = Promise.resolve();
const inTurn = <T>(work: () => Promise<T>): Promise<T> => { const next = queue.then(work, work); queue = next.catch(() => undefined); return next; };

const lockUp = async (why: string) => { await clarus.stop(); vault.lock(); say(`[vault] locked: ${why}`); };
setInterval(() => { try { vault.save(); } catch { say('[vault] could not save'); } }, 3000).unref();
let tidying = false;
setInterval(() => {
    if (tidying) return;
    tidying = true;
    void (async () => {
        await clarus.look();
        endSessions(expired);
        if (vault.unlocked() && !sessions.size && !clarus.busy) await lockUp('nobody is signed in');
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
const dress = (html: string) => html
    .replace('</head>', () => `<style>${LOOK}</style></head>`)
    .replace(/<body([^>]*)>/, (tag) => `${tag}${bar(tools().map((t) => [t, t === 'teams' ? 'Teams' : TOOLS[t]]), using())}`);
const pass = (method: string, p: string, body: Buffer, res: http.ServerResponse) => {
    const up = http.request({
        host: '127.0.0.1', port: INNER, method, path: p, // no cookies and no query: Clarus needs neither
        headers: { host: `127.0.0.1:${INNER}`, 'content-type': 'application/json', 'content-length': body.length },
    }, (r) => {
        const parts: Buffer[] = [];
        r.on('data', (c: Buffer) => parts.push(c));
        r.on('end', () => {
            const out = Buffer.concat(parts);
            res.writeHead(r.statusCode ?? 502, { 'content-type': String(r.headers['content-type'] ?? 'application/json') });
            res.end(p === '/' ? dress(out.toString('utf8')) : out);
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

/** Setting up, signing in, recovering, or arriving from an invitation. */
const letIn = async (p: string, b: Record<string, unknown>, from: string, res: http.ServerResponse) => {
    const about = `account:${String(b.email ?? '').trim().toLowerCase().slice(0, 200)}`;
    if (tooMany(`from:${from}`, 10) || tooMany(about, 20)) { answer(res, 429, { ok: false, error: 'Too many tries. Wait 15 minutes.' }); return; }
    const wrong = (error: string) => {
        failed(`from:${from}`); failed(about);
        if (vault.unlocked()) note('Someone', 'tried to get in and failed'); else failedWhileLocked++;
        answer(res, 401, { ok: false, error });
    };
    const arrived = (person: Person, what: string) => {
        if (failedWhileLocked) { note('Someone', `tried to get in and failed (${failedWhileLocked} times)`); failedWhileLocked = 0; }
        note(person.name, what);
        startSession(res, person);
        clarus.belongTo(person.name.split(' ')[0]);
        say('[vault] unlocked');
    };
    const text = (k: string, max = 200) => String(b[k] ?? '').slice(0, max);

    if (p === '/w/api/setup') {
        const dead = 'This setup link has been used or is not valid.';
        const code = text('code');
        if (vault.exists() || SETUP_CODE.length < 20 || vault.setupCodeUsed(code) || digest(code) !== digest(SETUP_CODE)) { wrong(dead); return; }
        const c = cleanWho(b);
        if (!c.who) { answer(res, 400, { ok: false, error: c.error }); return; }
        const made = await inTurn(() => vault.create(c.who!, code)).catch(() => null);
        if (!made) { wrong(dead); return; }
        arrived(made.person, 'set up this Clarus');
        answer(res, 200, { ok: true, recovery: made.recovery });
        return;
    }
    const noMatch = 'That email and password do not match.';
    if (!vault.exists()) { wrong(noMatch); return; }
    if (p === '/w/api/signin') {
        const person = await inTurn(() => vault.signIn(text('email'), text('password')));
        if (!person) { wrong(noMatch); return; }
        arrived(person, 'signed in');
    } else if (p === '/w/api/recover') {
        const weak = weakPassword(String(b.password ?? ''), '', text('email'));
        if (weak) { answer(res, 400, { ok: false, error: weak }); return; }
        const person = await inTurn(() => vault.recover(text('email'), text('code'), String(b.password)));
        if (!person) { wrong('That email and recovery code do not match.'); return; }
        endSessions((s) => s.person.id === person.id);
        arrived(person, 'used the recovery code to set a new password');
    } else {
        const c = cleanWho(b);
        if (!c.who) { answer(res, 400, { ok: false, error: c.error }); return; }
        const person = await inTurn(() => vault.accept(text('invite', 300), c.who!));
        if (person === 'taken') { answer(res, 409, { ok: false, error: 'That email already has a sign-in here.' }); return; }
        if (!person) { wrong('This invitation has been used or cancelled, or has expired.'); return; }
        arrived(person, 'joined from an invitation');
    }
    answer(res, 200, { ok: true });
};

/** The buttons on the settings page. */
const change = async (what: string, b: Record<string, unknown>, me: Session, req: http.IncomingMessage, res: http.ServerResponse) => {
    const no = (status: number, error: string) => answer(res, status, { ok: false, error });
    const inMeeting = () => { if (clarus.busy) no(409, 'Clarus is in a meeting. Do this when it has finished.'); return clarus.busy; };
    // Anything serious asks for the password again: an unlocked laptop is not enough.
    const proven = async () => {
        const key = `again:${me.person.id}`;
        if (tooMany(key, 8)) { no(429, 'Too many tries. Wait 15 minutes.'); return false; }
        if (await inTurn(() => vault.checkPassword(me.person.id, String(b.password ?? '').slice(0, 200)))) return true;
        failed(key);
        no(401, 'That is not your password.');
        return false;
    };
    const did = (words: string) => note(me.person.name, words);

    switch (what) {
        case 'signout':
            did('signed out');
            sessions.delete(digest(cookieOf(req)));
            setCookie(res, '', 0);
            if (!sessions.size && !clarus.busy) await lockUp('signed out');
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
            const link = `${PUBLIC_URL}/w/join#${await inTurn(() => vault.invite(name))}`;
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
            const who = vault.people().find((x) => x.id === id)?.name ?? 'someone';
            if (!vault.remove(id)) { no(409, 'The last person cannot be removed.'); return; }
            endSessions((s) => s.person.id === id);
            did(`removed ${who}`);
            break;
        }
        case 'ai-key': {
            if (inMeeting()) return;
            const key = String(b.key ?? '').trim();
            if (key && !/^sk-ant-[\w-]{20,}$/.test(key)) { no(400, 'That does not look like an Anthropic key.'); return; }
            keep('settings.json', { ...settings(), aiKey: key || undefined });
            did(key ? 'added their own AI key' : 'removed their AI key');
            void clarus.restart();
            break;
        }
        case 'tools': {
            if (inMeeting()) return;
            const chosen = (Object.keys(TOOLS) as Tool[]).filter((t) => b[t]);
            if (!chosen.length) { no(400, 'Pick at least one.'); return; }
            const before = using();
            keep('settings.json', { ...settings(), tools: chosen });
            did(`chose ${chosen.map((t) => TOOLS[t]).join(' and ')}`);
            if (using() !== before) void clarus.restart();
            answer(res, 200, { ok: true, next: chosen.every(usable) ? '' : '/w/orvaly/connect' });
            return;
        }
        case 'use': {
            if (inMeeting()) return;
            if (!isTool(b.id) || !tools().includes(b.id)) { no(400, 'Add it in Settings first.'); return; }
            if (!usable(b.id)) { answer(res, 200, { ok: true, next: '/w/settings#start' }); return; }
            keep('settings.json', { ...settings(), use: b.id });
            await clarus.restart();
            break;
        }
        case 'orvaly-disconnect':
            if (inMeeting()) return;
            fs.rmSync(inVault('orvaly.json'), { force: true });
            did('disconnected Orvaly');
            void clarus.restart();
            break;
        case 'delete':
            if (inMeeting()) return;
            if (String(b.confirm ?? '').trim().toLowerCase() !== 'delete everything') { no(400, 'Type the words: delete everything'); return; }
            if (!await proven()) return;
            await clarus.stop();
            vault.destroy();
            sessions.clear();
            setCookie(res, '', 0);
            say('[vault] deleted by the customer');
            break;
        default:
            no(404, 'not found');
            return;
    }
    answer(res, 200, { ok: true });
};

const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', PUBLIC_URL);
    const p = url.pathname, method = req.method ?? 'GET';
    const own = p.startsWith('/w/');
    const headers: Record<string, string> = {
        'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store',
        'permissions-policy': 'camera=(), geolocation=(), microphone=(self)',
        // Our own pages run only our script file. The board carries its script inside the
        // page, but still cannot send anything to another website.
        'content-security-policy': `default-src 'none'; script-src 'self'${own ? '' : " 'unsafe-inline'"}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
        ...(SECURE ? { 'strict-transport-security': 'max-age=31536000' } : {}),
    };
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);

    if (p === '/w/health') { answer(res, 200, { ok: true }); return; }
    if (method === 'GET' && p === '/w/app.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); res.end(STYLE); return; }
    if (method === 'GET' && p === '/w/app.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); res.end(SCRIPT); return; }
    if (method !== 'GET' && method !== 'POST') { answer(res, 405, { ok: false, error: 'not allowed' }); return; }
    // Another website cannot press buttons here on someone's behalf.
    if (method === 'POST' && req.headers.origin !== ORIGIN) { answer(res, 403, { ok: false, error: 'This request did not come from this site.' }); return; }

    const me = sessionOf(req);
    if (method === 'GET' && !me) {
        if (p === '/w/setup' && !vault.exists()) show(res, 'setup');
        else if (p === '/w/join') show(res, 'join');
        else if (p === '/w/recover' && vault.exists()) show(res, 'recover');
        else if (p === '/w/signin') show(res, vault.exists() ? 'signin' : 'closed');
        else if (p === '/' || own) go(res, '/w/signin');
        else answer(res, 401, { ok: false, error: 'Sign in first.' });
        return;
    }
    const raw = method === 'POST' ? await readBody(req) : Buffer.alloc(0);
    if (!raw) { res.setHeader('connection', 'close'); answer(res, 413, { ok: false, error: 'Too large.' }); return; }
    let b: Record<string, unknown> = {};
    try { const j = JSON.parse(raw.toString('utf8')); if (j && typeof j === 'object') b = j; } catch { /* empty or not JSON */ }

    if (!me) {
        if (/^\/w\/api\/(?:setup|signin|recover|join)$/.test(p)) await letIn(p, b, addressOf(req), res);
        else answer(res, 401, { ok: false, error: 'Sign in first.' });
        return;
    }

    if (method === 'POST' && p.startsWith('/w/api/')) { await change(p.slice(7), b, me, req, res); return; }
    if (method === 'GET' && own) {
        if (/^\/w\/(?:setup|join|signin|recover)$/.test(p)) { go(res, '/'); return; }
        if (p === '/w/meetings') { show(res, 'meetings'); return; }
        if (p === '/w/settings') { show(res, 'settings'); return; }
        if (p === '/w/api/me') {
            const key = settings().aiKey;
            answer(res, 200, {
                ok: true, me: me.person, people: vault.people(), invites: vault.invites(), orvaly: Boolean(orvaly()?.refreshToken), tools: tools(),
                aiKey: key ? `ending ${key.slice(-4)}` : '', busy: clarus.busy, activity: notes().slice(-60).reverse(),
            });
            return;
        }
        if (p === '/w/export') {
            note(me.person.name, 'downloaded everything');
            res.setHeader('content-disposition', 'attachment; filename="clarus-export.json"');
            answer(res, 200, vault.export());
            return;
        }
        if (p === '/w/orvaly/connect') {
            const redirectUri = `${PUBLIC_URL}/w/orvaly/callback`;
            const had = orvaly();
            const clientId = had?.clientId && had.redirectUri === redirectUri ? had.clientId : await registerClient(redirectUri);
            const k = makePkce();
            me.connect = { state: k.state, verifier: k.verifier, auth: { clientId, redirectUri } };
            go(res, authorizeUrl(clientId, k.challenge, k.state, redirectUri));
            return;
        }
        if (p === '/w/orvaly/callback') {
            const c = me.connect;
            delete me.connect; // one use
            const code = url.searchParams.get('code');
            const ours = c && code && digest(url.searchParams.get('state') ?? '') === digest(c.state);
            const auth = ours ? await exchangeCode(c.auth, code, c.verifier).catch(() => null) : null;
            if (!auth?.accessToken) { go(res, '/w/settings#orvaly-failed'); return; }
            keep('orvaly.json', auth);
            note(me.person.name, 'connected Orvaly');
            if (!clarus.busy && using() === 'orvaly') void clarus.restart();
            go(res, '/w/settings#orvaly-connected');
            return;
        }
    }
    if (own) { answer(res, 404, { ok: false, error: 'not found' }); return; }

    // ── Clarus's own screens ──
    if (p === '/' && !tools().length) { go(res, '/w/meetings'); return; }
    if (p === '/' && !using()) { go(res, '/w/settings#start'); return; }
    if (!ALLOWED.some(([m, re]) => m === method && re.test(p))) { answer(res, 404, { ok: false, error: 'not found' }); return; }
    pass(method, p, raw, res);
};

const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
        say('[server] a request failed'); // no details: they could hold meeting content
        if (!res.headersSent) answer(res, 500, { ok: false, error: 'Something went wrong. Try again.' });
    });
});
server.requestTimeout = 30_000;
server.listen(PORT, () => {
    say(`[server] Clarus is up at ${PUBLIC_URL} (${vault.exists() ? 'locked' : 'waiting to be set up'})`);
    if (!vault.exists() && SETUP_CODE.length < 20) say('[server] SETUP_CODE is missing or too short, so nobody can set this up yet');
});

let leaving = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
        if (leaving) return;
        leaving = true;
        void lockUp('the server is stopping').finally(() => process.exit(0));
    });
}
