/**
 * Hosted-hub follow-up sending - a plain-JS mirror of
 * apps/teams-bot/src/lib/FollowUps.ts. CHANGE BOTH.
 *
 * 12 Dec 2026 (Calvin's decision): an APPROVED follow-up email goes from the
 * owner's own Outlook; an approved follow-up meeting is booked in their
 * Outlook calendar (Teams link on work accounts; Microsoft sends invites).
 *
 * Safety, enforced here: only approved actions; only the recipients the
 * owner confirmed (a name with no address is never sent to); a 30-second
 * server-side hold, cancellable; never sent twice; every step an audit
 * event in the record; DEMO_MODE=1 sends nothing and says so.
 */
const fs = require('fs');
const path = require('path');

const SEND_HOLD_MS = Number(process.env.CLARUS_SEND_HOLD_MS || 30000);
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

const stamp = (record, type, detail, data) => {
    record.events.push({ at: new Date().toISOString(), type, detail, ...(data ? { data } : {}) });
};

const followUpWhen = (iso) =>
    new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' });

/** The owner pressed Send: validate, then mark it 'sending' (the caller holds it). */
const startSend = (record, update) => {
    const action = (record.actions || []).find((a) => a.id === update.actionId);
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
    let when;
    if (action.type === 'calendar') {
        const t = Date.parse(String(update.when || ''));
        if (Number.isNaN(t)) return { ok: false, status: 400, error: 'pick a time for the meeting' };
        if (t < Date.now() - 5 * 60000) return { ok: false, status: 400, error: 'that time is in the past' };
        when = new Date(t).toISOString();
    }
    const nameOf = (email) => ((action.recipients || []).find((r) => r.email && r.email.toLowerCase() === email) || {}).name || email;
    const final = addresses.map((email) => ({ name: nameOf(email), email }));
    const proposed = (action.recipients || []).map((r) => r.email && r.email.toLowerCase()).filter(Boolean).sort().join(',');
    if (proposed !== [...addresses].sort().join(',')) {
        stamp(record, 'action-recipients-edited', `Recipients confirmed for: ${action.title}`, { actionId: action.id, proposed: action.recipients, final });
    }
    action.recipientsFinal = final;
    if (when) action.when = when;
    action.status = 'sending';
    action.sendAt = new Date(Date.now() + SEND_HOLD_MS).toISOString();
    delete action.failureReason;
    return { ok: true };
};

const cancelSend = (record, actionId) => {
    const action = (record.actions || []).find((a) => a.id === actionId);
    if (!action) return { ok: false, status: 404, error: 'action not found' };
    if (action.status !== 'sending') return { ok: false, status: 409, error: action.status === 'sent' ? 'too late - it was already sent' : 'nothing is being sent' };
    action.status = 'approved';
    delete action.sendAt;
    stamp(record, 'action-send-cancelled', `Send cancelled: ${action.title}`, { actionId: action.id });
    return { ok: true };
};

const provenance = (meta, action) =>
    `\n\n-\nDrafted by Clarus from "${meta.meetingName}" and approved by ${meta.ownerName || 'the organiser'} before sending.${action.source ? `\nBecause: ${action.source}` : ''}`;

