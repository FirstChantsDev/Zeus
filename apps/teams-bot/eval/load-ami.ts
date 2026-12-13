/**
 * M2: the AMI Meeting Corpus -> bench transcripts + draft answer keys.
 *
 *   npm run eval:load:ami -- [--limit 40]
 *
 * Downloads the AMI manual annotations (CC BY 4.0, ~23 MB) once, then for
 * every meeting that has a human-written summary:
 *   - builds the transcript from the word-level annotations, one line per
 *     speaker turn, speakers named by their scenario role;
 *   - drafts an answer key from the summary's "decisions" list, plus ONE
 *     decoy topic taken from a different meeting (Clarus must leave it open).
 *
 * Keys are drafts (reviewed: false) with EMPTY topics: run eval:draft next
 * to write neutral topics, then check them in eval:review. An existing key
 * file is never overwritten, so reviewed work is safe to re-run over.
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { AnswerKey, KeyDecision, Transcript, TranscriptLine } from './types';
import { KEYS_DIR, RAW_DIR, TRANSCRIPTS_DIR, ensureDir, flags, stem, writeJson } from './paths';

const ZIP_URL = 'https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip';
const AMI_DIR = path.join(RAW_DIR, 'ami');
const MAX_REAL = 4; // Clarus takes 5 topics: up to 4 real decisions + 1 decoy
const ROLE_NAMES: Record<string, string> = { PM: 'Project Manager', ME: 'Marketing Expert', UI: 'Interface Designer', ID: 'Industrial Designer' };

const decode = (s: string) => s
    .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

const download = async () => {
    if (fs.existsSync(path.join(AMI_DIR, 'abstractive'))) return;
    ensureDir(RAW_DIR);
    const zip = path.join(RAW_DIR, 'ami_public_manual_1.6.2.zip');
    if (!fs.existsSync(zip)) {
        console.log(`Downloading AMI annotations (~23 MB) from ${ZIP_URL} ...`);
        const res = await fetch(ZIP_URL);
        if (!res.ok) throw new Error(`AMI download failed: HTTP ${res.status}`);
        fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
    }
    ensureDir(AMI_DIR);
    console.log('Unzipping ...');
    if (process.platform === 'win32') {
        execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -Force -LiteralPath '${zip}' -DestinationPath '${AMI_DIR}'`], { stdio: 'inherit' });
    } else {
        execFileSync('unzip', ['-q', '-o', zip, '-d', AMI_DIR], { stdio: 'inherit' });
    }
};

/** meeting id -> { speaker letter -> role name } */
const readRoles = () => {
    const xml = fs.readFileSync(path.join(AMI_DIR, 'corpusResources', 'meetings.xml'), 'latin1');
    const roles: Record<string, Record<string, string>> = {};
    const meetingRe = /<meeting [^>]*observation="([^"]+)"[^>]*>([\s\S]*?)<\/meeting>/g;
    for (let m = meetingRe.exec(xml); m; m = meetingRe.exec(xml)) {
        const speakers: Record<string, string> = {};
        const spRe = /<speaker [^>]*\/>/g;
        for (let s = spRe.exec(m[2]); s; s = spRe.exec(m[2])) {
            const letter = (/nxt_agent="([A-Z])"/.exec(s[0]) || [])[1];
            const role = (/role="([A-Z]+)"/.exec(s[0]) || [])[1];
            if (letter) speakers[letter] = (role && ROLE_NAMES[role]) || `Speaker ${letter}`;
        }
        roles[m[1]] = speakers;
    }
    return roles;
};

/** The "decisions" sentences of one meeting's human summary */
const readDecisions = (meetingId: string): string[] => {
    const file = path.join(AMI_DIR, 'abstractive', `${meetingId}.abssumm.xml`);
    if (!fs.existsSync(file)) return [];
    const xml = fs.readFileSync(file, 'latin1');
    const block = /<decisions[^>]*>([\s\S]*?)<\/decisions>/.exec(xml);
    if (!block) return [];
    const out: string[] = [];
    const sRe = /<sentence[^>]*>([\s\S]*?)<\/sentence>/g;
    for (let s = sRe.exec(block[1]); s; s = sRe.exec(block[1])) {
        const text = decode(s[1]).replace(/\s+/g, ' ').trim();
        if (text) out.push(text);
    }
    return out;
};

