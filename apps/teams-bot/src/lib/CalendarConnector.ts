import fs from 'fs';
import path from 'path';
import {
    AccountInfo,
    ConfidentialClientApplication,
    ICachePlugin,
    TokenCacheContext,
} from '@azure/msal-node';

/**
 * CalendarConnector - read-only access to the owner's Outlook calendar via
 * the official Microsoft Graph API, so briefing never needs a pasted link.
 *
 * Scope decisions (deliberate):
 *   - MULTI-ACCOUNT. Every Microsoft account that signs in ("Add another
 *     account") lands in the same MSAL cache; meetings are fetched from
 *     all of them and merged, each tagged with its account. Anyone who
 *     can open the cockpit sees the merged view - per-person access
 *     control is a parked later phase.
 *   - READ-ONLY BY DEFAULT. "Connect calendar" asks for `Calendars.Read`
 *     only. 12 Dec 2026 (Calvin's decision, reversing Aug): a SEPARATE,
 *     opt-in sign-in - "Allow Clarus to send" - adds `Mail.Send` and
 *     `Calendars.ReadWrite`, so an APPROVED follow-up email goes from the
 *     owner's own Outlook and an approved follow-up meeting is booked in
 *     their calendar with a Teams link. Nothing is sent without the owner
 *     pressing Send on that one action. Mail is never read.
 *   - Sign-in and token handling go through Microsoft's own auth library
 *     (@azure/msal-node) - no hand-rolled OAuth.
 *
 * Configuration (server-side secrets, .env only, never committed):
 *   MS_CLIENT_ID / MS_CLIENT_SECRET - from the Entra app registration
 *   MS_REDIRECT_URI - optional; defaults to http://localhost:4300/auth/callback
 *
 * THE ONE PIECE OF STATE THAT OUTLIVES THE PROCESS: the sign-in token.
 * MSAL's cache (access + refresh token) is persisted to ONE plain
 * server-side file - calendar-token.json at the repo root (override with
 * ZEUS_CAL_TOKEN_FILE), chmod 600, gitignored. Not a database on purpose.
 * If the file is deleted: nothing breaks - the calendar shows as
 * disconnected and the owner clicks "Connect calendar" again. That's the
 * whole recovery procedure.
 */

/** One upcoming meeting, ready for the briefing pick-list */
export type UpcomingMeeting = {
    id: string;
    subject: string;
    /** ISO start/end, UTC */
    start: string;
    end: string;
    durationMinutes: number;
    /** The Teams join link - null when the event has none (greyed out in the UI) */
    joinUrl: string | null;
    /** Which signed-in account's calendar this came from */
    account?: string;
    /** Phase 14: who is invited - Calendars.Read already returns this.
     *  Used only to suggest follow-up recipients; never shown pre-meeting. */
    attendees?: Array<{ name: string, email: string | null }>;
    /** 21 Dec: what the invite says the meeting is for, without the joining
     *  details. '' when it says nothing. Used to suggest what to decide. */
    description?: string;
};

/** The invite's own words: joining details, links and blank padding removed. */
export const cleanDescription = (raw: string): string => {
    const text = raw.replace(/\r/g, '').replace(/\u00a0/g, ' ');
    // Teams, Zoom and Meet all put their block below the person's own words.
    const cut = text.search(/^\s*(?:_{10,}|-{20,}|\.{20,}|Microsoft Teams(?: meeting)?\b|Join (?:the meeting now|on your computer|Zoom Meeting|with Google Meet)|.{0,60}is inviting you to a scheduled Zoom meeting)/im);
    return (cut >= 0 ? text.slice(0, cut) : text)
        .replace(/<?https?:\/\/\S+>?/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n\s*\n+/g, '\n')
        .trim()
        .slice(0, 1500);
};

