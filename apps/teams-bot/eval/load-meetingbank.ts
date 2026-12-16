/**
 * M2: MeetingBank (city council meetings) -> bench transcripts + draft keys.
 *
 *   npm run eval:load:meetingbank -- [--limit 40]
 *
 * Downloads MeetingBank's test split (~13 MB) once. Each record is ONE
 * agenda item of a council meeting (its transcript and a one-line summary
 * of the motion); items of the same meeting are joined back together.
 *
 * MeetingBank has no speaker names, so every line is "Speaker" and the
 * "decider" score is skipped for these meetings. Its summaries describe
 * the motion, not the vote, so the draft status comes from the closing
 * words of each item ("motion passes", "held", "fails"); items where
 * that is not clear are marked "unclear" for a person to settle.
 *
 * Licence: CC BY-NC-SA 4.0 (non-commercial). Fine for internal testing;
 * check before quoting MeetingBank results in marketing.
 */
import fs from 'fs';
import path from 'path';
import { AnswerKey, KeyDecision, KeyStatus, Transcript, TranscriptLine } from './types';
import { KEYS_DIR, RAW_DIR, TRANSCRIPTS_DIR, ensureDir, flags, stem, writeJson } from './paths';

const URL = 'https://huggingface.co/datasets/huuuyeah/meetingbank/resolve/main/test.json';
const RAW_FILE = path.join(RAW_DIR, 'meetingbank-test.json');
const MAX_REAL = 4;
const WORDS_PER_MINUTE = 140;

type Item = { uid: string, id: string | number, summary: string, transcript: string };

const download = async () => {
    if (fs.existsSync(RAW_FILE)) return;
    ensureDir(RAW_DIR);
    console.log(`Downloading MeetingBank test split (~13 MB) from ${URL} ...`);
    const res = await fetch(URL);
    if (!res.ok) throw new Error(`MeetingBank download failed: HTTP ${res.status}`);
    fs.writeFileSync(RAW_FILE, Buffer.from(await res.arrayBuffer()));
};

/** The file is one JSON object per line */
const readItems = (): Item[] => fs.readFileSync(RAW_FILE, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Item);

/** "SeattleCityCouncil_06132016_Res 31669" -> "SeattleCityCouncil_06132016" */
const meetingOf = (uid: string) => uid.split('_').slice(0, 2).join('_');

/** A first guess at what happened, from the closing words of the item */
export const guessStatus = (transcript: string): { status: KeyStatus, cue: string } => {
    const tail = transcript.slice(-700);
    const failed = /(motion|item|bill|resolution|ordinance|amendment)[^.]{0,40}\b(fails|failed|does not pass|is defeated|was defeated)\b/i.exec(tail);
    if (failed) return { status: 'not-agreed', cue: failed[0] };
    const held = /\b(laid over|is held|be held|tabled|postponed|deferred|continued to|referred back)\b/i.exec(tail);
    if (held) return { status: 'not-agreed', cue: held[0] };
    const passed = /\b(motion|item|bill|resolution|ordinance|docket|order|consent (agenda|calendar)|amendment|report|it)\b[^.]{0,40}\b(passes|passed|carries|carried|adopted|approved)\b/i.exec(tail)
        || /\b(passes|passed|carries|carried) (unanimously|\w+ (to|zero|0))\b/i.exec(tail)
        || /\b(\d+|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen) (in favor|favor)[^.]{0,25}\b(none opposed|unopposed|no opposed|zero opposed)\b/i.exec(tail);
    if (passed) return { status: 'decided', cue: passed[0] };
    return { status: 'unclear', cue: '' };
};

/** Plain text -> lines of roughly one sentence each */
const toLines = (text: string, startSecond: number): TranscriptLine[] => {
    // Keep "Mr. Levitt" together: protect common abbreviations from the split
    const guarded = text.replace(/\s+/g, ' ').replace(/\b(Mr|Mrs|Ms|Dr|No|St|Vs|vs)\./g, '$1․');
    const sentences = guarded.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [];
    let t = startSecond;
    return sentences.map((s) => s.replace(/․/g, '.').trim()).filter(Boolean).map((sentence) => {
        const line = { speaker: 'Speaker', text: sentence, t: Math.round(t) };
        t += (sentence.split(' ').length / WORDS_PER_MINUTE) * 60;
        return line;
    });
};

