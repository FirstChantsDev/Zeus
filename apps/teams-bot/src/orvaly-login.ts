/**
 * Sign Clarus in to Orvaly (once). Then probe what Orvaly offers.
 *
 *   npx tsx apps/teams-bot/src/orvaly-login.ts          sign in (opens a local callback on :8765)
 *   npx tsx apps/teams-bot/src/orvaly-login.ts --url "<the localhost URL the browser landed on>"
 *                                                      finish a sign-in done on another machine
 *   npx tsx apps/teams-bot/src/orvaly-login.ts probe    list Orvaly's tools (writes docs/orvaly-tools.md)
 */
import 'dotenv/config';
import http from 'http';
import fs from 'fs';
import path from 'path';
import {
    DEFAULT_REDIRECT, authorizeUrl, exchangeCode, getAccessToken, loadAuth, makePkce, registerClient, saveAuth, tokenFile,
} from './connectors/orvaly/auth';
import { OrvalyClient } from './connectors/orvaly/client';

const pendingFile = () => tokenFile() + '.pending';

const finish = async (callbackUrl: string) => {
    const pending = JSON.parse(fs.readFileSync(pendingFile(), 'utf8'));
    const u = new URL(callbackUrl);
    const code = u.searchParams.get('code');
    if (!code) throw new Error(`No code in that URL (${u.searchParams.get('error') ?? 'unknown error'})`);
    if (u.searchParams.get('state') !== pending.state) throw new Error('State mismatch - start the sign-in again.');
    const auth = await exchangeCode(pending.auth, code, pending.verifier);
    saveAuth(auth);
    fs.rmSync(pendingFile(), { force: true });
    console.log(`Signed in. Token saved to ${tokenFile()}${auth.refreshToken ? ' (with refresh - no browser needed again)' : ' (no refresh token - you will need to sign in again when it expires)'}.`);
};

const login = async () => {
    const redirectUri = process.env.ORVALY_REDIRECT_URI || DEFAULT_REDIRECT;
    const existing = loadAuth();
    const clientId = existing?.redirectUri === redirectUri ? existing.clientId : await registerClient(redirectUri);
    const { verifier, challenge, state } = makePkce();
    const auth = { ...(existing ?? {}), clientId, redirectUri };
    fs.mkdirSync(path.dirname(pendingFile()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(pendingFile(), JSON.stringify({ auth, verifier, state }), { mode: 0o600 });
    const link = authorizeUrl(clientId, challenge, state, redirectUri);
    console.log('\nOpen this link, sign in with your Orvaly email and code, and approve Clarus:\n');
    console.log(link + '\n');
    const port = Number(new URL(redirectUri).port || 80);
    await new Promise<void>((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
            if (!req.url?.startsWith(new URL(redirectUri).pathname)) { res.writeHead(404).end(); return; }
            try {
                await finish(`http://localhost:${port}${req.url}`);
                res.writeHead(200, { 'content-type': 'text/plain' }).end('Clarus is connected to Orvaly. You can close this tab.');
                server.close(); resolve();
            } catch (e) { res.writeHead(400).end(String(e)); server.close(); reject(e); }
        });
        server.listen(port, () => console.log(`Waiting for the browser on ${redirectUri} ... (or run again with --url)`));
    });
};

const probe = async () => {
    const client = new OrvalyClient({ getToken: () => getAccessToken() });
    await client.connect();
    const tools = client.allTools();
    const md = ['# Orvaly MCP tools (captured by orvaly-login.ts probe)', '', `Captured: ${new Date().toISOString()}`, '',
        ...tools.flatMap((t) => [`## ${t.name}`, '', t.description ?? '', '', '```json', JSON.stringify(t.inputSchema ?? {}, null, 2), '```', ''])].join('\n');
    const out = path.resolve(__dirname, '../../../docs/orvaly-tools.md');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, md);
    console.log(tools.map((t) => `- ${t.name}: ${(t.description ?? '').split('\n')[0]}`).join('\n'));
    try { console.log('\nlisten ->', client.toolNames().listen, ' say ->', client.toolNames().say); } catch (e: any) { console.log('\n' + e.message); }
    console.log(`\nWritten to ${out}`);
    await client.close();
};

const main = async () => {
    const args = process.argv.slice(2);
    if (args[0] === 'probe') return probe();
    const i = args.indexOf('--url');
    if (i >= 0) return finish(args[i + 1]);
    return login();
};

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