/** What the cockpit needs from a calendar - the harness fakes this shape */
export interface CalendarLike {
    status(): Promise<{ configured: boolean, connected: boolean, account: string | null, accounts: string[], selected: string }>;
    authUrl(): Promise<string>;
    handleCallback(code: string): Promise<string>; // returns the signed-in account name
    upcomingMeetings(): Promise<UpcomingMeeting[]>;
    /** One event by id - null when it was cancelled/deleted. Lets a waiting
     *  agent follow a meeting that gets MOVED (earlier or later). */
    getEvent(id: string): Promise<UpcomingMeeting | null>;
    /** The dropdown's choice: 'all' or one signed-in username. Returns what stuck. */
    setSelected(choice: string): Promise<string>;
    /** Signs one account out - its meetings drop from the pick-list. */
    removeAccount(username: string): Promise<void>;
    /** 12 Dec: sending follow-ups (optional - fakes and old setups lack it) */
    sendAuthUrl?(): Promise<string>;
    sender?(): Promise<string | null>;
    sendMail?(mail: OutgoingMail): Promise<{ from: string }>;
    createEvent?(event: OutgoingEvent): Promise<BookedEvent>;
}

/** An approved follow-up email, sent from the owner's own mailbox */
export type OutgoingMail = { to: string[], subject: string, body: string };
/** An approved follow-up meeting, booked in the owner's calendar */
export type OutgoingEvent = { subject: string, body: string, startIso: string, durationMinutes: number, attendees: Array<{ name: string, email: string }> };
export type BookedEvent = { from: string, eventId: string, webLink: string | null, joinUrl: string | null, provider: string | null };

const GRAPH_SCOPES = ['Calendars.Read'];
/** Only asked for by the opt-in "Allow Clarus to send" sign-in. */
const SEND_SCOPES = ['Calendars.ReadWrite', 'Mail.Send'];
const GRAPH = 'https://graph.microsoft.com/v1.0';

const tokenFile = (): string =>
    process.env.ZEUS_CAL_TOKEN_FILE || path.join(process.cwd(), 'calendar-token.json');

/** Which account feeds the meeting pick-list: 'all' or one username.
 *  Lives beside the token file so the choice survives restarts too. */
const prefsFile = (): string => path.join(path.dirname(tokenFile()), 'calendar-prefs.json');
const readSelected = (): string => {
    try {
        return String((JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) as { selected?: string }).selected || 'all');
    } catch {
        return 'all';
    }
};
const writeSelected = (selected: string) => {
    try {
        fs.writeFileSync(prefsFile(), JSON.stringify({ selected }), { mode: 0o600 });
    } catch (error) {
        console.error('Could not persist the calendar selection:', error);
    }
};

/** MSAL cache <-> the token file. This is what makes the login survive restarts. */
const fileCachePlugin: ICachePlugin = {
    async beforeCacheAccess(context: TokenCacheContext) {
        try {
            context.tokenCache.deserialize(fs.readFileSync(tokenFile(), 'utf8'));
        } catch { /* no file yet - first run or disconnected */ }
    },
    async afterCacheAccess(context: TokenCacheContext) {
        if (context.cacheHasChanged) {
            try {
                fs.writeFileSync(tokenFile(), context.tokenCache.serialize(), { mode: 0o600 });
            } catch (error) {
                console.error('Could not persist the calendar token:', error);
            }
        }
    },
};

export class CalendarConnector implements CalendarLike {
    // Both spellings accepted - MS_* and MICROSOFT_* - so the .env just works.
    private readonly clientId = process.env.MS_CLIENT_ID || process.env.MICROSOFT_CLIENT_ID || '';
    private readonly clientSecret = process.env.MS_CLIENT_SECRET || process.env.MICROSOFT_CLIENT_SECRET || '';
    private readonly redirectUri = process.env.MS_REDIRECT_URI || process.env.MICROSOFT_REDIRECT_URI || 'http://localhost:4300/auth/callback';
    private readonly msal: ConfidentialClientApplication | null;

