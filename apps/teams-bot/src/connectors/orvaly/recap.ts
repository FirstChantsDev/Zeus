import type { Condition } from '../../conditions';

/**
 * "Clarus, recap" - a plain list of where every decision stands, built from
 * the live board with no API call, so it works even if the model is slow or
 * Orvaly only passes Clarus lines addressed to it.
 */
// "summarize" / "summarise" are how people actually asked on the live call
// (4 Dec) - "summary" alone missed it, and the request went unanswered.
// "could you just confirm if all the decisions of this call have been closed
// now?" (7 Dec) got no answer: it is a recap in other words. These need no
// model call, so they still work when the API credit has run out.
// "Clarus, what are the decisions that we need to make on this call?" was
// asked four times on the 12 Dec practice call and got no answer: the
// natural ways of asking what is still to decide are recaps too.
const RECAP_WORDS = "(recap|sum ?up|summar(?:y|ise|ize)|where are we|status|all (?:the |our |of the )?decisions"
    + "|what are (?:the |our )?(?:decisions|conditions)|decisions (?:that )?(?:we |I )?(?:still )?(?:need|have|got|want|are going) to (?:make|take|reach)"
    + "|what (?:do|should|must) we (?:still )?(?:need to |have to )?(?:decide|agree)|what are we (?:deciding|tracking)|what (?:are|is) (?:you|clarus) tracking"
    + "|(?:the|our|today'?s) agenda|what'?s (?:still )?(?:open|left)|(?:anything|what) (?:is |'s )?(?:still )?(?:open|left open)|(?:still|left) open)";

// Live transcription misheard "Clarus" as "Clarice" and "Claris" (4 Dec), and
// Orvaly then did not flag the line as addressed either. Accept those
// mishearings - but only when SAID TO someone ("Clarice, can you recap"),
// because Clarice is also a real colleague's name: "Clarice from finance will
// send the status" must not post a recap.
// 12 Dec, real Orvaly: also "Klaus" and "Claris" for "Clarus".
export const MISHEARD_CLARUS = '(?:clar(?:ice|isse|is|es)|[ck]laus|clorus)';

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

/**
 * "Clarus, what did we decide about the go-live?" is a question for the
 * LEDGER - every past meeting - not a recap of this one.
 */
const LEDGER_QUESTION = new RegExp([
    String.raw`\b(what|why|when|who|how)\b[^?.!]{0,40}\b(decide[ds]?|agree[ds]?|chose|chosen|choose|pick(?:ed)?|settle[ds]?|move[ds]?|change[ds]?|land(?:ed)?)\b`,
    String.raw`\b(last time|last week|last month|last meeting|previous(?:ly)?|earlier meeting|remind me)\b`,
    String.raw`\bwhat'?s the (?:latest|decision) on\b`,
].join('|'), 'i');
// The ledger is written only when a meeting ENDS, so it cannot answer for the
// call still running: "what have we decided so far" is a recap.
const THIS_CALL = /\b(so far|this call|this meeting|today)\b/i;

/** Which request a sentence said to Clarus is, if any. */
// "What do we still need to decide?" looks like a ledger question ("what...
// decide") but asks about what is still ahead: that is this call's board.
const STILL_TO_DECIDE = /\b(need|needs|have|has|got|still|going|want) to (decide|agree|settle|choose|pick|make)\b|\bstill (?:to )?(?:be )?decided\b/i;

// "Claris, what decisions have been made on this call so far." (12 Dec, real
// Orvaly) matched nothing and went unanswered. Any question about the
// decisions is a recap - unless it points at an earlier meeting.
const ASKS_ABOUT_DECISIONS = /\b(what|which|any|how many)\b[^.?!]{0,30}\b(decisions?|conditions?)\b/i;

export const classifyRequest = (text: string): 'recap' | 'ledger' | null => {
    if (STILL_TO_DECIDE.test(text) && asksForRecap(text)) return 'recap';
    if (ASKS_ABOUT_DECISIONS.test(text)) return LEDGER_QUESTION.test(text) && !THIS_CALL.test(text) ? 'ledger' : 'recap';
    if (LEDGER_QUESTION.test(text)) return THIS_CALL.test(text) ? 'recap' : 'ledger';
    return asksForRecap(text) ? 'recap' : null;
};

/** Does a transcript line say Clarus's name (or a mishearing said TO it)? */
export const namesAgent = (text: string, callName = 'clarus') =>
    new RegExp(`\\b${callName}\\b`, 'i').test(text)
    || (callName.toLowerCase() === 'clarus' && new RegExp(`\\b${MISHEARD_CLARUS}\\s*[,.!?]`, 'i').test(text));

/**
 * Said TO Clarus, not just mentioning it: the name opens a sentence ("Clarus,
 * ...", "Hey Clarus, ...", "So, Clarus, ...") or closes one (", Clarus?"). Live
 * on 7 Dec the founder said "preliminary scores for Clarus as well... our
 * previous calls" and "any specific additions for Clarus, please do add it"
 * to HIS agent; Clarus answered both - a ledger reply and "Only Calvin can
 * change what I'm tracking".
 */
export const saysToClarus = (text: string, callName = 'clarus') => {
    const name = callName.toLowerCase() === 'clarus' ? `(?:clarus|${MISHEARD_CLARUS})` : callName;
    return new RegExp(`(^|[.!?]\\s*)((hey|hi|ok|okay|so|and|right|yeah|actually)[,]?\\s+)?${name}\\b`, 'i').test(text.trim())
        || new RegExp(`,\\s*${name}\\s*[?.!]?\\s*$`, 'i').test(text.trim());
};

/** The question with the name in front taken off, for the ledger's word match. */
export const ledgerQuestion = (text: string, callName = 'clarus') =>
    text.replace(new RegExp(`^[\\s\\S]*\\b(?:${callName}|${MISHEARD_CLARUS})\\b[\\s,.!?]*`, 'i'), '').trim() || text.trim();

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
