/**
 * One site, two accounts. Tries to get at one account's meetings from outside,
 * from the other account, from the server's disk and from its logs.
 *   node -r tsx/cjs deploy/workspace/test.ts
 * Needs no AI key and calls nobody. Add --call (with ANTHROPIC_API_KEY set) to
 * also run a practice call through it and check nothing said in it leaks.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { safeLine } from './clarus';
import { startRehearsal } from '../../apps/teams-bot/src/orvaly-rehearsal';

const ROOT = path.resolve(__dirname, '../..');
const withCall = process.argv.includes('--call');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clarus-ws-test-'));
const SECRET_WORDS = ['Meridian', 'purple-giraffe-budget'];
let bad = 0, good = 0;
const check = (what: string, ok: boolean, detail = '') => { if (ok) good++; else bad++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : ` ${detail}`}`); };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (test: () => boolean | Promise<boolean>, seconds: number) => { for (let i = 0; i < seconds * 4; i++) { if (await test()) return true; await wait(250); } return false; };

const PORT = 4610, disk = path.join(tmp, 'disk'), memory = path.join(tmp, 'memory');
const site = { child: undefined as ChildProcess | undefined, log: '' };
const start = async (extra: NodeJS.ProcessEnv = {}) => {
    fs.mkdirSync(memory, { recursive: true });
    site.child = spawn(process.execPath, ['-r', 'tsx/cjs', 'deploy/workspace/server.ts'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), PUBLIC_URL: `http://localhost:${PORT}`, VAULT_DIR: disk, MEMORY_DIR: memory, MAX_ACCOUNTS: '4', ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || 'not-a-real-key', ORVALY_MCP_URL: 'http://localhost:4499/mcp', ...extra } });
    site.child.stdout!.on('data', (d) => { site.log += d; });
    site.child.stderr!.on('data', (d) => { site.log += d; });
    await until(async () => { try { return (await fetch(`http://localhost:${PORT}/health`)).ok; } catch { return false; } }, 20);
};
process.once('exit', () => site.child?.kill());
const stop = async () => { const p = site.child!; p.kill(); await until(() => p.exitCode !== null || p.signalCode !== null, 10); };

type Ask = { cookie?: string, origin?: string | null, method?: string, headers?: Record<string, string> };
const ask = async (p: string, body?: unknown, o: Ask = {}) => {
    const origin = o.origin === undefined ? `http://localhost:${PORT}` : o.origin;
    const r = await fetch(`http://localhost:${PORT}${p}`, {
        method: o.method ?? (body === undefined ? 'GET' : 'POST'), redirect: 'manual',
        headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}), ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await r.text();
    let json: any = {}; try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: r.status, text, json, cookie: (r.headers.get('set-cookie') ?? '').split(';')[0], setCookie: r.headers.get('set-cookie') ?? '', to: r.headers.get('location') ?? '', headers: r.headers };
};
const allBytes = (dir: string): string => fs.readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? allBytes(path.join(dir, e.name)) : fs.readFileSync(path.join(dir, e.name), 'latin1'))).join('\n');

(async () => {
    await start();
    const PW = 'copper lantern river', PW2 = 'violet harbour nine';
    const from = (ip: string) => ({ headers: { 'x-forwarded-for': ip } });

    console.log('\n# Signing up');
    check('a visitor lands on sign up', (await ask('/')).to === '/signup');
    check('nobody can log in without an account', (await ask('/account/login', { email: 'r@x.com', password: PW })).status === 401);
    check('a short password is refused', (await ask('/account/signup', { name: 'Rasan', email: 'r@x.com', password: 'short' })).status === 400);
    check('a password with your name in it is refused', (await ask('/account/signup', { name: 'Rasan', email: 'r@x.com', password: 'rasan1234567' })).status === 400);
    const [r1, c1] = await Promise.all([
        ask('/account/signup', { name: 'Rasan C', email: 'R@x.com', team: '<b>Orvaly</b>', password: PW }, from('1.1.1.1')),
        ask('/account/signup', { name: 'Calvin M', email: 'c@x.com', password: PW2 }, from('2.2.2.2')),
    ]);
    check('two people can sign up at once', r1.json.ok === true && c1.json.ok === true, r1.text + c1.text);
    check('a recovery code is given once', /^[0-9a-f]{5}(-[0-9a-f]{5}){7}$/.test(r1.json.recovery ?? ''), r1.json.recovery);
    check('an email cannot be signed up twice', (await ask('/account/signup', { name: 'Eve', email: 'r@X.com', password: PW }, from('3.3.3.3'))).status === 409);
    const race = await Promise.all([1, 2, 3].map(() => ask('/account/signup', { name: 'Race', email: 'race@x.com', password: PW }, from('3.3.3.4'))));
    check('three sign-ups racing for one email make one account', race.filter((x) => x.json.ok).length === 1, race.map((x) => x.status).join());
    const raced = race.find((x) => x.json.ok)!;
    check('the sign-in cookie is hidden from scripts', /HttpOnly/.test(r1.setCookie) && /SameSite=Lax/.test(r1.setCookie));
    const ids = fs.readdirSync(path.join(disk, 'accounts'));
    const idOf = (email: string) => ids.find((d) => fs.readFileSync(path.join(disk, 'accounts', d, 'vault.json'), 'utf8').includes(`"${email}"`))!;
    const rasanId = idOf('r@x.com'), calvinId = idOf('c@x.com');
    check('each account is kept apart', Boolean(rasanId && calvinId) && rasanId !== calvinId && ids.length === 3);

    console.log('\n# Choosing where you meet');
    const as = { cookie: r1.cookie };
    const now = async () => (await ask('/state', undefined, as)).json.platform;
    const becomes = (what: string) => until(async () => await now() === what, 30);
    check('the first thing after signing in is choosing where you meet', (await ask('/', undefined, as)).to === '/start');
    check('pages that need a login send you to it', (await ask('/settings')).to === '/login');
    check('choosing nothing is refused', (await ask('/account/tools', {}, as)).status === 400);
    check('something Clarus cannot join is refused', (await ask('/account/tools', { zoom: 'on' }, as)).status === 400);
    check('choosing needs a sign-in', (await ask('/account/tools', { teams: 'on' })).status === 401);
    await ask('/account/tools', { teams: 'on' }, as);
    check('with only Teams, Clarus is ready for Teams', await becomes('teams'));
    check('and there is nothing to switch', !(await ask('/', undefined, as)).text.includes('data-use="'));
    check('Orvaly cannot be used until it is added', (await ask('/account/use', { id: 'orvaly' }, as)).status === 400);
    for (const link of ['http://127.0.0.1:4611/?teams.microsoft.com', 'https://teams.microsoft.com.evil.example/x', 'file:///etc/passwd?teams.']) {
        check(`the browser will not open ${link}`, (await ask('/setup', { meetingName: 'x', conditions: ['y'], meetingUrl: link }, as)).status === 400);
    }
    await ask('/account/tools', { meet: 'on' }, as);
    check('with only Google Meet, Clarus is ready for Meet', await becomes('meet'));
    for (const link of ['https://teams.microsoft.com/l/meetup-join/x', 'https://meet.google.com.evil.example/abc-defg-hij', 'https://meet.google.com/', 'http://meet.google.com/abc-defg-hij']) {
        check(`Meet will not open ${link}`, (await ask('/setup', { meetingName: 'x', conditions: ['y'], meetingUrl: link }, as)).status === 400);
    }
    await ask('/account/tools', { teams: 'on', orvaly: 'on' }, as);
    await becomes('teams');
    check('with both, the board has a switch', (await ask('/', undefined, as)).text.includes('data-use="orvaly"'));
    await ask('/account/use', { id: 'orvaly' }, as);
    check('switching gets Clarus ready for Orvaly', await becomes('orvaly'));
    check('a team name cannot carry code onto the page', !(await ask('/', undefined, as)).text.includes('<b>Orvaly</b>'));
    await ask('/account/tools', { teams: 'on' }, { cookie: c1.cookie });
    await ask('/account/delete', { confirm: 'delete everything', password: PW }, { cookie: raced.cookie });
    check('deleting one account leaves the others', fs.readdirSync(path.join(disk, 'accounts')).length === 2 && (await ask('/account', undefined, as)).json.ok === true);

    console.log('\n# Meetings to protect');
    const opened = path.join(memory, 'clarus-open-4610', rasanId);
    fs.writeFileSync(path.join(opened, 'records', '2026-12-20T10-00-00-000Z-abc12345.json'), JSON.stringify({ v: 1, id: 'abc12345', meetingName: SECRET_WORDS[1], endedAt: '2026-12-20T10:00:00.000Z', conditions: [{ id: 'c0', label: 'Vendor', status: 'closed', note: SECRET_WORDS[0] }], events: [] }));
    await wait(4000);
    await until(async () => (await ask('/state', undefined, { cookie: r1.cookie })).status === 200, 30);
    const list = await ask('/history', undefined, { cookie: r1.cookie });
    check('Rasan sees their own meetings', list.text.includes(SECRET_WORDS[1]), `${list.status} ${list.text.slice(0, 200)}`);

    console.log('\n# From outside, not signed in');
    for (const p of ['/state', '/history', '/ledger', '/history/2026-12-20T10-00-00-000Z-abc12345.json', '/export', '/account', '/api/ledger', '/calendar/status', '/business', '/business/upcoming']) {
        const a = await ask(p);
        check(`${p} gives nothing away`, [303, 401].includes(a.status) && !SECRET_WORDS.some((w) => a.text.includes(w)), String(a.status));
    }
    check('the board sends you to sign in', (await ask('/', undefined, { cookie: 'clarus=old' })).to === '/login');
    check('asking the ledger needs a sign-in', (await ask('/ledger/ask', { question: 'vendor?' })).status === 401);

    console.log('\n# From another account on the same site');
    const other = { cookie: c1.cookie };
    await until(async () => (await ask('/state', undefined, other)).status === 200, 30);
    for (const p of ['/history', '/ledger', '/business', '/export', '/account', '/state', '/history/2026-12-20T10-00-00-000Z-abc12345.json']) {
        const a = await ask(p, undefined, other);
        check(`${p} shows Calvin nothing of Rasan's`, !SECRET_WORDS.some((w) => a.text.includes(w)) && !/r@x\.com|Rasan/.test(a.text), a.text.slice(0, 160));
    }
    for (const p of [`/history/..%2f..%2f${rasanId}%2frecords%2f2026-12-20T10-00-00-000Z-abc12345.json`, `/history/%2e%2e/%2e%2e/${rasanId}/secrets/settings.json`]) {
        check('Calvin cannot climb into the next folder', (await ask(p, undefined, other)).status === 404);
    }
    check("Calvin's password does not open Rasan's", (await ask('/account/login', { email: 'r@x.com', password: PW2 })).status === 401);
    check("Rasan cannot see Calvin's either", !/c@x\.com|Calvin/.test((await ask('/account', undefined, as)).text + (await ask('/history', undefined, as)).text));
    const vaults = fs.readdirSync(path.join(disk, 'accounts')).map((d) => JSON.parse(fs.readFileSync(path.join(disk, 'accounts', d, 'vault.json'), 'utf8')));
    check('every account is locked with its own key', new Set(vaults.map((v) => v.recovery.data)).size === vaults.length);
    const mix = path.join(disk, 'accounts', calvinId, 'data.locked'), own = fs.readFileSync(mix);
    await ask('/account/logout', {}, other);
    fs.copyFileSync(path.join(disk, 'accounts', rasanId, 'data.locked'), mix);
    const swapped = await ask('/account/login', { email: 'c@x.com', password: PW2 }, from('2.2.2.3'));
    check("Rasan's locked file put in Calvin's account does not open", !swapped.json.ok && !swapped.text.includes(SECRET_WORDS[1]), swapped.text);
    fs.writeFileSync(mix, own);
    const c2 = await ask('/account/login', { email: 'c@x.com', password: PW2 }, from('2.2.2.4'));
    check('and Calvin is fine afterwards', c2.json.ok === true, c2.text);

    console.log('\n# From another website, or a crafted request');
    check('another website cannot press buttons', (await ask('/account/logout', {}, { cookie: r1.cookie, origin: 'https://evil.example' })).status === 403);
    check('someone logged out cannot press buttons', (await ask('/account/invite', { name: 'x' })).status === 401);
    check('a request with no origin is refused', (await ask('/shutdown', {}, { cookie: r1.cookie, origin: null })).status === 403);
    for (const p of ['/api/ledger', '/ledger/token', '/calendar/auth', '/auth/callback', '/history/..%2f..%2fsecrets%2forvaly.json', '/history/%2e%2e/secrets/settings.json', '/nothing']) {
        const a = await ask(p, undefined, { cookie: r1.cookie });
        check(`${p} is not reachable even signed in`, a.status === 404 && !/refreshToken|aiKey/.test(a.text), String(a.status));
    }
    check('a huge request is refused', (await ask('/brief-chat', 'x'.repeat(300_000), { cookie: r1.cookie }).catch(() => ({ status: 413 }))).status === 413);
    const board = await ask('/', undefined, { cookie: r1.cookie });
    check('pages cannot send data to other websites', /connect-src 'self'/.test(board.headers.get('content-security-policy') ?? '') && /frame-ancestors 'none'/.test(board.headers.get('content-security-policy') ?? ''));
    let direct = 'open'; const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (lan) { try { await fetch(`http://${lan}:4611/state`, { signal: AbortSignal.timeout(2000) }); } catch { direct = 'closed'; } check('Clarus itself cannot be reached around the front door', direct === 'closed'); }

    console.log("\n# From the server's disk and logs, as whoever hosts it");
    const bytes = allBytes(path.join(disk, 'accounts', rasanId));
    check('no meeting is readable on disk', !SECRET_WORDS.some((w) => bytes.includes(w) || bytes.includes(Buffer.from(w).toString('base64').slice(0, -3))));
    check('no password or recovery code is on disk', !bytes.includes(PW) && !bytes.includes(r1.json.recovery));
    check('nothing from a meeting is in the logs', !SECRET_WORDS.some((w) => site.log.includes(w)), site.log.slice(-300));
    const spoken = ['CAPTION >>> Calvin: the purple-giraffe-budget is 50k', 'ADDRESSED >>> Rasan: Clarus, ORVALY >>> connected?', 'CONDITION CLOSED >>> Vendor - Meridian', 'NUDGE >>> (c1) who signs?', '  ⤷ Rasan: "BRIEFED >>> secret"', 'LEDGER >>> "purple"', 'BRIEFED >>> "purple-giraffe-budget" (30 min)', 'DROPPED >>> purple-giraffe-budget'];
    check('lines with what people said never reach the logs', spoken.every((l) => !/purple|Meridian|Calvin|Rasan|50k|secret|signs/.test(safeLine(l) ?? '')), spoken.map(safeLine).join('|'));

    console.log('\n# Inviting and removing people');
    check('an invitation needs your password again', (await ask('/account/invite', { name: 'Sam', password: 'wrong' }, { cookie: r1.cookie })).status === 401);
    const inv = await ask('/account/invite', { name: 'Sam', password: PW }, { cookie: r1.cookie });
    const token = String(inv.json.link ?? '').split('#')[1];
    check('an invitation works', (await ask('/account/join', { invite: token, name: 'Sam', email: 'sam@x.com', password: 'orchard minute glacier' })).json.ok === true, inv.text);
    check('an invitation works only once', (await ask('/account/join', { invite: token, name: 'Eve', email: 'eve@x.com', password: 'orchard minute glacier' })).status === 401);
    const sam = await ask('/account/login', { email: 'sam@x.com', password: 'orchard minute glacier' });
    check('the new person sees the meetings', (await ask('/history', undefined, { cookie: sam.cookie })).status !== 401);
    const people = (await ask('/account', undefined, { cookie: r1.cookie })).json.people as Array<{ id: string, name: string }>;
    await ask('/account/remove', { id: people.find((x) => x.name === 'Sam')!.id, password: PW }, { cookie: r1.cookie });
    check('a removed person is out at once', (await ask('/history', undefined, { cookie: sam.cookie })).status === 401);
    check('a removed person cannot sign back in', (await ask('/account/login', { email: 'sam@x.com', password: 'orchard minute glacier' })).status === 401);

    console.log('\n# Locking, restarting, recovering');
    await ask('/account/logout', {}, { cookie: r1.cookie });
    await until(() => !fs.existsSync(opened), 10);
    check('signing out wipes the readable copy', !fs.existsSync(opened));
    check('the old sign-in is dead', (await ask('/history', undefined, { cookie: r1.cookie })).status === 401);
    await stop(); await start();
    check('a restart leaves it locked', !fs.existsSync(path.join(opened, 'records')) && (await ask('/history', undefined, { cookie: r1.cookie })).status === 401);
    const back = await ask('/account/recover', { email: 'r@x.com', code: r1.json.recovery, password: 'marble compass eleven' });
    check('the recovery code gets Rasan back in', back.json.ok === true, back.text);
    check('the old password stops working', (await ask('/account/login', { email: 'r@x.com', password: PW })).status === 401);
    const all = await ask('/export', undefined, { cookie: back.cookie });
    const c3 = await ask('/account/login', { email: 'c@x.com', password: PW2 }, from('2.2.2.5'));
    check('and so did Calvin\'s account', c3.json.ok === true, c3.text);
    check('their meetings survived all that', all.text.includes(SECRET_WORDS[1]));
    check('a download has no sign-ins in it', !/refreshToken|aiKey|secrets\//.test(all.text));
    const locked = path.join(path.join(disk, 'accounts', rasanId), 'data.locked'); const was = fs.readFileSync(locked, 'utf8');
    await stop();
    const t = JSON.parse(was); t.data = (t.data[0] === 'A' ? 'B' : 'A') + t.data.slice(1); fs.writeFileSync(locked, JSON.stringify(t)); await start();
    check('a tampered file is refused, not half-opened', (await ask('/account/login', { email: 'r@x.com', password: 'marble compass eleven' })).status !== 200);
    await stop(); fs.writeFileSync(locked, was); await start();

    console.log('\n# Too many');
    for (const [n, ip] of [['d', '5.5.5.1'], ['e', '5.5.5.2']]) await ask('/account/signup', { name: 'Pat', email: `${n}@x.com`, password: PW }, from(ip));
    check('the site stops taking accounts at its limit', (await ask('/account/signup', { name: 'Pat', email: 'f@x.com', password: PW }, from('5.5.5.3'))).status === 503);

    console.log('\n# Guessing');
    let last = 0; for (let i = 0; i < 11; i++) last = (await ask('/account/login', { email: `g${i}@x.com`, password: 'guess guess guess' }, { headers: { 'x-forwarded-for': `6.6.6.${i}, 9.9.9.9` } })).status;
    check('guessing is stopped after 10 tries, even with a faked address', last === 429, String(last));
    const mine = await ask('/account/login', { email: 'r@x.com', password: 'marble compass eleven' }, { headers: { 'x-forwarded-for': '7.7.7.7' } });
    check('Rasan can still get in from elsewhere', mine.json.ok === true, mine.text);

    if (withCall) {
        console.log('\n# A practice call');
        const said: string[] = [];
        const script: Array<[string, string, 'guest'?]> = [['Rasan', 'Morning all.'], ['Rasan', "For the vendor, let's go with Meridian at the purple-giraffe-budget."], ['Sam', 'Agreed, Meridian it is.', 'guest'], ['Rasan', 'Clarus, recap.'], ['Rasan', 'Thanks everyone.']];
        const call = await startRehearsal({ port: 4499, gapMs: 7000, endAfter: true, script, log: (m) => said.push(m) });
        await until(async () => (await ask('/state', undefined, { cookie: mine.cookie })).json.briefed === false, 30);
        const brief = await ask('/brief-chat', { text: 'Vendor call with Sam, 30 minutes. We need to decide which vendor we use.' }, { cookie: mine.cookie });
        check('briefing by chat never asks for a link', brief.status === 200 && !/link|teams/i.test(brief.json.reply ?? ''), brief.text.slice(0, 200));
        const set = await ask('/setup', { meetingName: 'Vendor call', lengthMinutes: 30, conditions: ['Which vendor we use'] }, { cookie: mine.cookie });
        check('briefed without naming an owner', set.json.ok === true, set.text);
        await until(() => /in the lobby|could not/.test(site.log), 20);
        check('Clarus joined and heard the call', await until(async () => (await ask('/state', undefined, { cookie: mine.cookie })).text.includes('Meridian'), 40));
        check('guests are told it is an AI agent', said.some((s) => /AI agent/.test(s)));
        check('it knows Rasan is the owner', said.some((s) => /Rasan's meeting assistant/.test(s)));
        const saved = await until(async () => (await ask('/history', undefined, { cookie: mine.cookie })).text.includes('Vendor call'), 75);
        check('the meeting was saved', saved);
        check('the call came off the free ones', (await ask('/account', undefined, { cookie: mine.cookie })).json.callsLeft === 4);
        await wait(4000);
        const after = allBytes(path.join(disk, 'accounts', rasanId));
        check('nothing from the call is readable on disk', !/Meridian|giraffe|Vendor call/.test(after));
        check('nothing from the call is in the logs', !/Meridian|giraffe|Vendor|Morning|Agreed/.test(site.log), site.log.slice(-400));
        call.close();
    }

    console.log('\n# Deleting');
    const end = withCall ? mine : mine;
    await until(async () => (await ask('/account', undefined, { cookie: end.cookie })).json.busy === false, 30);
    check('deleting needs the exact words', (await ask('/account/delete', { confirm: 'yes', password: 'marble compass eleven' }, { cookie: end.cookie })).status === 400);
    const gone = await ask('/account/delete', { confirm: 'delete everything', password: 'marble compass eleven' }, { cookie: end.cookie });
    check('everything is gone', gone.json.ok === true && !fs.existsSync(locked) && !fs.existsSync(path.join(disk, 'accounts', rasanId)) && !fs.existsSync(opened), gone.text);
check('and the login is gone', (await ask('/account/login', { email: 'r@x.com', password: 'marble compass eleven' }, from('8.8.8.8'))).status === 401);

    await stop();
    console.log(`\n${good} passed, ${bad} failed`);
    process.exit(bad ? 1 : 0);
})().catch((e) => { console.error('TEST BROKE', e); process.exit(1); });
