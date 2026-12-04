import type { Condition } from '../../conditions';

/**
 * "Clarus, recap" - a plain list of where every decision stands, built from
 * the live board with no API call, so it works even if the model is slow or
 * Orvaly only passes Clarus lines addressed to it.
 */
export const isRecapRequest = (text: string, callName = 'clarus') =>
    new RegExp(`\\b${callName}\\b[\\s\\S]{0,40}\\b(recap|sum ?up|summary|where are we|status)\\b`, 'i').test(text)
    || /^\s*(recap|sum ?up)\b/i.test(text);

export const buildRecap = (conditions: Condition[]): string => {
    if (!conditions.length) return "I haven't been given any decisions to track yet.";
    const line = (c: Condition) => {
        if (c.status === 'closed') return `Decided: ${c.label}${c.note ? ` - ${c.note}` : ''}${c.rationale ? ` (reason: ${c.rationale})` : ''}`;
        if (c.status === 'held') return `Not final yet: ${c.label} - waiting on ${c.heldOn ?? 'a condition'}`;
        return `Still open: ${c.label}`;
    };
    const closed = conditions.filter((c) => c.status === 'closed').length;
    return [`Recap: ${closed} of ${conditions.length} decisions closed.`, ...conditions.map(line)].join('\n');
};
