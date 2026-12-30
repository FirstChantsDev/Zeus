import { OrvalyClient } from './client';
import { getAccessToken } from './auth';
import { resultText } from './parse';
import type { MeetingRecordFile } from '../../lib/MeetingRecord';

/**
 * Posts an approved follow-up in the meeting's own Orvaly thread (12 Dec).
 * Orvaly's tools can't book a future call, so the booked Outlook/Teams
 * meeting is announced in the thread the team already reads between calls.
 *
 * Which meeting: the Orvaly meeting whose call overlaps the Clarus record's
 * time. A record that wasn't an Orvaly call finds none and posts nothing.
 */
type OrvalyMeeting = { id: string, started_at?: string | null, ended_at?: string | null };

export const findOrvalyMeeting = (meetings: OrvalyMeeting[], record: Pick<MeetingRecordFile, 'briefedAt' | 'endedAt'>): OrvalyMeeting | null => {
    const from = Date.parse(record.briefedAt);
    const to = Date.parse(record.endedAt) || from;
    if (Number.isNaN(from)) return null;
    const slack = 2 * 60_000;
    let best: { m: OrvalyMeeting, overlap: number } | null = null;
    for (const m of meetings) {
        const start = Date.parse(m.started_at ?? '');
        const end = Date.parse(m.ended_at ?? '') || Date.now();
        if (Number.isNaN(start)) continue;
        const overlap = Math.min(end, to + slack) - Math.max(start, from - slack);
        if (overlap > 0 && (!best || overlap > best.overlap)) best = { m, overlap };
    }
    return best?.m ?? null;
};

const parseJson = (raw: string): any => { try { return JSON.parse(raw); } catch { return null; } };

export const postFollowUpToOrvaly = async (record: MeetingRecordFile, text: string): Promise<{ posted: boolean, meetingId?: string, why?: string }> => {
    const client = new OrvalyClient({ url: process.env.ORVALY_MCP_URL || undefined, getToken: async () => getAccessToken() });
    try {
        await client.connect();
    } catch (error) {
        return { posted: false, why: `could not reach Orvaly (${error instanceof Error ? error.message : error}) - sign in again with orvaly-login` };
    }
    try {
        const listed = await client.callTool('list_meetings', { limit: 50 }) as { isError?: boolean };
        const listText = resultText(listed);
        if (listed.isError) return { posted: false, why: `Orvaly would not list meetings: ${listText.slice(0, 160)}` };
        const meetings: OrvalyMeeting[] = parseJson(listText)?.meetings ?? [];
        const meeting = findOrvalyMeeting(meetings, record);
        if (!meeting) return { posted: false, why: 'no Orvaly meeting at the time of this call (it was not an Orvaly call, or it belongs to another company\'s account)' };
        const sent = await client.callTool('post_to_meeting', { meeting: meeting.id, text }) as { isError?: boolean };
        if (sent.isError) return { posted: false, meetingId: meeting.id, why: `Orvaly refused the post: ${resultText(sent).slice(0, 160)}` };
        return { posted: true, meetingId: meeting.id };
    } finally {
        await client.close().catch(() => { /* already closed */ });
    }
};