    constructor() {
        this.msal = (this.clientId && this.clientSecret)
            ? new ConfidentialClientApplication({
                auth: {
                    clientId: this.clientId,
                    clientSecret: this.clientSecret,
                    // 'common' = personal Microsoft accounts AND work accounts.
                    // Tested against a personal account; corporate tenants may
                    // additionally require admin consent (documented in NOTES).
                    authority: 'https://login.microsoftonline.com/common',
                },
                cache: { cachePlugin: fileCachePlugin },
            })
            : null; // not configured - the UI simply never shows the calendar
    }

    /** configured = env credentials present; connected = at least one signed-in account */
    public async status() {
        if (!this.msal) {
            return { configured: false, connected: false, account: null, accounts: [] as string[], selected: 'all' };
        }
        const accounts = (await this.msal.getTokenCache().getAllAccounts()).map((a) => a.username);
        // A selection pointing at a disconnected account silently falls back to 'all'.
        const stored = readSelected();
        return {
            configured: true,
            connected: accounts.length > 0,
            // Kept for older UI strings: every connected account, human-joined.
            account: accounts.length ? accounts.join(' + ') : null,
            accounts,
            selected: accounts.includes(stored) ? stored : 'all',
        };
    }

    /** The dropdown's choice: 'all' or one signed-in username. */
    public async setSelected(choice: string): Promise<string> {
        if (!this.msal) throw new Error('Calendar is not configured.');
        const accounts = (await this.msal.getTokenCache().getAllAccounts()).map((a) => a.username);
        const selected = accounts.includes(choice) ? choice : 'all';
        writeSelected(selected);
        console.log(`CALENDAR SOURCE >>> ${selected === 'all' ? 'all calendars' : selected}`);
        return selected;
    }

    /** Signs one account out (its tokens are dropped from the cache). */
    public async removeAccount(username: string): Promise<void> {
        if (!this.msal) throw new Error('Calendar is not configured.');
        const cache = this.msal.getTokenCache();
        const account = (await cache.getAllAccounts()).find((a) => a.username === username);
        if (!account) throw new Error(`${username} is not connected.`);
        await cache.removeAccount(account);
        if (readSelected() === username) writeSelected('all');
        console.log(`CALENDAR DISCONNECTED >>> ${username}`);
    }

    /** Where "Connect calendar" sends the owner: Microsoft's own sign-in page */
    public async authUrl(): Promise<string> {
        if (!this.msal) throw new Error('Calendar is not configured (MS_CLIENT_ID / MS_CLIENT_SECRET missing).');
        // select_account: without it Microsoft silently reuses the browser's
        // signed-in account - a second person could never add THEIR calendar.
        return this.msal.getAuthCodeUrl({ scopes: GRAPH_SCOPES, redirectUri: this.redirectUri, prompt: 'select_account' });
    }

    /** "Allow Clarus to send": the same sign-in, asking for Mail.Send + Calendars.ReadWrite. */
    public async sendAuthUrl(): Promise<string> {
        if (!this.msal) throw new Error('Calendar is not configured (MS_CLIENT_ID / MS_CLIENT_SECRET missing).');
        return this.msal.getAuthCodeUrl({ scopes: SEND_SCOPES, redirectUri: this.redirectUri, prompt: 'select_account', state: 'send' });
    }

    /** Finishes the sign-in; MSAL stores the token (incl. refresh) in the file cache */
    public async handleCallback(code: string, state?: string | null): Promise<string> {
        if (!this.msal) throw new Error('Calendar is not configured.');
        const scopes = state === 'send' ? SEND_SCOPES : GRAPH_SCOPES;
        const result = await this.msal.acquireTokenByCode({ code, scopes, redirectUri: this.redirectUri });
        console.log(`${state === 'send' ? 'SENDING ALLOWED' : 'CALENDAR CONNECTED'} >>> ${result.account?.username ?? '(unknown account)'}`);
        return result.account?.username ?? '';
    }

