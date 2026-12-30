/**
 * A calendar read from its private iCal link: Google's "secret address in iCal
 * format" or Outlook's published ICS link. Read-only, no app sign-in, and the
 * same for every provider. Hosted Clarus uses this; the link is kept in the
 * account's locked secrets and never logged.
 */
import fs from 'fs';
import { findLink, linkKindHere } from './meetingLinks';
import { cleanDescription, type CalendarLike, type UpcomingMeeting } from './CalendarConnector';

/** Only the calendar providers themselves: the server fetches this link, so it must never point anywhere else. */
export const ICS_HOSTS = ['calendar.google.com', 'outlook.office365.com', 'outlook.office.com', 'outlook.live.com'];
export const goodIcsLink = (raw: string): string | null => {
    try {
        const u = new URL(raw.trim().replace(/^webcal:/i, 'https:'));
        return u.protocol === 'https:' && ICS_HOSTS.includes(u.hostname) && !u.username && !u.password ? u.toString() : null;
    } catch { return null; }
};

const DAY = 86_400_000;
const unescapeText = (t: string) => t.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');

/** The UTC time of a wall-clock time in a named zone (e.g. "Europe/London"). */
const zoned = (y: number, mo: number, d: number, h: number, mi: number, s: number, zone: string): number => {
    const guess = Date.UTC(y, mo - 1, d, h, mi, s);
    try {
        const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
            .formatToParts(new Date(guess)).reduce((o, p) => ({ ...o, [p.type]: Number(p.value) }), {} as Record<string, number>);
        const shown = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
        return guess - (shown - guess);
    } catch { return guess; } // a zone name Node does not know: treat as UTC
};
const WINDOWS_ZONES: Record<string, string> = { 'GMT Standard Time': 'Europe/London', 'W. Europe Standard Time': 'Europe/Berlin', 'Romance Standard Time': 'Europe/Paris', 'Eastern Standard Time': 'America/New_York', 'Pacific Standard Time': 'America/Los_Angeles', 'Central Standard Time': 'America/Chicago', 'South Africa Standard Time': 'Africa/Johannesburg', 'UTC': 'UTC' };

type Prop = { value: string, params: Record<string, string> };
/** A date-time value in milliseconds, and whether it was a whole day. */
const when = (p: Prop | undefined): { ms: number, allDay: boolean } | null => {
    if (!p) return null;
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(p.value.trim());
    if (!m) return null;
    const [, y, mo, d, h, mi, s, z] = m;
    if (h === undefined) return { ms: Date.UTC(+y, +mo - 1, +d), allDay: true };
    const zone = p.params.TZID ? (WINDOWS_ZONES[p.params.TZID] ?? p.params.TZID.replace(/^"|"$/g, '')) : '';
    return { ms: z || !zone ? Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) : zoned(+y, +mo, +d, +h, +mi, +s, zone), allDay: false };
};
const duration = (v: string | undefined): number => {
    const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v ?? '');
    return m ? ((+(m[1] ?? 0) * 7 + +(m[2] ?? 0)) * DAY) + (+(m[3] ?? 0) * 3600_000) + (+(m[4] ?? 0) * 60_000) + (+(m[5] ?? 0) * 1000) : 3600_000;
};