/** One speaker's turns: segments over the word file */
const speakerTurns = (meetingId: string, letter: string, name: string): TranscriptLine[] => {
    const wordsFile = path.join(AMI_DIR, 'words', `${meetingId}.${letter}.words.xml`);
    const segFile = path.join(AMI_DIR, 'segments', `${meetingId}.${letter}.segments.xml`);
    if (!fs.existsSync(wordsFile) || !fs.existsSync(segFile)) return [];
    const wordsXml = fs.readFileSync(wordsFile, 'latin1');
    const words: Array<{ id: string, text: string, punc: boolean, start: number }> = [];
    const index = new Map<string, number>();
    const wRe = /<w nite:id="([^"]+)"([^>]*)>([^<]*)<\/w>/g;
    for (let w = wRe.exec(wordsXml); w; w = wRe.exec(wordsXml)) {
        const attrs = w[2];
        const start = Number((/starttime="([\d.]+)"/.exec(attrs) || [])[1] ?? NaN);
        index.set(w[1], words.length);
        words.push({ id: w[1], text: decode(w[3]), punc: /punc="true"/.test(attrs), start });
    }
    const segXml = fs.readFileSync(segFile, 'latin1');
    const lines: TranscriptLine[] = [];
    const segRe = /<segment [^>]*transcriber_start="([\d.]+)"[^>]*>([\s\S]*?)<\/segment>/g;
    for (let s = segRe.exec(segXml); s; s = segRe.exec(segXml)) {
        const href = /href="[^#]+#id\(([^)]+)\)(?:\.\.id\(([^)]+)\))?"/.exec(s[2]);
        if (!href) continue;
        const from = index.get(href[1]);
        const to = index.get(href[2] || href[1]);
        if (from === undefined || to === undefined) continue;
        let text = '';
        for (const word of words.slice(from, to + 1)) {
            text += word.punc || !text ? word.text : ` ${word.text}`;
        }
        text = text.trim();
        if (text) lines.push({ speaker: name, text, t: Number(s[1]) });
    }
    return lines;
};

const main = async () => {
    const opts = flags(process.argv.slice(2));
    const limit = opts.limit ? Number(opts.limit) : Infinity;
    await download();
    const roles = readRoles();
    const meetingIds = fs.readdirSync(path.join(AMI_DIR, 'abstractive'))
        .filter((f) => f.endsWith('.abssumm.xml'))
        .map((f) => f.replace('.abssumm.xml', ''))
        .sort();
    const decisionsById = new Map(meetingIds.map((id) => [id, readDecisions(id)]));
    const withDecisions = meetingIds.filter((id) => (decisionsById.get(id) || []).length > 0);

    /** A decoy for this meeting: a decision from a LATER meeting of the same
     *  series (not settled yet), else the same position in another series. */
    const decoyFor = (meetingId: string): string | null => {
        const series = meetingId.slice(0, -1);
        const later = withDecisions.filter((id) => id.startsWith(series) && id > meetingId);
        const pool = later.length ? later : withDecisions.filter((id) => !id.startsWith(series) && id.slice(-1) === meetingId.slice(-1));
        if (!pool.length) return null;
        const pick = pool[meetingId.length % pool.length];
        const list = decisionsById.get(pick) || [];
        return list[0] || null;
    };

    ensureDir(TRANSCRIPTS_DIR);
    ensureDir(KEYS_DIR);
    let written = 0;
    let keysWritten = 0;
    for (const meetingId of withDecisions) {
        if (written >= limit) break;
        const speakers = roles[meetingId] || {};
        const letters = Object.keys(speakers).length ? Object.keys(speakers) : ['A', 'B', 'C', 'D', 'E'];
        const lines = letters.flatMap((l) => speakerTurns(meetingId, l, speakers[l] || `Speaker ${l}`)).sort((a, b) => a.t - b.t);
        if (lines.length < 20) continue;
        const minutes = Math.max(1, Math.round((lines[lines.length - 1].t - lines[0].t) / 60));
        const transcript: Transcript = {
            id: `ami-${meetingId}`,
            source: 'ami',
            title: `AMI ${meetingId}`,
            minutes,
            lines,
            attribution: 'AMI Meeting Corpus, CC BY 4.0, https://groups.inf.ed.ac.uk/ami/corpus/',
        };
        writeJson(path.join(TRANSCRIPTS_DIR, `${stem(transcript.id)}.json`), transcript);
        written++;

        const keyFile = path.join(KEYS_DIR, `${stem(transcript.id)}.json`);
        if (fs.existsSync(keyFile)) continue; // never overwrite a key someone may have checked
        const real = decisionsById.get(meetingId) || [];
        const decisions: KeyDecision[] = real.slice(0, MAX_REAL).map((statement, i) => ({
            id: `d${i + 1}`, topic: '', statement, status: 'decided',
        }));
        const decoy = decoyFor(meetingId);
        if (decoy) decisions.push({ id: 'x1', topic: '', statement: decoy, status: 'not-agreed', decoy: true });
        const key: AnswerKey = {
            meetingId: transcript.id,
            source: 'ami',
            reviewed: false,
            draftedBy: 'load-ami: decisions from the AMI human summary; decoy from another meeting',
            decisions,
            unbriefed: real.slice(MAX_REAL),
            notes: 'AMI summaries record decisions only, so every real decision starts as "decided". When reviewing, change any that the transcript shows were conditional or needed approval.',
        };
        writeJson(keyFile, key);
        keysWritten++;
    }
    console.log(`AMI: ${written} transcripts written to ${TRANSCRIPTS_DIR}, ${keysWritten} new draft keys in ${KEYS_DIR}.`);
    console.log('Next: npm run eval:draft (writes neutral topics; needs ANTHROPIC_API_KEY), then npm run eval:review.');
};

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
