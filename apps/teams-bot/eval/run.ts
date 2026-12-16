/**
 * M4-M5: run the bench and save the result.
 *
 *   npm run eval:run -- [--source ami|meetingbank|all] [--split tune|holdout|all]
 *                       [--limit 20] [--every 15] [--reviewed-only] [--concurrency 2]
 *                       [--price-in 5 --price-out 25] [--mock]
 *
 * For each meeting with a briefed key: replay it through Clarus, score the
 * ledger against the key, then write runs/<time>/results.json and
 * summary.md (scores, cost, time, and every miss). Each run records the
 * git commit and a fingerprint of Clarus's brain (Nudger.ts + ledger-core.js),
 * so two runs can be compared knowing exactly what changed.
 *
 * Quote ONLY --split holdout scores. Tune on --split tune.
 * --mock uses a fake model (no API key, no cost) to check the plumbing.
 */
import './env';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execSync } from 'child_process';
import { AnswerKey, Transcript } from './types';
import { KEYS_DIR, RUNS_DIR, TRANSCRIPTS_DIR, flags, isHoldout, readJson, stem, writeJson } from './paths';
import { replayMeeting } from './replay';
import { MeetingScore, Totals, scoreMeeting, summarise } from './score';

const opts = flags(process.argv.slice(2));
const source = String(opts.source || 'all');
const split = String(opts.split || 'tune');
const limit = opts.limit ? Number(opts.limit) : Infinity;
const every = opts.every ? Number(opts.every) : 15;
const concurrency = opts.concurrency ? Number(opts.concurrency) : 2;
const mock = Boolean(opts.mock);
const priceIn = opts['price-in'] ? Number(opts['price-in']) : NaN;
const priceOut = opts['price-out'] ? Number(opts['price-out']) : NaN;

/** Counts tokens on every Anthropic call; in --mock mode answers them itself. */
const usage = { inputTokens: 0, outputTokens: 0, calls: 0, errors: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes('api.anthropic.com')) return realFetch(input, init);
    usage.calls++;
    if (mock) return mockAnswer(init);
    const res = await realFetch(input, init);
    if (!res.ok) usage.errors++;
    try {
        const body = await res.clone().json() as { usage?: { input_tokens?: number, output_tokens?: number } };
        usage.inputTokens += body.usage?.input_tokens || 0;
        usage.outputTokens += body.usage?.output_tokens || 0;
    } catch { /* not JSON - counted as an error above if it failed */ }
    return res;
}) as typeof fetch;

/** Fake model for --mock: closes the first condition, quoting the newest line. */
const mockAnswer = (init?: Parameters<typeof fetch>[1]) => {
    const body = JSON.parse(String(init?.body || '{}')) as { messages?: Array<{ content: string }> };
    const convo = body.messages?.[0]?.content || '';
    const last = convo.trim().split('\n').pop() || 'Speaker: okay';
    const [speaker, ...rest] = last.split(': ');
    const decision = {
        conditions: [{ id: 'c0', status: 'closed', reason: 'Agreed (mock)', why: 'Mock model', evidence: [{ speaker, quote: rest.join(': ') }] }],
        nudge: null, reasonAsk: null, mention: null,
    };
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(decision) }], usage: { input_tokens: 0, output_tokens: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } });
};

const fingerprint = () => {
    const files = ['../src/lib/Nudger.ts', '../src/lib/ledger-core.js'].map((f) => fs.readFileSync(path.join(__dirname, f)));
    const brain = crypto.createHash('sha256').update(Buffer.concat(files)).digest('hex').slice(0, 12);
    let commit = 'unknown';
    let dirty = false;
    try {
        commit = execSync('git rev-parse --short HEAD', { cwd: __dirname }).toString().trim();
        dirty = execSync('git status --porcelain -- ../src', { cwd: __dirname }).toString().trim().length > 0;
    } catch { /* not a git checkout */ }
    return { commit, dirty, brain };
};

const pct = (x: number) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : 'n/a');

