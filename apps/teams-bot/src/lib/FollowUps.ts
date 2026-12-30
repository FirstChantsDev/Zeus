import fs from 'fs';
import path from 'path';
import { readRecord, recordsDir, type MeetingAction, type MeetingRecordFile, type AuditEvent } from './MeetingRecord';
import type { CalendarLike } from './CalendarConnector';

/**
 * Sending APPROVED follow-ups (12 Dec 2026, Calvin's decision).
 *
 *   email    -> sent from the owner's own Outlook (Graph Mail.Send)
 *   calendar -> booked in the owner's Outlook calendar with a Teams link
 *               (Graph Calendars.ReadWrite; Microsoft sends the invites),
 *               AND posted in the meeting's Orvaly thread when the meeting
 *               was an Orvaly call
 *
 * The safety rules, all enforced here on the server:
 *   - Only an APPROVED action can be sent, and only to the recipients the
 *     owner confirmed on the card (never the model's guesses unedited:
 *     a name with no email address is never sent to).
 *   - A 30-second hold after Send, cancellable, kept on the SERVER - closing
 *     the page does not cancel it.
 *   - A sent action is never sent twice. A failed one says why and can be
 *     tried again. Every step is an audit event in the record.
 *   - DEMO_MODE=1 sends nothing and says so.
 */

export const SEND_HOLD_MS = Number(process.env.CLARUS_SEND_HOLD_MS ?? 30_000);
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

type Result = { ok: true, record: MeetingRecordFile } | { ok: false, status: number, error: string };

const write = (file: string, record: MeetingRecordFile, dir?: string) =>
    fs.writeFileSync(path.join(dir ?? recordsDir(), file), JSON.stringify(record, null, 2));

const stamp = (record: MeetingRecordFile, type: AuditEvent['type'], detail: string, data?: Record<string, unknown>) => {
    record.events.push({ at: new Date().toISOString(), type, detail, ...(data ? { data } : {}) });
};

/** The owner pressed Send: check everything, then hold for SEND_HOLD_MS. */
export const startSend = (
    file: string,
    update: { actionId: string, recipients?: unknown, when?: unknown },
    dir?: string,
): Result => {
    const record = readRecord(file, dir);
    if (!record) return { ok: false, status: 404, error: 'record not found' };
    const action = (record.actions ?? []).find((a) => a.id === update.actionId);
    if (!action) return { ok: false, status: 404, error: 'action not found' };
    if (action.type !== 'email' && action.type !== 'calendar') return { ok: false, status: 400, error: 'only emails and meetings can be sent from here' };
    if (action.status === 'sent') return { ok: false, status: 409, error: 'this was already sent' };
    if (action.status === 'sending') return { ok: false, status: 409, error: 'this is already being sent' };
    if (action.status !== 'approved' && action.status !== 'send-failed') return { ok: false, status: 409, error: 'approve it before sending' };

    const typed = Array.isArray(update.recipients) ? update.recipients : [];
    const addresses = [...new Set(typed.map((r) => String(r).trim().toLowerCase()).filter(Boolean))];
    const bad = addresses.filter((a) => !EMAIL.test(a));
    if (bad.length) return { ok: false, status: 400, error: `not an email address: ${bad.join(', ')}` };
    if (!addresses.length) return { ok: false, status: 400, error: 'add at least one email address - nothing is sent to nobody' };

    let when: string | undefined;
    if (action.type === 'calendar') {
        const t = Date.parse(String(update.when ?? ''));
        if (Number.isNaN(t)) return { ok: false, status: 400, error: 'pick a time for the meeting' };
        if (t < Date.now() - 5 * 60_000) return { ok: false, status: 400, error: 'that time is in the past' };
        when = new Date(t).toISOString();
    }

    // What the owner confirmed, by name where the draft knew the person.
    const nameOf = (email: string) => (action.recipients ?? []).find((r) => r.email?.toLowerCase() === email)?.name ?? email;
    const final = addresses.map((email) => ({ name: nameOf(email), email }));
    const proposed = (action.recipients ?? []).map((r) => r.email?.toLowerCase()).filter(Boolean).sort().join(',');
    if (proposed !== [...addresses].sort().join(',')) {
        stamp(record, 'action-recipients-edited', `Recipients confirmed for: ${action.title}`, { actionId: action.id, proposed: action.recipients, final });
    }
    action.recipientsFinal = final;
    if (when) action.when = when;
    action.status = 'sending';
    action.sendAt = new Date(Date.now() + SEND_HOLD_MS).toISOString();
    delete action.failureReason;
    try { write(file, record, dir); } catch { return { ok: false, status: 500, error: 'could not write the record' }; }
    return { ok: true, record };
};

