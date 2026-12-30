import type { Condition } from '../../conditions';

/**
 * The safety net under the phrase matching (21 Dec: the owner had to ask twice
 * five times, mostly because nothing matched and Clarus said nothing). One
 * small model call, only when the owner clearly spoke TO Clarus and no rule
 * recognised it. It picks what they want, or writes one honest line.
 */
export type Understood = { want: 'recap' | 'canvas' | 'change' | 'close' | 'followups' | 'ledger' | 'document' | 'none', reply: string };

const WANTS = ['recap', 'canvas', 'change', 'close', 'followups', 'ledger', 'document', 'none'];

export const understandRequest = async (text: string, conditions: Condition[], apiKey: string): Promise<Understood | null> => {
    const system = [
        'You are Clarus, an agent in a live meeting that tracks its owner\'s decisions. The owner just said',
        'something to you, through imperfect speech-to-text. Decide what they want.',
        'Pick "want":',
        '- "recap": the state of the decisions in THIS meeting.',
        '- "canvas": put the decision board on the shared Canvas, or update it.',
        '- "change": add, reword or remove something you track.',
        '- "close": mark a decision as closed or settled.',
        '- "followups": draft or send emails or meeting invites.',
        '- "ledger": what was decided in EARLIER meetings.',
        '- "document": read or answer from a shared document.',
        '- "none": anything else: thanks, small talk, talking about you, or something you cannot do.',
        'If "none" and they asked for something you cannot do or could not make out, set "reply" to one short',
        'plain line saying so, starting "[CLARUS] ". Never pretend you did it. If nothing was asked of you',
        '(thanks, a comment, a hello), "reply" is "". For every other want "reply" is "".',
        '',
        `Decisions you track: ${conditions.map((c) => `${c.label} (${c.status})`).join('; ') || 'none'}`,
        '',
        'Reply with ONLY strict JSON: {"want":"...","reply":"..."}',
    ].join('\n');
    const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-opus-4-8', max_tokens: 200, system, messages: [{ role: 'user', content: text }] }),
    });
    if (!response.ok) return null;
    const data = await response.json() as { content?: Array<{ type: string, text?: string }> };
    const raw = (data.content ?? []).map((b) => b.text ?? '').join('').replace(/\u2014/g, '-');
    try {
        const parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as { want?: unknown, reply?: unknown };
        if (typeof parsed.want !== 'string' || !WANTS.includes(parsed.want)) return null;
        return { want: parsed.want as Understood['want'], reply: typeof parsed.reply === 'string' ? parsed.reply.trim() : '' };
    } catch { return null; }
};