type Raw = Map<string, Prop[]>;
const parse = (text: string): Raw[] => {
    const lines = text.replace(/\r\n[ \t]|\n[ \t]/g, '').split(/\r?\n/);
    const events: Raw[] = [];
    let cur: Raw | null = null, depth = 0;
    for (const line of lines) {
        if (line === 'BEGIN:VEVENT') { cur = new Map(); depth = 0; continue; }
        if (!cur) continue;
        if (line.startsWith('BEGIN:')) { depth++; continue; } // an alarm inside the event
        if (line.startsWith('END:')) { if (depth) { depth--; continue; } if (line === 'END:VEVENT') { events.push(cur); cur = null; } continue; }
        if (depth) continue;
        const colon = line.search(/:(?=(?:[^"]*"[^"]*")*[^"]*$)/);
        if (colon < 0) continue;
        const [name, ...rest] = line.slice(0, colon).split(';');
        const params: Record<string, string> = {};
        for (const r of rest) { const i = r.indexOf('='); if (i > 0) params[r.slice(0, i).toUpperCase()] = r.slice(i + 1); }
        const key = name.toUpperCase();
        cur.set(key, [...(cur.get(key) ?? []), { value: line.slice(colon + 1), params }]);
    }
    return events;
};

const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
/** Start times of a repeating event inside [from, to]. Daily and weekly rules; others give the first time only. */
const repeats = (start: number, rule: string, from: number, to: number): number[] => {
    const r = Object.fromEntries(rule.split(';').map((x) => x.split('=')));
    const step = Math.max(1, Number(r.INTERVAL ?? 1));
    const until = r.UNTIL ? when({ value: r.UNTIL, params: {} })?.ms ?? Infinity : Infinity;
    const most = r.COUNT ? Number(r.COUNT) : Infinity;
    const out: number[] = [];
    let n = 0;
    if (r.FREQ === 'DAILY') {
        for (let t = start; t <= Math.min(to, until) && n < most; t += step * DAY, n++) if (t >= from) out.push(t);
    } else if (r.FREQ === 'WEEKLY') {
        const days = (r.BYDAY ? String(r.BYDAY).split(',') : [DAYS[new Date(start).getUTCDay()]]).map((d) => DAYS.indexOf(d.slice(-2))).filter((d) => d >= 0).sort();
        const weekStart = start - new Date(start).getUTCDay() * DAY;
        for (let w = weekStart; w <= Math.min(to, until) && n < most; w += step * 7 * DAY) {
            for (const d of days) {
                const t = w + d * DAY + (start - weekStart) % DAY;
                if (t < start) continue;
                if (t > Math.min(to, until) || n >= most) break;
                n++;
                if (t >= from) out.push(t);
            }
        }
    } else if (r.FREQ === 'MONTHLY' && !r.BYDAY) {
        const s = new Date(start);
        for (let i = 0; n < most; i += step, n++) {
            const t = Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + i, s.getUTCDate(), s.getUTCHours(), s.getUTCMinutes());
            if (t > Math.min(to, until)) break;
            if (t >= from) out.push(t);
        }
    } else if (start >= from && start <= to) out.push(start);
    return out;
};

/** The meetings in the next two weeks, from an iCal file's text. Exported for the tests. */
export const meetingsFrom = (text: string, now = Date.now()): UpcomingMeeting[] => {
    const from = now - 60 * 60_000, to = now + 14 * DAY;
    const events = parse(text);
    // A moved or cancelled single instance of a series replaces that instance.
    const moved = new Map<string, Raw>();
    for (const e of events) { const rid = when(e.get('RECURRENCE-ID')?.[0]); if (rid) moved.set(`${e.get('UID')?.[0]?.value}|${rid.ms}`, e); }
    const out: UpcomingMeeting[] = [];
    const add = (e: Raw, startMs: number, lengthMs: number) => {
        if (/CANCELLED/i.test(e.get('STATUS')?.[0]?.value ?? '') || startMs + lengthMs < now - 5 * 60_000) return;
        const text = (k: string) => unescapeText(e.get(k)?.[0]?.value ?? '');
        const description = text('DESCRIPTION');
        const joinUrl = findLink(`${description} ${text('LOCATION')} ${e.get('X-MICROSOFT-SKYPETEAMSMEETINGURL')?.[0]?.value ?? ''} ${e.get('X-GOOGLE-CONFERENCE')?.[0]?.value ?? ''}`, linkKindHere());
        out.push({
            id: `${e.get('UID')?.[0]?.value ?? 'event'}|${startMs}`,
            subject: text('SUMMARY') || 'Untitled meeting',
            start: new Date(startMs).toISOString(), end: new Date(startMs + lengthMs).toISOString(),
            durationMinutes: Math.max(1, Math.round(lengthMs / 60_000)),
            joinUrl, account: 'your calendar',
            attendees: (e.get('ATTENDEE') ?? []).map((a) => ({ name: (a.params.CN ?? '').replace(/^"|"$/g, '') || a.value.replace(/^mailto:/i, ''), email: /^mailto:/i.test(a.value) ? a.value.replace(/^mailto:/i, '') : null })).slice(0, 30),
            description: cleanDescription(description),
        });
    };
    for (const e of events) {
        if (e.get('RECURRENCE-ID')) continue;
        const start = when(e.get('DTSTART')?.[0]);
        if (!start || start.allDay) continue; // all-day entries are not meetings
        const end = when(e.get('DTEND')?.[0]);
        const length = end ? Math.max(60_000, end.ms - start.ms) : duration(e.get('DURATION')?.[0]?.value);
        const uid = e.get('UID')?.[0]?.value;
        const skip = new Set((e.get('EXDATE') ?? []).flatMap((x) => x.value.split(',').map((v) => when({ value: v, params: x.params })?.ms)));
        const rule = e.get('RRULE')?.[0]?.value;
        for (const t of rule ? repeats(start.ms, rule, from - length, to) : [start.ms]) {
            if (skip.has(t)) continue;
            const instead = moved.get(`${uid}|${t}`);
            if (instead) {
                const s2 = when(instead.get('DTSTART')?.[0]), e2 = when(instead.get('DTEND')?.[0]);
                if (s2) add(instead, s2.ms, e2 ? e2.ms - s2.ms : length);
            } else if (t <= to) add(e, t, length);
        }
    }
    return out.filter((m) => Date.parse(m.start) <= to).sort((a, b) => a.start.localeCompare(b.start)).slice(0, 40);
};

/** Fetches the link (at most once a minute) and reads it. */
export const fetchMeetings = async (link: string): Promise<UpcomingMeeting[]> => {
    const url = goodIcsLink(link);
    if (!url) throw new Error('That is not a Google or Outlook calendar link.');
    const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12_000), headers: { accept: 'text/calendar' } });
    if (!r.ok) throw new Error(`The calendar answered ${r.status}`);
    const text = await r.text();
    if (text.length > 15_000_000 || !text.includes('BEGIN:VCALENDAR')) throw new Error('That link did not return a calendar.');
    return meetingsFrom(text);
};

export class IcsCalendar implements CalendarLike {
    private cache: { at: number, link: string, meetings: UpcomingMeeting[] } | null = null;
    constructor(private readonly file: string) {}
    private link(): string { try { return String(JSON.parse(fs.readFileSync(this.file, 'utf8')).url ?? ''); } catch { return ''; } }
    async status() {
        const connected = Boolean(this.link());
        return { configured: false, connected, account: connected ? 'your calendar' : null, accounts: connected ? ['your calendar'] : [], selected: 'all' };
    }
    async upcomingMeetings(): Promise<UpcomingMeeting[]> {
        const link = this.link();
        if (!link) throw new Error('Calendar is not connected.');
        if (this.cache && this.cache.link === link && Date.now() - this.cache.at < 60_000) return this.cache.meetings;
        const meetings = await fetchMeetings(link);
        this.cache = { at: Date.now(), link, meetings };
        return meetings;
    }
    async getEvent(id: string) { return (await this.upcomingMeetings()).find((m) => m.id === id) ?? null; }
    async authUrl(): Promise<string> { throw new Error('Connect your calendar in Settings.'); }
    async handleCallback(): Promise<string> { throw new Error('Connect your calendar in Settings.'); }
    async setSelected() { return 'all'; }
    async removeAccount() { /* removed in Settings */ }
}
