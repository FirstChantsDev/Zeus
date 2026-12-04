import type { Condition } from '../../conditions';

/**
 * "Clarus, recap" - a plain list of where every decision stands, built from
 * the live board with no API call, so it works even if the model is slow or
 * Orvaly only passes Clarus lines addressed to it.
 */
// "summarize" / "summarise" are how people actually asked on the live call
// (4 Dec) - "summary" alone missed it, and the request went unanswered.
const RECAP_WORDS = '(recap|sum ?up|summar(?:y|ise|ize)|where are we|status)';

// Live transcription misheard "Clarus" as "Clarice" and "Claris" (4 Dec), and
// Orvaly then did not flag the line as addressed either. Accept those
// mishearings - but only when SAID TO someone ("Clarice, can you recap"),
// because Clarice is also a real colleague's name: "Clarice from finance will
// send the status" must not post a recap.
const MISHEARD_CLARUS = 'clar(?:ice|isse|is)';

export const isRecapRequest = (text: string, callName = 'clarus') =>
    new RegExp(`\\b${callName}\\b[\\s\\S]{0,40}\\b${RECAP_WORDS}\\b`, 'i').test(text)
    || (callName.toLowerCase() === 'clarus'
        && new RegExp(`\\b${MISHEARD_CLARUS}\\s*[,.!?][\\s\\S]{0,40}\\b${RECAP_WORDS}\\b`, 'i').test(text))
    || new RegExp(`^\\s*(recap|sum ?up|summar(?:y|ise|ize))\\b`, 'i').test(text);

/**
 * For Orvaly's addressed sentences: Orvaly has ALREADY decided the words
 * were for the agent, so only the request matters - not whether the
 * transcript spelled the name right.
 */
export const asksForRecap = (text: string) => new RegExp(`\\b${RECAP_WORDS}\\b`, 'i').test(text);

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