/** Cancel inside the hold: nothing is sent, back to approved. */
export const cancelSend = (file: string, actionId: string, dir?: string): Result => {
    const record = readRecord(file, dir);
    if (!record) return { ok: false, status: 404, error: 'record not found' };
    const action = (record.actions ?? []).find((a) => a.id === actionId);
    if (!action) return { ok: false, status: 404, error: 'action not found' };
    if (action.status !== 'sending') return { ok: false, status: 409, error: action.status === 'sent' ? 'too late - it was already sent' : 'nothing is being sent' };
    action.status = 'approved';
    delete action.sendAt;
    stamp(record, 'action-send-cancelled', `Send cancelled: ${action.title}`, { actionId: action.id });
    try { write(file, record, dir); } catch { return { ok: false, status: 500, error: 'could not write the record' }; }
    return { ok: true, record };
};

/** One line saying which meeting and decision this came from. */
const provenance = (meta: DeliveryMeta, action: MeetingAction) =>
    `\n\n-\nDrafted by Clarus from "${meta.meetingName}" and approved by ${meta.ownerName || 'the organiser'} before sending.${action.source ? `\nBecause: ${action.source}` : ''}`;

export type OrvalyPoster = (record: MeetingRecordFile, text: string) => Promise<{ posted: boolean, meetingId?: string, why?: string }>;
export type DeliveryMeta = { meetingName: string, ownerName: string };
export type DeliveryEvent = { type: AuditEvent['type'], detail: string, data: Record<string, unknown> };

/**
 * Sends ONE approved action to its confirmed recipients (action.recipientsFinal)
 * - shared by the cockpit's Send button and the in-call "yes, send them".
 * Updates the action in place (sent / send-failed) and returns the audit
 * events to record. Never throws.
 */
