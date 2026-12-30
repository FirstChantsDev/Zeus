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
const RECAP_WORDS = "(recap|sum ?up|summar(?:y|ise|ize)|where are we|how are we (?:doing|getting on)|status|all (?:the |our |of the )?decisions"
    + "|what are (?:the |our )?(?:decisions|conditions)|decisions (?:that )?(?:we |I )?(?:still )?(?:need|have|got|want|are going) to (?:make|take|reach)"
    + "|what (?:do|should|must) we (?:still )?(?:need to |have to )?(?:decide|agree)|what are we (?:deciding|tracking)|what (?:are|is) (?:you|clarus) tracking"
    + "|(?:the|our|today'?s) agenda|what'?s (?:still )?(?:open|left)|(?:anything|what) (?:is |'s )?(?:still )?(?:open|left open)|(?:still|left) open)";

// Live transcription misheard "Clarus" as "Clarice" and "Claris" (4 Dec), and
// Orvaly then did not flag the line as addressed either. Accept those
// mishearings - but only when SAID TO someone ("Clarice, can you recap"),
// because Clarice is also a real colleague's name: "Clarice from finance will
// send the status" must not post a recap.
// 12 Dec, real Orvaly: also "Klaus" and "Claris" for "Clarus".
export const MISHEARD_CLARUS = '(?:[ck]lar(?:a|e|ice|ace|isse?|is|es|ys|os|as|iss|ence|us)|[ck]laus|clorus|clarence|taras)';

/** Calvin's coding agent, "Boris", sits in the same call (21 Dec): words said to it are not for Clarus. */
const BORIS = '(?:bor+is|bor[aeou]s|burr?is|morris|doris|norris|horace)';
export const saysToBoris = (text: string) =>
    new RegExp(`^\\W*(?:(?:hey|hi|ok(?:ay)?|so|um|uh|and|right|yes|yeah|thanks|then|now)\\W+){0,3}${BORIS}\\b|\\b${BORIS}\\s*[,?]|\\b(?:ask|tell)\\s+${BORIS}\\b`, 'i').test(text)
    && !new RegExp(`\\b(?:clarus|${MISHEARD_CLARUS})\\b`, 'i').test(text);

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
    String.raw`\b(what|why|when|who|how)\b[^?.!]{0,40}\b(decide[ds]?|agree[ds]?|chose|chosen|choose|pick(?:ed)?|settle[ds]?|move[ds]?|change[ds]?|land(?:ed)?|go with|went with)\b`,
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