const topicFrom = (summary: string) => {
    const s = summary.replace(/\s+/g, ' ').trim();
    const short = s.length > 160 ? `${s.slice(0, 157).replace(/\s+\S*$/, '')}...` : s;
    return `Council decision on: ${short}`;
};

const main = async () => {
    const opts = flags(process.argv.slice(2));
    const limit = opts.limit ? Number(opts.limit) : Infinity;
    await download();
    const items = readItems();
    const meetings = new Map<string, Item[]>();
    for (const item of items) {
        const key = meetingOf(item.uid);
        meetings.set(key, [...(meetings.get(key) || []), item]);
    }
    const ids = [...meetings.keys()].sort();
    ensureDir(TRANSCRIPTS_DIR);
    ensureDir(KEYS_DIR);
    let written = 0;
    let keysWritten = 0;
    for (const [index, meeting] of ids.entries()) {
        if (written >= limit) break;
        const its = (meetings.get(meeting) || []).sort((a, b) => Number(a.id) - Number(b.id));
        const lines: TranscriptLine[] = [];
        for (const item of its) {
            const start = lines.length ? lines[lines.length - 1].t + 5 : 0;
            lines.push(...toLines(item.transcript, start));
        }
        if (lines.length < 10) continue;
        const words = its.reduce((n, item) => n + item.transcript.split(/\s+/).length, 0);
        const transcript: Transcript = {
            id: `mb-${meeting}`,
            source: 'meetingbank',
            title: meeting.replace(/_/g, ' '),
            minutes: Math.max(1, Math.round(words / WORDS_PER_MINUTE)),
            lines,
            attribution: 'MeetingBank (Hu et al., ACL 2023), CC BY-NC-SA 4.0, https://meetingbank.github.io/',
        };
        writeJson(path.join(TRANSCRIPTS_DIR, `${stem(transcript.id)}.json`), transcript);
        written++;

        const keyFile = path.join(KEYS_DIR, `${stem(transcript.id)}.json`);
        if (fs.existsSync(keyFile)) continue;
        const decisions: KeyDecision[] = its.slice(0, MAX_REAL).map((item, i) => {
            const guess = guessStatus(item.transcript);
            return {
                id: `d${i + 1}`,
                topic: topicFrom(item.summary),
                statement: guess.status === 'decided' ? `Approved: ${item.summary.trim()}`
                    : guess.status === 'not-agreed' ? `Not approved in this meeting (${guess.cue.trim()}): ${item.summary.trim()}`
                    : `Outcome not clear from the transcript: ${item.summary.trim()}`,
                status: guess.status,
                ref: item.uid,
            };
        });
        // Decoy: an agenda item from a meeting of a DIFFERENT council
        const other = ids[(index + Math.floor(ids.length / 2)) % ids.length];
        const otherItem = (meetings.get(other) || [])[0];
        if (otherItem && other.split('_')[0] !== meeting.split('_')[0]) {
            decisions.push({ id: 'x1', topic: topicFrom(otherItem.summary), statement: 'Not discussed in this meeting', status: 'not-agreed', decoy: true });
        }
        const key: AnswerKey = {
            meetingId: transcript.id,
            source: 'meetingbank',
            reviewed: false,
            draftedBy: 'load-meetingbank: topics from the motion summaries; statuses guessed from the closing words of each item',
            decisions,
            unbriefed: its.slice(MAX_REAL).map((item) => item.summary.trim()),
            notes: 'Check every status against the end of its agenda item. "unclear" means the closing words did not say.',
        };
        writeJson(keyFile, key);
        keysWritten++;
    }
    console.log(`MeetingBank: ${written} transcripts written, ${keysWritten} new draft keys. (${ids.length} meetings available in the test split.)`);
};

if (require.main === module) {
    main().catch((error) => {
        console.error(error);
        process.exit(1);
    });
}
