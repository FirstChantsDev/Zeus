/**
 * Orvaly sign-in for Clarus (OAuth 2.1 + PKCE, public client).
 *
 * Confirmed from https://mcp.orvaly.ai/.well-known/oauth-authorization-server
 * (4 Dec): dynamic client registration, authorization_code + refresh_token,
 * S256 PKCE, no client secret, scopes "documents decisions activity".
 *
 * Flow: `npx tsx src/orvaly-login.ts` prints a sign-in link. The owner signs
 * in once in a browser (email + emailed code - Clarus never sees those), the
 * browser lands on a localhost callback, and the code is exchanged for tokens.
 * After that the refresh token keeps Clarus connected with no browser.
 *
 * Tokens live in ORVALY_TOKEN_FILE (default ~/.clarus/orvaly-token.json),
 * never in the repo.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

export const ORVALY_ISSUER = 'https://mcp.orvaly.ai';
export const ORVALY_RESOURCE = 'https://mcp.orvaly.ai/mcp';
export const ORVALY_SCOPES = 'documents decisions activity';
export const DEFAULT_REDIRECT = 'http://localhost:8765/callback';

export type StoredAuth = {
    clientId: string;
    redirectUri: string;
    accessToken?: string;
    refreshToken?: string;
    /** epoch ms */
    expiresAt?: number;
};

export const tokenFile = () => process.env.ORVALY_TOKEN_FILE || path.join(os.homedir(), '.clarus', 'orvaly-token.json');

export const loadAuth = (file = tokenFile()): StoredAuth | null => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

export const saveAuth = (auth: StoredAuth, file = tokenFile()) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(auth, null, 2), { mode: 0o600 });
};

const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const makePkce = () => {
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    return { verifier, challenge, state: b64url(crypto.randomBytes(16)) };
};

export const registerClient = async (redirectUri = DEFAULT_REDIRECT, issuer = ORVALY_ISSUER): Promise<string> => {
    const res = await fetch(`${issuer}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            client_name: 'Clarus',
            redirect_uris: [redirectUri],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
        }),
    });
    if (!res.ok) throw new Error(`Orvaly client registration failed: ${res.status} ${await res.text()}`);
    return (await res.json()).client_id;
};

export const authorizeUrl = (clientId: string, challenge: string, state: string, redirectUri = DEFAULT_REDIRECT, issuer = ORVALY_ISSUER) => {
    const q = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: ORVALY_SCOPES,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        resource: ORVALY_RESOURCE,
    });
    return `${issuer}/oauth/authorize?${q.toString()}`;
};

const tokenRequest = async (params: Record<string, string>, issuer = ORVALY_ISSUER) => {
    const res = await fetch(`${issuer}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ ...params, resource: ORVALY_RESOURCE }).toString(),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Orvaly token request failed: ${res.status} ${text}`);
    const j = JSON.parse(text);
    return {
        accessToken: j.access_token as string,
        refreshToken: (j.refresh_token as string | undefined),
        expiresAt: j.expires_in ? Date.now() + Number(j.expires_in) * 1000 : undefined,
    };
};

export const exchangeCode = async (auth: StoredAuth, code: string, verifier: string, issuer = ORVALY_ISSUER): Promise<StoredAuth> => {
    const t = await tokenRequest({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: auth.clientId,
        redirect_uri: auth.redirectUri,
    }, issuer);
    return { ...auth, ...t, refreshToken: t.refreshToken ?? auth.refreshToken };
};

/**
 * A valid access token, refreshing (and saving) when it is within a minute
 * of expiry. ORVALY_TOKEN in the environment wins, for quick manual tests.
 */
export const getAccessToken = async (file = tokenFile(), issuer = ORVALY_ISSUER): Promise<string> => {
    if (process.env.ORVALY_TOKEN) return process.env.ORVALY_TOKEN;
    const auth = loadAuth(file);
    if (!auth?.accessToken) throw new Error('Clarus is not signed in to Orvaly. Run: npx tsx apps/teams-bot/src/orvaly-login.ts');
    const fresh = !auth.expiresAt || auth.expiresAt - Date.now() > 60_000;
    if (fresh) return auth.accessToken;
    if (!auth.refreshToken) throw new Error('The Orvaly sign-in has expired. Run orvaly-login.ts again.');
    const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: auth.refreshToken, client_id: auth.clientId }, issuer);
    const next = { ...auth, ...t, refreshToken: t.refreshToken ?? auth.refreshToken };
    saveAuth(next, file);
    return next.accessToken!;
};
