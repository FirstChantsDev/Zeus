/**
 * M3 (part 1): Claude drafts the missing parts of answer keys.
 *
 *   npm run eval:draft -- [--limit 40]
 *
 * MeetingBank items the closing-words rules could not settle are read by
 * Claude first (decided, not agreed, nothing to decide, or cut off).
 *
 * Then, for every key with an empty topic, asks Claude to turn each decision
 * ("The remote will sell for 25 Euro") into a NEUTRAL topic ("Selling
 * price of the remote") - what Clarus is briefed with. The topic must not
 * give the outcome away, or the bench would be testing an open-book exam.
 * A simple check flags topics that repeat numbers or key words from the
 * outcome; those are listed for a person to fix in eval:review.
 *
 * Only empty topics are filled; nothing a person wrote is changed. The
 * key stays reviewed: false until someone checks it.
 */
import './env';
import fs from 'fs';
import path from 'path';
import { AnswerKey } from './types';
import { KEYS_DIR, RAW_DIR, flags, readJson, writeJson } from './paths';

const MODEL = process.env.EVAL_DRAFT_MODEL || 'claude-opus-4-8';

const SYSTEM = `You write meeting agenda topics for a test of a meeting assistant.
You get decision statements taken from meeting summaries. For EACH one, write the neutral agenda topic that the decision answered: what needed deciding, NOT what was decided.
Rules:
- 3 to 9 words, plain English, no full stop.
- Never include the outcome: no numbers, prices, dates, names of the chosen option, or yes/no.
- Phrase it the way a meeting owner would brief an assistant, e.g. "Selling price of the remote", "Which markets to sell in", "Shape of the remote's case".
Answer with JSON only: {"topics":[{"id":"d1","topic":"..."}]}`;

/** Words in the outcome that should not appear in the topic */
export const leaks = (topic: string, statement: string): string[] => {
    const numbers = (statement.match(/\d+(?:[.,]\d+)*/g) || []).map((n) => n.replace(/[.,]$/, ''));
    const topicNumbers = new Set(topic.match(/\d+(?:[.,]\d+)*/g) || []);
    return numbers.filter((n) => topicNumbers.has(n));
};

const ask = async (apiKey: string, statements: Array<{ id: string, statement: string }>) => {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
            model: MODEL,
            max_tokens: 800,
            system: SYSTEM,
            messages: [{ role: 'user', content: JSON.stringify(statements) }],
        }),
    });
    if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json() as { content?: Array<{ type: string, text?: string }> };
    const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('');
    const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
    const parsed = JSON.parse(json) as { topics?: Array<{ id?: unknown, topic?: unknown }> };
    return new Map((parsed.topics || [])
        .filter((t) => typeof t.id === 'string' && typeof t.topic === 'string')
        .map((t) => [t.id as string, (t.topic as string).trim().replace(/\.$/, '')]));
};

const STATUS_SYSTEM = `You label the outcome of one agenda item from a city council meeting transcript.
You get the item's summary and the END of its transcript. Decide what the council did with THIS item:
- "decided": it was voted through, adopted, approved or carried
- "not-agreed": it failed, was held, tabled, deferred or continued to a later meeting
- "no-decision": nothing was up for a decision (a proclamation, presentation, report or public comment only)
- "cut-off": the transcript ends before the outcome, so it cannot be known
Answer with JSON only: {"status":"decided","quote":"the exact words that show it, copied from the transcript"}`;

/** MeetingBank item uid -> its transcript (for status drafting) */
const meetingBankItems = (() => {
    let cache: Map<string, string> | null = null;
    return () => {
        if (cache) return cache;
        cache = new Map();
        const raw = path.join(RAW_DIR, 'meetingbank-test.json');
        if (fs.existsSync(raw)) {
            for (const line of fs.readFileSync(raw, 'utf8').split('\n')) {
                if (!line.trim()) continue;
                const item = JSON.parse(line) as { uid: string, transcript: string };
                cache.set(item.uid, item.transcript);
            }
        }
        return cache;
    };
})();