// Twice on 12 Dec (real Orvaly) a natural question about the decisions went
// unanswered because it wasn't on a list of phrases: "what are the decisions
// that we need to make on this call", "what decisions have been made on this
// call so far". So the rule is general: a QUESTION or ask that talks about
// decisions (made, being made, still to make) is a recap of this call -
// unless it points at an earlier meeting or names a topic ("what did we
// decide about the vendor?"), which the ledger answers.
const DECISION_TALK = /\b(decisions?|decided|decide|deciding|undecided|agreed|agree|agreeing|agreements?|settled|settle|resolved|unresolved|closed|outstanding|open|pending|remaining|left|agenda|items?|conditions?|points?|tracking|locked|confirmed|sorted|done)\b/i;
const ASKING = /\?|\b(what|what'?s|which|how many|how much|any|anything|where|list|tell|give|remind|run (?:us |me )?through|go (?:through|over)|update|summar\w*|recap|status|show)\b/i;
const EARLIER_MEETING = /\b(last time|last (?:week|month|meeting|call)|previous(?:ly)?|earlier (?:meeting|call)|before today|in the past|past meetings?|other meetings?|history|ledger|back (?:in|when))\b/i;
const NAMES_A_TOPIC = /\b(decide[ds]?|agree[ds]?|chose|chosen|choose|pick(?:ed)?|settle[ds]?|land(?:ed)?|go(?:ing)? with|went with)\b[^.?!]{0,12}\b(about|on|for|regarding|with)\s+(?!this (?:call|meeting)\b|today\b|so far\b)\w/i;
// Changes to the list and questions about a document go elsewhere.
const CHANGES_THE_LIST = /\b(add(?:ing)?|(?:another|one more|a new|an extra) (?:decision|condition)|create|remove|drop|delete|change|edit|rename|reword|amend|scrap|put)\b/i;
const ABOUT_A_DOCUMENT = /\b(documents?|docs?|scope|files?|roadmap|deck|proposal|spec|brief|write-?up)\b[^.?!]{0,25}\b(say|says|said|mention|mentions|cover|covers)\b/i;

export const classifyRequest = (text: string): 'recap' | 'ledger' | null => {
    if (STILL_TO_DECIDE.test(text) && asksForRecap(text)) return 'recap';
    if (!CHANGES_THE_LIST.test(text) && !ABOUT_A_DOCUMENT.test(text) && DECISION_TALK.test(text) && ASKING.test(text)) {
        if (THIS_CALL.test(text)) return 'recap';
        return EARLIER_MEETING.test(text) || NAMES_A_TOPIC.test(text) ? 'ledger' : 'recap';
    }
    if (LEDGER_QUESTION.test(text)) return THIS_CALL.test(text) ? 'recap' : 'ledger';
    return asksForRecap(text) ? 'recap' : null;
};

/**
 * Speech-to-text writes "Clarus" a dozen ways: Clace, Clar, Cars, Class, Cris,
 * Faris, Paris, Laras (all 21 Dec). Listing them never catches up, so: a
 * word shaped like "Clarus", at the start of a request, is Clarus. Only when a
 * request follows, and never when it is someone actually in the call.
 */
const SHAPED_LIKE_CLARUS = /^(?:[ckg]?l+[ae]+r*[aeiou]*[sc]+e?|[ckg]l+[ae]+r+[aeiou]*[sc]*e?|[cfp]ari?s|[cfp]aris|c+h?ris|class|[ckg]laus|[ckg]?lar+[aeiou]*s?)$/i;
const A_REQUEST = /^(?:\W|\b(?:please|um+|uh+|er+)\b)*(?:(?:can|could|would|will|did|do) (?:you|we)|you (?:wanna|want to|can|could))\b|^(?:\W|\b(?:please|um+|uh+|er+)\b)*(?:please|put|add|update|show|give|tell|close|mark|recap|summari[sz]e|remove|change|send|book|read|list|track|what|where|which|who|how|did you|do we|are we)\b/i;
export const heardAsClarus = (text: string, people: string[] = []): string | null => {
    const m = /^(\W*(?:(?:hey|hi|ok(?:ay)?|so|yeah|yes|and|um+|uh+|right|thanks|now)\W+){0,4})([a-z']+)\b[\s,.!?-]*([\s\S]*)$/i.exec(text.trim());
    if (!m || !SHAPED_LIKE_CLARUS.test(m[2]) || !A_REQUEST.test(m[3])) return null;
    if (people.some((p) => p.trim().split(/\s+/)[0].toLowerCase() === m[2].toLowerCase())) return null;
    return `${m[1]}Clarus, ${m[3]}`;
};

/** "Clarus, close that decision", "you can close our last decision now", "mark that as done" */
export const asksToClose = (text: string) =>
    /\b(?:close|mark|tick)\b[^.?!]{0,40}\b(?:decisions?|conditions?|that|it|one|off|closed|done|decided)\b/i.test(text)
    && !/\b(?:don'?t|do not|not yet|open|reopen)\b/i.test(text);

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

/** Orvaly writes names it is unsure of as "Claris [sounds like Clarus]". */
export const heardNames = (text: string) => text.replace(/\b[\p{L}'-]+ \[sounds like ([^\]]{1,40})\]/gu, '$1');

/**
 * Words FOR Clarus, not about it. On 30 Dec "Clarus always knows what the
 * transcript is" and "they can just send Clarus into those calls" each set off
 * a recap nobody wanted. The name has to open the sentence and be followed by
 * something asked, or close a sentence that asks something.
 */
const ABOUT_IT = /^\s+(?:is|isn'?t|was|has|had|will|would|should|could|might|may|always|never|also|really|just|kind|sort|knows?|works?|needs?|wants?|fits?|joins?|joined|joining|being|and|or|as|in|into|to|for|on|with|from|that|which|who|can(?! (?:you|we|i)\b)|does(?!n'?t)|did(?! (?:you|we)\b)|'s|\u2019s)\b/i;
export const askedOfClarus = (text: string, callName = 'clarus') => {
    const name = callName.toLowerCase() === 'clarus' ? `(?:clarus|${MISHEARD_CLARUS})` : callName;
    const opens = new RegExp(`(?:^|[.!?]\\s*)\\W*(?:(?:hey|hi|ok|okay|so|and|right|yes|yeah|no|actually|um+|uh+|please|thanks|now)[,.]?\\s+){0,3}${name}\\b`, 'ig');
    for (const m of text.trim().matchAll(opens)) if (!ABOUT_IT.test(text.trim().slice(m.index! + m[0].length))) return true;
    const last = text.trim().split(/(?<=[.!?])\s+/).pop() ?? '';
    return new RegExp(`\\b${name}\\s*[?.!]*$`, 'i').test(last) && (A_REQUEST.test(last) || /^\W*(?:yes|yeah|yep|no|nope|ok(?:ay)?|sure|correct|stop|recap)\b/i.test(last) || new RegExp(`,\\s*${name}\\s*[?.!]*$`, 'i').test(last));
};

/** The question with the name in front taken off, for the ledger's word match. */
export const ledgerQuestion = (text: string, callName = 'clarus') =>
    text.replace(new RegExp(`^[\\s\\S]*\\b(?:${callName}|${MISHEARD_CLARUS})\\b[\\s,.!?]*`, 'i'), '').trim() || text.trim();

export const buildRecap = (conditions: Condition[]): string => {
    if (!conditions.length) return "I haven't been given any decisions to track yet.";
    const line = (c: Condition) => {
        // One short line each (Evan's scores, 21 Dec: posts had grown four times
        // longer). The reasons and quotes are on the board and in the ledger.
        const note = (c.note ?? '').trim();
        const short = note.length > 90 ? `${note.slice(0, 90).replace(/\s+\S*$/, '')}...` : note;
        if (c.status === 'closed') return `Decided: ${c.label}${short ? ` - ${short}` : ''}`;
        if (c.status === 'held') return `Not final yet: ${c.label} - waiting on ${c.heldOn ?? 'a condition'}`;
        return `Still open: ${c.label}`;
    };
    const closed = conditions.filter((c) => c.status === 'closed').length;
    return [`Recap: ${closed} of ${conditions.length} decisions closed.`, ...conditions.map(line)].join('\n');
};