export const deliverAction = async (
    action: MeetingAction,
    meta: DeliveryMeta,
    deps: { calendar: CalendarLike | null, orvaly?: { post: OrvalyPoster, record: MeetingRecordFile } | null },
): Promise<DeliveryEvent[]> => {
    const events: DeliveryEvent[] = [];
    const to = action.recipientsFinal ?? [];
    const fail = (why: string) => {
        action.status = 'send-failed';
        action.failureReason = why;
        delete action.sendAt;
        events.push({ type: 'action-send-failed', detail: `Not sent: ${action.title} - ${why}`, data: { actionId: action.id, recipients: to, reason: why } });
        console.log(`FOLLOW-UP >>> NOT SENT [${action.type}] ${action.title}: ${why}`);
    };
    try {
        if (process.env.DEMO_MODE === '1') {
            fail('demo mode is on (DEMO_MODE=1) - nothing was sent');
        } else if (!to.length) {
            fail('no confirmed recipients with an email address');
        } else if (action.type === 'email') {
            if (!deps.calendar?.sendMail) throw new Error('sending is not set up on this cockpit');
            const sent = await deps.calendar.sendMail({ to: to.map((r) => r.email), subject: action.title, body: action.body + provenance(meta, action) });
            action.status = 'sent';
            action.sentAt = new Date().toISOString();
            action.sentAs = sent.from;
            delete action.sendAt;
            events.push({ type: 'action-sent', detail: `Email sent from ${sent.from} to ${to.map((r) => r.email).join(', ')}: ${action.title}`, data: { actionId: action.id, recipients: to, from: sent.from } });
            console.log(`FOLLOW-UP >>> email sent from ${sent.from} to ${to.length} recipient(s): ${action.title}`);
        } else if (action.type === 'calendar') {
            if (!deps.calendar?.createEvent) throw new Error('booking is not set up on this cockpit');
            if (!action.when) throw new Error('no time was picked for the meeting');
            const booked = await deps.calendar.createEvent({
                subject: action.title,
                body: action.body + provenance(meta, action),
                startIso: action.when,
                durationMinutes: action.suggestedDurationMinutes || 30,
                attendees: to,
            });
            action.status = 'sent';
            action.sentAt = new Date().toISOString();
            action.sentAs = booked.from;
            action.booked = { eventId: booked.eventId, webLink: booked.webLink, joinUrl: booked.joinUrl, provider: booked.provider };
            delete action.sendAt;
            events.push({ type: 'action-sent', detail: `Meeting booked in ${booked.from}'s calendar for ${action.when}, invites to ${to.map((r) => r.email).join(', ')}${booked.joinUrl ? ' (with an online meeting link)' : ' (no online meeting link)'}: ${action.title}`,
                data: { actionId: action.id, recipients: to, from: booked.from, when: action.when, joinUrl: booked.joinUrl, provider: booked.provider } });
            console.log(`FOLLOW-UP >>> meeting booked by ${booked.from} for ${action.when}${booked.joinUrl ? ' with a Teams link' : ''}: ${action.title}`);
            // The same follow-up in the meeting's Orvaly thread, if it was an Orvaly call.
            if (deps.orvaly) {
                const text = `Follow-up booked: "${action.title}" - ${followUpWhen(action.when)}, ${action.suggestedDurationMinutes || 30} min.${booked.joinUrl ? `\nJoin: ${booked.joinUrl}` : ''}${action.preloadCondition ? `\nTo decide: ${action.preloadCondition}` : ''}`;
                const orvaly: { posted: boolean, meetingId?: string, why?: string } = await deps.orvaly.post(deps.orvaly.record, text.slice(0, 2000))
                    .catch((e: unknown) => ({ posted: false, why: e instanceof Error ? e.message : String(e) }));
                action.orvaly = orvaly;
                if (orvaly.posted) {
                    events.push({ type: 'action-orvaly-posted', detail: `Posted in the Orvaly meeting thread: ${action.title}`, data: { actionId: action.id, meetingId: orvaly.meetingId } });
                    console.log(`FOLLOW-UP >>> posted in the Orvaly thread ${orvaly.meetingId}`);
                } else {
                    console.log(`FOLLOW-UP >>> not posted to Orvaly: ${orvaly.why}`);
                }
            }
        } else {
            fail('only emails and meetings can be sent');
        }
    } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
    }
    return events;
};

/** "Thu 18 Dec, 10:00" in UK time - how Clarus says a meeting time. */
export const followUpWhen = (iso: string) =>
    new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });

/** The hold is over: actually send. Never throws - the record says what happened. */
export const dispatchSend = async (
    file: string,
    actionId: string,
    deps: { calendar: CalendarLike | null, postToOrvaly?: OrvalyPoster | null, dir?: string },
): Promise<MeetingRecordFile | null> => {
    const record = readRecord(file, deps.dir);
    const action = record?.actions?.find((a) => a.id === actionId);
    if (!record || !action || action.status !== 'sending') return record; // cancelled meanwhile
    const events = await deliverAction(action, record, { calendar: deps.calendar, orvaly: deps.postToOrvaly ? { post: deps.postToOrvaly, record } : null });
    for (const e of events) stamp(record, e.type, e.detail, e.data);
    try { write(file, record, deps.dir); } catch (error) { console.error('Could not write the record after sending:', error); }
    return record;
};

/** A send interrupted by a restart must not look like it is still going. */
export const recoverInterruptedSends = (file: string, dir?: string) => {
    const record = readRecord(file, dir);
    if (!record?.actions?.some((a) => a.status === 'sending')) return;
    for (const action of record.actions) {
        if (action.status !== 'sending') continue;
        action.status = 'send-failed';
        action.failureReason = 'the cockpit restarted before it was sent - nothing went out; press Send again';
        delete action.sendAt;
        stamp(record, 'action-send-failed', `Not sent (cockpit restarted): ${action.title}`, { actionId: action.id });
    }
    try { write(file, record, dir); } catch { /* next read tries again */ }
};