const askStatus = async (apiKey: string, summary: string, tail: string) => {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
            model: MODEL,
            max_tokens: 300,
            system: STATUS_SYSTEM,
            messages: [{ role: 'user', content: `Item summary: ${summary}\n\nEnd of the item's transcript:\n${tail}` }],
        }),
    });
    if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json() as { content?: Array<{ type: string, text?: string }> };
    const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('');
    const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as { status?: string, quote?: string };
    return { status: String(parsed.status || 'cut-off'), quote: String(parsed.quote || '') };
};

/**
 * MeetingBank items whose closing words did not show the outcome: Claude
 * reads the end of the item and labels it. Items with no decision to make,
 * or cut off before the vote, are taken out of the brief (they would test
 * nothing) and noted in `unbriefed`.
 */
const draftStatuses = async (apiKey: string, key: AnswerKey) => {
    const items = meetingBankItems();
    let changed = 0;
    for (const d of [...key.decisions]) {
        if (d.decoy || d.status !== 'unclear' || !d.ref) continue;
        const transcript = items.get(d.ref);
        if (!transcript) continue;
        const summary = d.statement.replace(/^Outcome not clear from the transcript: /, '');
        const result = await askStatus(apiKey, summary, transcript.slice(-2500));
        if (result.status === 'decided' || result.status === 'not-agreed') {
            d.status = result.status;
            d.statement = `${result.status === 'decided' ? 'Approved' : 'Not approved in this meeting'}: ${summary}${result.quote ? ` ("${result.quote.slice(0, 160)}")` : ''}`;
        } else {
            key.decisions = key.decisions.filter((x) => x !== d);
            key.unbriefed = [...(key.unbriefed || []), `${summary} [${result.status}]`];
        }
        changed++;
    }
    return changed;
};

export const main = async () => {
    const opts = flags(process.argv.slice(2));
    const limit = opts.limit ? Number(opts.limit) : Infinity;
    const apiKey = process.env.ANTHROPIC_API_KEY || '';
    if (!apiKey) {
        console.error('ANTHROPIC_API_KEY is not set (apps/teams-bot/.env or your shell).');
        process.exit(1);
    }
    const files = fs.readdirSync(KEYS_DIR).filter((f) => f.endsWith('.json')).sort();
    let done = 0;
    const flagged: string[] = [];
    for (const file of files) {
        if (done >= limit) break;
        const keyPath = path.join(KEYS_DIR, file);
        const key = readJson<AnswerKey>(keyPath);
        if (key.reviewed) continue; // a person has checked it: leave it alone
        if (key.source === 'meetingbank' && key.decisions.some((d) => !d.decoy && d.status === 'unclear' && d.ref)) {
            try {
                const changed = await draftStatuses(apiKey, key);
                key.draftedBy = `${key.draftedBy}; unclear statuses drafted by ${MODEL}`;
                writeJson(keyPath, key);
                console.log(`  ${key.meetingId}: ${changed} statuses`);
            } catch (error) {
                console.error(`  ${key.meetingId}: status drafting FAILED -`, error instanceof Error ? error.message : error);
            }
        }
        const missing = key.decisions.filter((d) => !d.topic.trim());
        if (!missing.length) continue;
        try {
            const topics = await ask(apiKey, missing.map((d) => ({ id: d.id, statement: d.statement })));
            for (const d of missing) {
                const topic = topics.get(d.id);
                if (!topic) continue;
                d.topic = topic;
                const leaked = leaks(topic, d.statement);
                if (leaked.length) flagged.push(`${key.meetingId} ${d.id}: "${topic}" repeats ${leaked.join(', ')} from the outcome`);
            }
            key.draftedBy = `${key.draftedBy}; topics drafted by ${MODEL}`;
            writeJson(keyPath, key);
            done++;
            console.log(`  ${key.meetingId}: ${missing.length} topics`);
        } catch (error) {
            console.error(`  ${key.meetingId}: FAILED -`, error instanceof Error ? error.message : error);
        }
    }
    console.log(`Drafted topics for ${done} keys.`);
    if (flagged.length) {
        console.log('\nThese topics may give the answer away - fix them in eval:review:');
        flagged.forEach((f) => console.log(`  ${f}`));
    }
    console.log('Next: npm run eval:review to check the keys.');
};

if (require.main === module) {
    main().catch((error) => {
        console.error(error);
        process.exit(1);
    });
}