const main = async () => {
    const apiKey = process.env.ANTHROPIC_API_KEY || '';
    if (!apiKey && !mock) {
        console.error('ANTHROPIC_API_KEY is not set. Put it in apps/teams-bot/.env or your shell, or use --mock to test the plumbing.');
        process.exit(1);
    }
    const keyFiles = fs.existsSync(KEYS_DIR) ? fs.readdirSync(KEYS_DIR).filter((f) => f.endsWith('.json')).sort() : [];
    const chosen: Array<{ key: AnswerKey, transcript: Transcript }> = [];
    let skippedNoTopics = 0;
    let skippedNoTranscript = 0;
    for (const file of keyFiles) {
        const key = readJson<AnswerKey>(path.join(KEYS_DIR, file));
        if (source !== 'all' && key.source !== source) continue;
        if (opts['reviewed-only'] && !key.reviewed) continue;
        const holdout = isHoldout(key.meetingId);
        if (split === 'tune' && holdout) continue;
        if (split === 'holdout' && !holdout) continue;
        if (!key.decisions.some((d) => d.topic.trim())) { skippedNoTopics++; continue; }
        const tFile = path.join(TRANSCRIPTS_DIR, `${stem(key.meetingId)}.json`);
        if (!fs.existsSync(tFile)) { skippedNoTranscript++; continue; }
        chosen.push({ key, transcript: readJson<Transcript>(tFile) });
        if (chosen.length >= limit) break;
    }
    if (skippedNoTopics) console.log(`Skipped ${skippedNoTopics} keys with no topics yet - run npm run eval:draft first.`);
    if (skippedNoTranscript) console.log(`Skipped ${skippedNoTranscript} keys whose transcript is missing - run the loaders.`);
    if (!chosen.length) {
        console.log('Nothing to run.');
        return;
    }
    const reviewed = chosen.filter((c) => c.key.reviewed).length;
    console.log(`Running ${chosen.length} meetings (${reviewed} with checked keys, ${chosen.length - reviewed} drafts), split=${split}, judging every ${every} lines${mock ? ', MOCK model' : ''}.`);

    const version = fingerprint();
    const started = new Date();
    const scores: Array<MeetingScore & { judgeCalls: number, seconds: number, reviewed: boolean, source: string }> = [];
    const queue = [...chosen];
    const worker = async () => {
        for (let item = queue.shift(); item; item = queue.shift()) {
            const { key, transcript } = item;
            try {
                const replay = await replayMeeting({ transcript, key, apiKey: apiKey || 'mock', every });
                const score = scoreMeeting(key, replay, transcript);
                scores.push({ ...score, judgeCalls: replay.judgeCalls, seconds: replay.seconds, reviewed: key.reviewed, source: key.source });
                const c = score.counts;
                console.log(`  ${key.meetingId}: caught ${c.caught}/${c.real}, false ${c.falseEntries}, status ${c.statusRight}/${c.scored} (${replay.judgeCalls} calls, ${Math.round(replay.seconds)}s)`);
            } catch (error) {
                console.error(`  ${key.meetingId}: FAILED -`, error instanceof Error ? error.message : error);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));

    const totals: Totals = scores.reduce((t, s) => {
        for (const k of Object.keys(s.counts) as Array<keyof MeetingScore['counts']>) t[k] += s.counts[k];
        t.meetings++;
        t.judgeCalls += s.judgeCalls;
        t.seconds += s.seconds;
        return t;
    }, { real: 0, caught: 0, logged: 0, falseEntries: 0, statusRight: 0, scored: 0, proofChecked: 0, proofReal: 0, deciderChecked: 0, deciderReal: 0, meetings: 0, judgeCalls: 0, seconds: 0, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
    const summary = summarise(totals);
    const bySource = ['ami', 'meetingbank', 'own'].map((src) => {
        const subset = scores.filter((s) => s.source === src);
        if (!subset.length) return null;
        const t = subset.reduce((acc, s) => {
            for (const k of Object.keys(s.counts) as Array<keyof MeetingScore['counts']>) acc[k] += s.counts[k];
            return acc;
        }, { real: 0, caught: 0, logged: 0, falseEntries: 0, statusRight: 0, scored: 0, proofChecked: 0, proofReal: 0, deciderChecked: 0, deciderReal: 0, meetings: subset.length, judgeCalls: 0, seconds: 0, inputTokens: 0, outputTokens: 0 });
        return { source: src, meetings: subset.length, ...summarise(t) };
    }).filter(Boolean);
    const cost = Number.isFinite(priceIn) && Number.isFinite(priceOut)
        ? (usage.inputTokens * priceIn + usage.outputTokens * priceOut) / 1e6 : null;

    const runId = started.toISOString().replace(/[:.]/g, '-');
    const dir = path.join(RUNS_DIR, runId);
    writeJson(path.join(dir, 'results.json'), {
        runId, version, settings: { source, split, every, limit: Number.isFinite(limit) ? limit : null, mock, reviewedOnly: Boolean(opts['reviewed-only']) },
        usage, costUsd: cost, totals, summary, bySource, meetings: scores,
    });

    const misses = scores.flatMap((s) => s.rows.filter((r) => r.miss || r.proofReal === false || r.deciderReal === false)
        .map((r) => `| ${s.meetingId} | ${r.topic.replace(/\|/g, '/')} | ${r.expected}${r.decoy ? ' (decoy)' : ''} | ${r.got} | ${[r.miss, r.proofReal === false ? 'quote not in transcript' : '', r.deciderReal === false ? 'decider did not speak' : ''].filter(Boolean).join(', ')} |`));
    const md = [
        `# Test bench run ${runId}`,
        '',
        `Commit ${version.commit}${version.dirty ? ' (with uncommitted changes)' : ''}, Clarus brain ${version.brain}. Split: **${split}**. Judged every ${every} lines.${mock ? ' **MOCK model - scores mean nothing.**' : ''}`,
        `${totals.meetings} meetings (${scores.filter((s) => s.reviewed).length} with checked keys), ${totals.scored} topics, ${totals.real} real decisions.`,
        '',
        '| Score | Result |',
        '| --- | --- |',
        `| Decisions caught | ${pct(summary.caught)} (${totals.caught}/${totals.real}) |`,
        `| Logged entries that were real (precision) | ${pct(summary.precision)} (${totals.falseEntries} false) |`,
        `| Right status | ${pct(summary.statusRight)} (${totals.statusRight}/${totals.scored}) |`,
        `| Proof quotes found in transcript | ${pct(summary.proofReal)} (${totals.proofReal}/${totals.proofChecked}) |`,
        `| Named decider actually spoke | ${pct(summary.deciderReal)} (${totals.deciderReal}/${totals.deciderChecked}) |`,
        '',
        `Model calls: ${usage.calls} (${usage.errors} errors). Tokens: ${usage.inputTokens.toLocaleString()} in, ${usage.outputTokens.toLocaleString()} out.${cost !== null ? ` Estimated cost: $${cost.toFixed(2)}.` : ' Add --price-in and --price-out (USD per million tokens) for a cost estimate.'} Time: ${Math.round((Date.now() - started.getTime()) / 1000)}s.`,
        '',
        ...(bySource.length > 1 ? ['## By source', '', '| Source | Meetings | Caught | Precision | Right status |', '| --- | --- | --- | --- | --- |',
            ...bySource.map((b) => `| ${b!.source} | ${b!.meetings} | ${pct(b!.caught)} | ${pct(b!.precision)} | ${pct(b!.statusRight)} |`), ''] : []),
        '## Misses',
        '',
        misses.length ? '| Meeting | Topic | Key says | Clarus logged | Problem |\n| --- | --- | --- | --- | --- |' : 'None.',
        ...misses,
        '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'summary.md'), md);
    console.log(`\n${md.split('\n## Misses')[0]}`);
    console.log(`Saved: ${dir}`);
};

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
