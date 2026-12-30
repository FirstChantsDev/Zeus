import type { Condition } from '../../conditions';

/**
 * The owner telling Clarus, in the call, to add, change or remove a condition
 * ("Clarus, add a condition that we need sign-off from senior leaders").
 * OWNER ONLY, and only on an explicit instruction: gate.ts checks who spoke,
 * this file only works out what was asked.
 */

/** Free pre-filter: does the sentence even sound like a change to the board? */
// "condition" on its own too: live transcription turned "add a condition"
// into "other condition" (6 Dec). Only sentences said TO Clarus reach this,
// and the model still decides - an unclear one gets a question, not a guess.
const INSTRUCTION = /\b(add(?:ing)?|(?:another|one more|a new|an extra) decision|create|track|conditions?|change|edit|reword|rename|update|amend|remove|drop|delete|scrap|take (?:it |that |the [a-z ]{1,30})?off)\b/i;
export const looksLikeInstruction = (text: string) => INSTRUCTION.test(text);

export type Instruction =
    | { op: 'add', label: string, reply: string }
    | { op: 'edit', id: string, label: string, reply: string }
    | { op: 'remove', id: string, reply: string }
    /** Not a change Clarus will make: `reply` says why, or asks which one (null = say nothing) */
    | { op: 'none', reply: string | null };

/**
 * One API call turns the owner's words into one exact change. Anything
 * unclear comes back as op "none" with a question - it never guesses which
 * condition was meant, and never edits on a hunch.
 */
export async function interpretInstruction(text: string, conditions: Condition[], apiKey: string): Promise<Instruction> {
    const board = conditions.length
        ? conditions.map((c) => `- id "${c.id}" [${c.status}]: ${c.label}`).join('\n')
        : '(no conditions yet)';
    const system = [
        'Punctuation rule: NEVER use an em dash ("—") anywhere you write. Use a comma, full stop, or hyphen instead.',
        'You are Clarus, an agent openly sitting in a live meeting for its owner. The OWNER has just said',
        'something to you. You track a short list of conditions: outcomes the meeting must reach.',
        '',
        'Act ONLY on an explicit instruction to change that list:',
        '- add: "add a condition...", "also track whether...", "create another condition..."',
        '- edit: "change the vendor one to...", "reword the go-live condition as..."',
        '- remove: "drop the DPA one", "remove the budget condition", "take that off"',
        '',
        'Rules:',
        '- A label is a short outcome in the owner\'s own words, e.g. "Approval from senior leaders".',
        '- For edit and remove, "id" MUST be one of the ids below. If you cannot tell which one, use op',
        '  "none" and ask in "reply", naming the options. Never guess.',
        // The owner's word now settles a decision (Nudger: THE OWNER'S WORD SETTLES
        // IT), so "that's agreed" closes it through the normal judging - this
        // reply used to tell the owner "the room decides" instead (7 Dec).
        '- The owner stating or marking a decision ("the priority is the ledger, that\'s agreed", "mark',
        '  the date as decided") is NOT a change to the list: the owner\'s word closes it through the',
        '  normal judging. Use op "none" with reply null.',
        '- If it is not an instruction about the list at all, use op "none" with reply null.',
        '- "reply" is ONE short chat line for the room starting "[CLARUS]" confirming what you did, e.g.',
        '  "[CLARUS] Done: now tracking Approval from senior leaders."',
        '',
        'Reply with ONLY strict JSON on one line:',
        '{"op": "add"|"edit"|"remove"|"none", "id": "<id>"|null, "label": "..."|null, "reply": "[CLARUS] ..."|null}',
    ].join('\n');
    const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
            model: 'claude-opus-4-8',
            max_tokens: 300,
            system,
            messages: [{ role: 'user', content: `The owner said: "${text}"\n\nConditions now:\n${board}` }],
        }),
    });
    if (!response.ok) throw new Error(`Anthropic answered ${response.status}`);
    const data = await response.json() as { content?: Array<{ type: string, text?: string }> };
    const raw = (data.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').replace(/—/g, '-');
    const json = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
    const parsed = JSON.parse(json) as { op?: string, id?: string | null, label?: string | null, reply?: string | null };
    const reply = typeof parsed.reply === 'string' && parsed.reply.trim()
        ? (parsed.reply.trim().startsWith('[CLARUS]') ? parsed.reply.trim() : `[CLARUS] ${parsed.reply.trim()}`)
        : null;
    const known = (id: unknown) => typeof id === 'string' && conditions.some((c) => c.id === id);
    const label = typeof parsed.label === 'string' ? parsed.label.trim() : '';
    if (parsed.op === 'add' && label) return { op: 'add', label, reply: reply ?? `[CLARUS] Done: now tracking ${label}.` };
    if (parsed.op === 'edit' && known(parsed.id) && label) return { op: 'edit', id: parsed.id!, label, reply: reply ?? `[CLARUS] Done: changed it to ${label}.` };
    if (parsed.op === 'remove' && known(parsed.id)) return { op: 'remove', id: parsed.id!, reply: reply ?? '[CLARUS] Done: no longer tracking that.' };
    return { op: 'none', reply };
}

/** Is this name the meeting's owner? First names only: Orvaly says "Calvin", a brief may say "Calvin M". */
export const isOwner = (speaker: string | undefined, ownerName: string) => {
    const first = (s: string) => s.trim().split(/\s+/)[0].toLowerCase();
    return Boolean(speaker && ownerName.trim()) && first(speaker!) === first(ownerName);
};