/** Sends ONE action to action.recipientsFinal. Updates it in place; returns audit events. Never throws. */
const deliverAction = async (action, meta, calendar) => {
    const events = [];
    const to = action.recipientsFinal || [];
    const fail = (why) => {
        action.status = 'send-failed';
        action.failureReason = why;
        delete action.sendAt;
        events.push({ type: 'action-send-failed', detail: `Not sent: ${action.title} - ${why}`, data: { actionId: action.id, recipients: to, reason: why } });
        console.log(`FOLLOW-UP >>> NOT SENT [${action.type}] ${action.title}: ${why}`);
    };
    try {
        // Same rule as the hub: demo mode is ON unless DEMO_MODE=0 (Railway sets 0).
        if ((process.env.DEMO_MODE ?? '1') !== '0') {
            fail('demo mode is on (set DEMO_MODE=0 to send for real) - nothing was sent');
        } else if (!to.length) {
            fail('no confirmed recipients with an email address');
        } else if (action.type === 'email') {
            const sent = await calendar.sendMail({ to: to.map((r) => r.email), subject: action.title, body: action.body + provenance(meta, action) });
            Object.assign(action, { status: 'sent', sentAt: new Date().toISOString(), sentAs: sent.from });
            delete action.sendAt;
            events.push({ type: 'action-sent', detail: `Email sent from ${sent.from} to ${to.map((r) => r.email).join(', ')}: ${action.title}`, data: { actionId: action.id, recipients: to, from: sent.from } });
            console.log(`FOLLOW-UP >>> email sent from ${sent.from} to ${to.length} recipient(s): ${action.title}`);
        } else if (action.type === 'calendar') {
            if (!action.when) throw new Error('no time was picked for the meeting');
            const booked = await calendar.createEvent({
                subject: action.title, body: action.body + provenance(meta, action), startIso: action.when,
                durationMinutes: action.suggestedDurationMinutes || 30, attendees: to,
            });
            Object.assign(action, {
                status: 'sent', sentAt: new Date().toISOString(), sentAs: booked.from,
                booked: { eventId: booked.eventId, webLink: booked.webLink, joinUrl: booked.joinUrl, provider: booked.provider },
            });
            delete action.sendAt;
            events.push({ type: 'action-sent', detail: `Meeting booked in ${booked.from}'s calendar for ${action.when}, invites to ${to.map((r) => r.email).join(', ')}${booked.joinUrl ? ' (with an online meeting link)' : ' (no online meeting link)'}: ${action.title}`,
                data: { actionId: action.id, recipients: to, from: booked.from, when: action.when, joinUrl: booked.joinUrl, provider: booked.provider } });
            console.log(`FOLLOW-UP >>> meeting booked by ${booked.from} for ${action.when}${booked.joinUrl ? ' with a Teams link' : ''}: ${action.title}`);
        } else {
            fail('only emails and meetings can be sent');
        }
    } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
    }
    return events;
};

/** Holds per record+action; the hub keeps them in memory. */
const timers = new Map();

/** Schedule the send after the hold; `load`/`save` read and write the record file. */
const schedule = (file, actionId, { load, save, calendar }) => {
    const key = `${file}#${actionId}`;
    clear(file, actionId);
    timers.set(key, setTimeout(async () => {
        timers.delete(key);
        const record = load(file);
        const action = record && (record.actions || []).find((a) => a.id === actionId);
        if (!record || !action || action.status !== 'sending') return; // cancelled meanwhile
        const events = await deliverAction(action, record, calendar);
        for (const e of events) stamp(record, e.type, e.detail, e.data);
        try { save(file, record); } catch (error) { console.error('Could not write the record after sending:', error); }
    }, SEND_HOLD_MS));
};

const clear = (file, actionId) => {
    const key = `${file}#${actionId}`;
    if (timers.has(key)) clearTimeout(timers.get(key));
    timers.delete(key);
};

/** A send left 'sending' by a restart (no timer) is marked failed, never left hanging. */
const recover = (file, record) => {
    if (!record || !(record.actions || []).some((a) => a.status === 'sending')) return false;
    if ([...timers.keys()].some((k) => k.startsWith(`${file}#`))) return false;
    for (const action of record.actions) {
        if (action.status !== 'sending') continue;
        action.status = 'send-failed';
        action.failureReason = 'the cockpit restarted before it was sent - nothing went out; press Send again';
        delete action.sendAt;
        stamp(record, 'action-send-failed', `Not sent (cockpit restarted): ${action.title}`, { actionId: action.id });
    }
    return true;
};

module.exports = { SEND_HOLD_MS, startSend, cancelSend, deliverAction, schedule, clear, recover, followUpWhen };