    /** A silently-refreshed access token for ONE account, or null when it can't refresh */
    private async accessTokenFor(account: AccountInfo): Promise<string | null> {
        if (!this.msal) return null;
        try {
            const result = await this.msal.acquireTokenSilent({ account, scopes: GRAPH_SCOPES });
            return result?.accessToken ?? null;
        } catch (error) {
            console.error(`Calendar token refresh failed for ${account.username} (reconnect from the homepage):`, error);
            return null;
        }
    }

    /**
     * The next two weeks of meetings (max 25 per account), soonest first,
     * merged across EVERY signed-in account - each tagged with the account
     * it came from. Events without a Teams join link come back with
     * joinUrl: null so the UI can grey them out. Uses /me/calendarView so
     * recurring meetings appear as their actual occurrences. A meeting both
     * accounts were invited to appears once (deduped by its join link).
     */
    public async upcomingMeetings(): Promise<UpcomingMeeting[]> {
        if (!this.msal) throw new Error('Calendar is not connected.');
        let accounts = await this.msal.getTokenCache().getAllAccounts();
        if (accounts.length === 0) throw new Error('Calendar is not connected.');
        // The homepage dropdown narrows the pick-list to one calendar.
        const selected = readSelected();
        if (accounts.some((a) => a.username === selected)) {
            accounts = accounts.filter((a) => a.username === selected);
        }
        const now = new Date();
        const horizon = new Date(now.getTime() + 14 * 24 * 3600_000);
        const url = 'https://graph.microsoft.com/v1.0/me/calendarView'
            + `?startDateTime=${encodeURIComponent(now.toISOString())}`
            + `&endDateTime=${encodeURIComponent(horizon.toISOString())}`
            + '&$orderby=start/dateTime&$top=25'
            + '&$select=subject,start,end,isOnlineMeeting,onlineMeeting,attendees,body';

        const merged: UpcomingMeeting[] = [];
        let anySucceeded = false;
        let lastError: unknown = null;
        for (const account of accounts) {
            const token = await this.accessTokenFor(account);
            if (!token) { lastError = new Error(`Sign-in for ${account.username} has expired.`); continue; }
            try {
                const response = await fetch(url, {
                    headers: {
                        authorization: `Bearer ${token}`,
                        // Graph returns start/end in this zone; UTC keeps parsing simple.
                        prefer: 'outlook.timezone="UTC", outlook.body-content-type="text"',
                    },
                });
                if (!response.ok) {
                    const body = await response.text().catch(() => '(no body)');
                    throw new Error(`Graph answered ${response.status}: ${body.slice(0, 300)}`);
                }
                const data = await response.json() as {
                    value?: Array<{
                        id?: string,
                        subject?: string,
                        start?: { dateTime?: string },
                        end?: { dateTime?: string },
                        onlineMeeting?: { joinUrl?: string } | null,
                    }>,
                };
                for (const event of data.value ?? []) {
                    merged.push({ ...CalendarConnector.toMeeting(event), account: account.username });
                }
                anySucceeded = true;
            } catch (error) {
                // One broken account must not blank the other's calendar.
                console.error(`Calendar fetch failed for ${account.username}:`, error instanceof Error ? error.message : error);
                lastError = error;
            }
        }
        if (!anySucceeded) throw lastError ?? new Error('Calendar is not connected.');

        // Same meeting on both calendars = one entry (the join link is the identity).
        const seen = new Set<string>();
        const unique = merged.filter((m) => {
            if (!m.joinUrl) return true;
            if (seen.has(m.joinUrl)) return false;
            seen.add(m.joinUrl);
            return true;
        });
        return unique.sort((a, b) => a.start.localeCompare(b.start));
    }

