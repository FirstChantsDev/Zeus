/**
 * Tries to get at one customer's meetings from the outside, from the other
 * customer's copy, from the server's disk and from its logs.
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

type Copy = { name: string, port: number, disk: string, memory: string, code: string, child?: ChildProcess, log: string };
const copy = (name: string, port: number): Copy => ({ name, port, disk: path.join(tmp, name, 'disk'), memory: path.join(tmp, name, 'memory'), code: `setup-code-for-${name}-0123456789`, log: '' });
const start = async (c: Copy, extra: NodeJS.ProcessEnv = {}) => {
    fs.mkdirSync(c.memory, { recursive: true });
    c.child = spawn(process.execPath, ['-r', 'tsx/cjs', 'deploy/workspace/server.ts'], { cwd: ROOT, env: { ...process.env, PORT: String(c.port), PUBLIC_URL: `http://localhost:${c.port}`, SETUP_CODE: c.code, VAULT_DIR: c.disk, MEMORY_DIR: c.memory, ORVALY_MCP_URL: 'http://localhost:4499/mcp', ...extra } });
    process.once('exit', () => c.child?.kill());
    c.child.stdout!.on('data', (d) => { c.log += d; });
    c.child.stderr!.on('data', (d) => { c.log += d; });
    await until(async () => { try { return (await fetch(`http://localhost:${c.port}/w/health`)).ok; } catch { return false; } }, 20);
};
const stop = async (c: Copy) => { const p = c.child!; p.kill(); await until(() => p.exitCode !== null || p.signalCode !== null, 10); };

type Ask = { cookie?: string, origin?: string | null, method?: string, headers?: Record<string, string> };
const ask = async (c: Copy, p: string, body?: unknown, o: Ask = {}) => {
    const origin = o.origin === undefined ? `http://localhost:${c.port}` : o.origin;
    const r = await fetch(`http://localhost:${c.port}${p}`, {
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
    const rasan = copy('Rasan', 4610), calvin = copy('Calvin', 4620);
    await Promise.all([start(rasan), start(calvin)]);
    const PW = 'copper lantern river', PW2 = 'violet harbour nine';

    console.log('\n# Setting up');
    check('nobody can sign in before it is set up', (await ask(rasan, '/w/api/signin', { email: 'r@x.com', password: PW })).status === 401);
    check('a wrong setup code is refused', (await ask(rasan, '/w/api/setup', { code: calvin.code, name: 'Eve', email: 'eve@x.com', password: PW })).status === 401);
    check('a short password is refused', (await ask(rasan, '/w/api/setup', { code: rasan.code, name: 'Rasan', email: 'r@x.com', password: 'short' })).status === 400);
    check('a password with your name in it is refused', (await ask(rasan, '/w/api/setup', { code: rasan.code, name: 'Rasan', email: 'r@x.com', password: 'rasan1234567' })).status === 400);
    const [r1, c1] = await Promise.all([
        ask(rasan, '/w/api/setup', { code: rasan.code, name: 'Rasan C', email: 'R@x.com', password: PW }),
        ask(calvin, '/w/api/setup', { code: calvin.code, name: 'Calvin M', email: 'c@x.com', password: PW2 }),
    ]);
    check('the right setup link works', r1.json.ok === true && c1.json.ok === true, r1.text);
    check('a recovery code is given once', /^[0-9a-f]{5}(-[0-9a-f]{5}){7}$/.test(r1.json.recovery ?? ''), r1.json.recovery);
    check('the setup link is dead afterwards', (await ask(rasan, '/w/api/setup', { code: rasan.code, name: 'Eve', email: 'eve@x.com', password: PW })).status === 401);
    check('the sign-in cookie is hidden from scripts', /HttpOnly/.test(r1.setCookie) && /SameSite=Lax/.test(r1.setCookie));

    console.log('\n# Choosing where you meet');
    const as = { cookie: r1.cookie };
    const now = async () => (await ask(rasan, '/state', undefined, as)).json.platform;
    const becomes = (what: string) => until(async () => await now() === what, 30);
    check('the first thing after signing in is choosing where you meet', (await ask(rasan, '/', undefined, as)).to === '/w/meetings');
    check('choosing nothing is refused', (await ask(rasan, '/w/api/tools', {}, as)).status === 400);
    check('something Clarus cannot join is refused', (await ask(rasan, '/w/api/tools', { zoom: 'on' }, as)).status === 400);
    check('choosing needs a sign-in', (await ask(rasan, '/w/api/tools', { teams: 'on' })).status === 401);
    await ask(rasan, '/w/api/tools', { teams: 'on' }, as);
    check('with only Teams, Clarus is ready for Teams', await becomes('teams'));
    check('and there is nothing to switch', !(await ask(rasan, '/', undefined, as)).text.includes('data-use="'));
    check('Orvaly cannot be used until it is added', (await ask(rasan, '/w/api/use', { id: 'orvaly' }, as)).status === 400);
    for (const link of ['http://127.0.0.1:4611/?teams.microsoft.com', 'https://teams.microsoft.com.evil.example/x', 'file:///etc/passwd?teams.']) {
        check(`the browser will not open ${link}`, (await ask(rasan, '/setup', { meetingName: 'x', conditions: ['y'], meetingUrl: link }, as)).status === 400);
    }
    await ask(rasan, '/w/api/tools', { teams: 'on', orvaly: 'on' }, as);
    check('with both, the board has a switch', (await ask(rasan, '/', undefined, as)).text.includes('data-use="orvaly"'));
    await ask(rasan, '/w/api/use', { id: 'orvaly' }, as);
    check('switching gets Clarus ready for Orvaly', await becomes('orvaly'));
    check('no customer name on any page', !/for Orvaly|for Rasan/.test((await ask(rasan, '/w/settings', undefined, as)).text));
    await ask(calvin, '/w/api/tools', { teams: 'on' }, { cookie: c1.cookie });

    console.log('\n# Meetings to protect');
    const opened = path.join(rasan.memory, 'clarus-open-4610');
    fs.writeFileSync(path.join(opened, 'records', '2026-12-20T10-00-00-000Z-abc12345.json'), JSON.stringify({ v: 1, id: 'abc12345', meetingName: SECRET_WORDS[1], endedAt: '2026-12-20T10:00:00.000Z', conditions: [{ id: 'c0', label: 'Vendor', status: 'closed', note: SECRET_WORDS[0] }], events: [] }));
    await wait(4000);
    await until(async () => (await ask(rasan, '/state', undefined, { cookie: r1.cookie })).status === 200, 30);
    const list = await ask(rasan, '/history', undefined, { cookie: r1.cookie });
    check('Rasan sees their own meetings', list.text.includes(SECRET_WORDS[1]), `${list.status} ${list.text.slice(0, 200)}`);

    console.log('\n# From outside, not signed in');
    for (const p of ['/state', '/history', '/ledger', '/history/2026-12-20T10-00-00-000Z-abc12345.json', '/w/export', '/w/api/me', '/api/ledger', '/calendar/status', '/business', '/business/upcoming']) {
        const a = await ask(rasan, p);
        check(`${p} gives nothing away`, [303, 401].includes(a.status) && !SECRET_WORDS.some((w) => a.text.includes(w)), String(a.status));
    }
    check('the board sends you to sign in', (await ask(rasan, '/')).to === '/w/signin');
    check('asking the ledger needs a sign-in', (await ask(rasan, '/ledger/ask', { question: 'vendor?' })).status === 401);

    console.log('\n# From the other copy');
    check("Calvin's sign-in does not open Rasan's", (await ask(rasan, '/history', undefined, { cookie: c1.cookie })).status === 401);
    check("Calvin's password does not open Rasan's", (await ask(rasan, '/w/api/signin', { email: 'c@x.com', password: PW2 })).status === 401);
    check("Calvin's copy has none of Rasan's meetings", !(await ask(calvin, '/history', undefined, { cookie: c1.cookie })).text.includes(SECRET_WORDS[1]));
    check("Rasan's sign-in does not open Calvin's", (await ask(calvin, '/history', undefined, { cookie: r1.cookie })).status === 401);
    const swapped = JSON.parse(fs.readFileSync(path.join(calvin.disk, 'vault.json'), 'utf8'));
    check('the two are locked with different keys', swapped.id !== JSON.parse(fs.readFileSync(path.join(rasan.disk, 'vault.json'), 'utf8')).id);

    console.log('\n# From another website, or a crafted request');
    check('another website cannot press buttons', (await ask(rasan, '/w/api/signout', {}, { cookie: r1.cookie, origin: 'https://evil.example' })).status === 403);
    check('a request with no origin is refused', (await ask(rasan, '/shutdown', {}, { cookie: r1.cookie, origin: null })).status === 403);
    for (const p of ['/api/ledger', '/ledger/token', '/calendar/auth', '/auth/callback', '/history/..%2f..%2fsecrets%2forvaly.json', '/history/%2e%2e/secrets/settings.json', '/nothing']) {
        const a = await ask(rasan, p, undefined, { cookie: r1.cookie });
        check(`${p} is not reachable even signed in`, a.status === 404 && !/refreshToken|aiKey/.test(a.text), String(a.status));
    }
    check('a huge request is refused', (await ask(rasan, '/brief-chat', 'x'.repeat(300_000), { cookie: r1.cookie }).catch(() => ({ status: 413 }))).status === 413);
    const board = await ask(rasan, '/', undefined, { cookie: r1.cookie });
    check('pages cannot send data to other websites', /connect-src 'self'/.test(board.headers.get('content-security-policy') ?? '') && /frame-ancestors 'none'/.test(board.headers.get('content-security-policy') ?? ''));
    let direct = 'open'; const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (lan) { try { await fetch(`http://${lan}:4611/state`, { signal: AbortSignal.timeout(2000) }); } catch { direct = 'closed'; } check('Clarus itself cannot be reached around the front door', direct === 'closed'); }

    console.log("\n# From the server's disk and logs, as whoever hosts it");
    const disk = allBytes(rasan.disk);
    check('no meeting is readable on disk', !SECRET_WORDS.some((w) => disk.includes(w) || disk.includes(Buffer.from(w).toString('base64').slice(0, -3))));
    check('no password or recovery code is on disk', !disk.includes(PW) && !disk.includes(r1.json.recovery));
    check('nothing from a meeting is in the logs', !SECRET_WORDS.some((w) => rasan.log.includes(w)), rasan.log.slice(-300));
    const spoken = ['CAPTION >>> Calvin: the purple-giraffe-budget is 50k', 'ADDRESSED >>> Rasan: Clarus, ORVALY >>> connected?', 'CONDITION CLOSED >>> Vendor - Meridian', 'NUDGE >>> (c1) who signs?', '  ⤷ Rasan: "BRIEFED >>> secret"', 'LEDGER >>> "purple"', 'BRIEFED >>> "purple-giraffe-budget" (30 min)', 'DROPPED >>> purple-giraffe-budget'];
    check('lines with what people said never reach the logs', spoken.every((l) => !/purple|Meridian|Calvin|Rasan|50k|secret|signs/.test(safeLine(l) ?? '')), spoken.map(safeLine).join('|'));

    console.log('\n# Inviting and removing people');
    check('an invitation needs your password again', (await ask(rasan, '/w/api/invite', { name: 'Sam', password: 'wrong' }, { cookie: r1.cookie })).status === 401);
    const inv = await ask(rasan, '/w/api/invite', { name: 'Sam', password: PW }, { cookie: r1.cookie });
    const token = String(inv.json.link ?? '').split('#')[1];
    check('an invitation works', (await ask(rasan, '/w/api/join', { invite: token, name: 'Sam', email: 'sam@x.com', password: 'orchard minute glacier' })).json.ok === true, inv.text);
    check('an invitation works only once', (await ask(rasan, '/w/api/join', { invite: token, name: 'Eve', email: 'eve@x.com', password: 'orchard minute glacier' })).status === 401);
    const sam = await ask(rasan, '/w/api/signin', { email: 'sam@x.com', password: 'orchard minute glacier' });
    check('the new person sees the meetings', (await ask(rasan, '/history', undefined, { cookie: sam.cookie })).status !== 401);
    const people = (await ask(rasan, '/w/api/me', undefined, { cookie: r1.cookie })).json.people as Array<{ id: string, name: string }>;
    await ask(rasan, '/w/api/remove', { id: people.find((x) => x.name === 'Sam')!.id, password: PW }, { cookie: r1.cookie });
    check('a removed person is out at once', (await ask(rasan, '/history', undefined, { cookie: sam.cookie })).status === 401);
    check('a removed person cannot sign back in', (await ask(rasan, '/w/api/signin', { email: 'sam@x.com', password: 'orchard minute glacier' })).status === 401);

    console.log('\n# Locking, restarting, recovering');
    await ask(rasan, '/w/api/signout', {}, { cookie: r1.cookie });
    await until(() => !fs.existsSync(opened), 10);
    check('signing out wipes the readable copy', !fs.existsSync(opened));
    check('the old sign-in is dead', (await ask(rasan, '/history', undefined, { cookie: r1.cookie })).status === 401);
    await stop(rasan); await start(rasan);
    check('a restart leaves it locked', !fs.existsSync(path.join(opened, 'records')) && (await ask(rasan, '/history', undefined, { cookie: r1.cookie })).status === 401);
    const back = await ask(rasan, '/w/api/recover', { email: 'r@x.com', code: r1.json.recovery, password: 'marble compass eleven' });
    check('the recovery code gets Rasan back in', back.json.ok === true, back.text);
    check('the old password stops working', (await ask(rasan, '/w/api/signin', { email: 'r@x.com', password: PW })).status === 401);
    const all = await ask(rasan, '/w/export', undefined, { cookie: back.cookie });
    check('their meetings survived all that', all.text.includes(SECRET_WORDS[1]));
    check('a download has no sign-ins in it', !/refreshToken|aiKey|secrets\//.test(all.text));
    const locked = path.join(rasan.disk, 'data.locked'); const was = fs.readFileSync(locked, 'utf8');
    await stop(rasan);
    const t = JSON.parse(was); t.data = (t.data[0] === 'A' ? 'B' : 'A') + t.data.slice(1); fs.writeFileSync(locked, JSON.stringify(t)); await start(rasan);
    check('a tampered file is refused, not half-opened', (await ask(rasan, '/w/api/signin', { email: 'r@x.com', password: 'marble compass eleven' })).status !== 200);
    await stop(rasan); fs.writeFileSync(locked, was); await start(rasan);

    console.log('\n# Guessing');
    let last = 0; for (let i = 0; i < 11; i++) last = (await ask(rasan, '/w/api/signin', { email: `g${i}@x.com`, password: 'guess guess guess' }, { headers: { 'x-forwarded-for': `6.6.6.${i}, 9.9.9.9` } })).status;
    check('guessing is stopped after 10 tries, even with a faked address', last === 429, String(last));
    const mine = await ask(rasan, '/w/api/signin', { email: 'r@x.com', password: 'marble compass eleven' }, { headers: { 'x-forwarded-for': '7.7.7.7' } });
    check('Rasan can still get in from elsewhere', mine.json.ok === true, mine.text);

    if (withCall) {
        console.log('\n# A practice call');
        const said: string[] = [];
        const script: Array<[string, string, 'guest'?]> = [['Rasan', 'Morning all.'], ['Rasan', "For the vendor, let's go with Meridian at the purple-giraffe-budget."], ['Sam', 'Agreed, Meridian it is.', 'guest'], ['Rasan', 'Clarus, recap.'], ['Rasan', 'Thanks everyone.']];
        const call = await startRehearsal({ port: 4499, gapMs: 7000, endAfter: true, script, log: (m) => said.push(m) });
        await until(async () => (await ask(rasan, '/state', undefined, { cookie: mine.cookie })).json.briefed === false, 30);
        const brief = await ask(rasan, '/brief-chat', { text: 'Vendor call with Sam, 30 minutes. We need to decide which vendor we use.' }, { cookie: mine.cookie });
        check('briefing by chat never asks for a link', brief.status === 200 && !/link|teams/i.test(brief.json.reply ?? ''), brief.text.slice(0, 200));
        const set = await ask(rasan, '/setup', { meetingName: 'Vendor call', lengthMinutes: 30, conditions: ['Which vendor we use'] }, { cookie: mine.cookie });
        check('briefed without naming an owner', set.json.ok === true, set.text);
        await until(() => /in the lobby|could not/.test(rasan.log), 20);
        check('Clarus joined and heard the call', await until(async () => (await ask(rasan, '/state', undefined, { cookie: mine.cookie })).text.includes('Meridian'), 40));
        check('guests are told it is an AI agent', said.some((s) => /AI agent/.test(s)));
        check('it knows Rasan is the owner', said.some((s) => /Rasan's meeting assistant/.test(s)));
        const saved = await until(async () => (await ask(rasan, '/history', undefined, { cookie: mine.cookie })).text.includes('Vendor call'), 75);
        check('the meeting was saved', saved);
        await wait(4000);
        const after = allBytes(rasan.disk);
        check('nothing from the call is readable on disk', !/Meridian|giraffe|Vendor call/.test(after));
        check('nothing from the call is in the logs', !/Meridian|giraffe|Vendor|Morning|Agreed/.test(rasan.log), rasan.log.slice(-400));
        call.close();
    }

    console.log('\n# Deleting');
    const end = withCall ? mine : mine;
    await until(async () => (await ask(rasan, '/w/api/me', undefined, { cookie: end.cookie })).json.busy === false, 30);
    check('deleting needs the exact words', (await ask(rasan, '/w/api/delete', { confirm: 'yes', password: 'marble compass eleven' }, { cookie: end.cookie })).status === 400);
    const gone = await ask(rasan, '/w/api/delete', { confirm: 'delete everything', password: 'marble compass eleven' }, { cookie: end.cookie });
    check('everything is gone', gone.json.ok === true && !fs.existsSync(locked) && !fs.existsSync(path.join(rasan.disk, 'data.locked.previous')) && !fs.existsSync(opened), gone.text);
    check('the old setup link stays dead', (await ask(rasan, '/w/api/setup', { code: rasan.code, name: 'Eve', email: 'eve@x.com', password: 'copper lantern river' }, { headers: { 'x-forwarded-for': '8.8.8.8' } })).status === 401);

    await Promise.all([stop(rasan), stop(calvin)]);
    console.log(`\n${good} passed, ${bad} failed`);
    process.exit(bad ? 1 : 0);
})().catch((e) => { console.error('TEST BROKE', e); process.exit(1); });