    /**
     * One event by id - the live truth for a meeting the agent is waiting
     * on. Returns null when the event was cancelled or deleted (Graph
     * answers 404, or marks it isCancelled). Event ids live in ONE
     * mailbox, so every signed-in account is tried until one knows it.
     */
    public async getEvent(id: string): Promise<UpcomingMeeting | null> {
        if (!this.msal) throw new Error('Calendar is not connected.');
        const accounts = await this.msal.getTokenCache().getAllAccounts();
        if (accounts.length === 0) throw new Error('Calendar is not connected.');
        const url = `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(id)}`
            + '?$select=subject,start,end,isCancelled,isOnlineMeeting,onlineMeeting,attendees,body';
        let lastError: unknown = null;
        let anyAnswered = false;
        for (const account of accounts) {
            const token = await this.accessTokenFor(account);
            if (!token) { lastError = new Error(`Sign-in for ${account.username} has expired.`); continue; }
            const response = await fetch(url, {
                headers: { authorization: `Bearer ${token}`, prefer: 'outlook.timezone="UTC", outlook.body-content-type="text"' },
            });
            if (response.status === 404) { anyAnswered = true; continue; } // not this mailbox - try the next
            if (!response.ok) {
                const body = await response.text().catch(() => '(no body)');
                lastError = new Error(`Graph answered ${response.status}: ${body.slice(0, 300)}`);
                continue;
            }
            const event = await response.json() as Record<string, unknown> & { isCancelled?: boolean };
            if (event.isCancelled) return null;
            return { ...CalendarConnector.toMeeting({ ...event, id }), account: account.username };
        }
        // Every mailbox said 404 = the event is genuinely gone (cancelled).
        if (anyAnswered) return null;
        throw lastError ?? new Error('Calendar is not connected.');
    }

    // ── Sending approved follow-ups (12 Dec) ────────────────────────────

    /** The account that may send, with a fresh token: the homepage's chosen
     *  calendar if it allowed sending, else the first account that did.
     *  null = nobody has pressed "Allow Clarus to send" yet. */
    private async sendingAccount(): Promise<{ username: string, token: string } | null> {
        if (!this.msal) return null;
        const accounts = await this.msal.getTokenCache().getAllAccounts();
        const selected = readSelected();
        const ordered = [...accounts.filter((a) => a.username === selected), ...accounts.filter((a) => a.username !== selected)];
        for (const account of ordered) {
            try {
                const result = await this.msal.acquireTokenSilent({ account, scopes: SEND_SCOPES });
                if (result?.accessToken) return { username: account.username, token: result.accessToken };
            } catch { /* this account never allowed sending - try the next */ }
        }
        return null;
    }

    /** Who follow-ups would be sent as, or null when sending isn't allowed. */
    public async sender(): Promise<string | null> {
        return (await this.sendingAccount())?.username ?? null;
    }

    private static async graphError(response: Response): Promise<Error> {
        const text = await response.text().catch(() => '');
        let message = text.slice(0, 300);
        try { message = (JSON.parse(text) as { error?: { message?: string } }).error?.message || message; } catch { /* plain text */ }
        return new Error(`Microsoft refused (${response.status}): ${message}`);
    }

    /** One approved email, from the owner's own mailbox (kept in Sent Items). */
    public async sendMail(mail: OutgoingMail): Promise<{ from: string }> {
        const sender = await this.sendingAccount();
        if (!sender) throw new Error('Sending is not allowed yet - press "Allow Clarus to send from Outlook" first.');
        const response = await fetch(`${GRAPH}/me/sendMail`, {
            method: 'POST',
            headers: { authorization: `Bearer ${sender.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({
                message: {
                    subject: mail.subject,
                    body: { contentType: 'Text', content: mail.body },
                    toRecipients: mail.to.map((address) => ({ emailAddress: { address } })),
                },
                saveToSentItems: true,
            }),
        });
        if (!response.ok) throw await CalendarConnector.graphError(response);
        return { from: sender.username };
    }

    /** One approved meeting, booked in the owner's calendar. Microsoft sends
     *  the invites itself. A Teams link is added when the account offers
     *  Teams (work accounts: teamsForBusiness); otherwise its own default. */
    public async createEvent(event: OutgoingEvent): Promise<BookedEvent> {
        const sender = await this.sendingAccount();
        if (!sender) throw new Error('Booking is not allowed yet - press "Allow Clarus to send from Outlook" first.');
        const headers = { authorization: `Bearer ${sender.token}`, 'content-type': 'application/json' };
        let provider: string | null = null;
        try {
            const cal = await fetch(`${GRAPH}/me/calendar?$select=allowedOnlineMeetingProviders,defaultOnlineMeetingProvider`, { headers });
            if (cal.ok) {
                const info = await cal.json() as { allowedOnlineMeetingProviders?: string[], defaultOnlineMeetingProvider?: string };
                const allowed = info.allowedOnlineMeetingProviders ?? [];
                provider = allowed.includes('teamsForBusiness') ? 'teamsForBusiness'
                    : (info.defaultOnlineMeetingProvider && info.defaultOnlineMeetingProvider !== 'unknown') ? info.defaultOnlineMeetingProvider
                    : (allowed.find((p) => p !== 'unknown') ?? null);
            }
        } catch { /* book it without an online link rather than not at all */ }
        const start = new Date(event.startIso);
        if (Number.isNaN(start.getTime())) throw new Error('The meeting time is not a valid date.');
        const end = new Date(start.getTime() + Math.max(5, event.durationMinutes) * 60_000);
        const utc = (d: Date) => d.toISOString().replace(/Z$/, '');
        const response = await fetch(`${GRAPH}/me/events`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                subject: event.subject,
                body: { contentType: 'Text', content: event.body },
                start: { dateTime: utc(start), timeZone: 'UTC' },
                end: { dateTime: utc(end), timeZone: 'UTC' },
                // The owner organises it - they are not invited to their own meeting.
                attendees: event.attendees.filter((a) => a.email.toLowerCase() !== sender.username.toLowerCase())
                    .map((a) => ({ emailAddress: { address: a.email, name: a.name }, type: 'required' })),
                ...(provider ? { isOnlineMeeting: true, onlineMeetingProvider: provider } : {}),
            }),
        });
        if (!response.ok) throw await CalendarConnector.graphError(response);
        const created = await response.json() as { id?: string, webLink?: string, onlineMeeting?: { joinUrl?: string } | null };
        return { from: sender.username, eventId: created.id ?? '', webLink: created.webLink ?? null, joinUrl: created.onlineMeeting?.joinUrl ?? null, provider };
    }

    /** Graph event -> the pick-list shape (shared by the list and by-id fetches) */
    private static toMeeting(event: {
        id?: string,
        subject?: string,
        start?: { dateTime?: string },
        end?: { dateTime?: string },
        onlineMeeting?: { joinUrl?: string } | null,
        attendees?: Array<{ emailAddress?: { name?: string, address?: string } }>,
        body?: { content?: string } | null,
    }): UpcomingMeeting {
        const start = event.start?.dateTime ? `${event.start.dateTime}Z`.replace(/Z+$/, 'Z') : '';
        const end = event.end?.dateTime ? `${event.end.dateTime}Z`.replace(/Z+$/, 'Z') : '';
        const duration = (start && end)
            ? Math.max(1, Math.round((Date.parse(end) - Date.parse(start)) / 60000))
            : 30;
        return {
            id: event.id ?? '',
            subject: event.subject || 'Untitled meeting',
            start,
            end,
            durationMinutes: duration,
            joinUrl: event.onlineMeeting?.joinUrl ?? null,
            // Phase 14: invited people, for follow-up recipient suggestions.
            attendees: (event.attendees ?? [])
                .map((a) => ({
                    name: a.emailAddress?.name || a.emailAddress?.address || '',
                    email: a.emailAddress?.address ?? null,
                }))
                .filter((a) => a.name),
            description: cleanDescription(event.body?.content ?? ''),
        };
    }
}
