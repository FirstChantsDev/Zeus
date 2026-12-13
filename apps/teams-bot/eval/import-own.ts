/**
 * M7: add one of your OWN meetings to the bench, anonymised.
 *
 *   npm run eval:import -- --file "C:\path\meeting.vtt" --title "Orvaly call 7 Dec" --consent
 *                          [--redact "Orvaly,Acme Ltd"]
 *
 * Reads a Teams transcript export (.vtt) or a plain text file with one
 * "Name: what they said" line per turn. Before anything is saved:
 *   - every speaker becomes Person A, Person B... (and their names are
 *     replaced inside what people said, first names too);
 *   - anything in --redact (companies, products, places) becomes [redacted].
 * Then it writes the transcript and an EMPTY answer key: open eval:review
 * and write down the decisions yourself.
 *
 * --consent is required: only import meetings where everyone agreed to be
 * recorded and used for testing. Never import Visa (or any employer's) meetings.
 */
import fs from 'fs';
import path from 'path';
import { AnswerKey, Transcript, TranscriptLine } from './types';
import { KEYS_DIR, TRANSCRIPTS_DIR, flags, stem, writeJson } from './paths';

const toSeconds = (stamp: string) => {
    const parts = stamp.trim().split(':').map(Number);
    return parts.reduce((total, n) => total * 60 + n, 0);
};

export const parseVtt = (text: string): Array<{ speaker: string, text: string, t: number }> => {
    const out: Array<{ speaker: string, text: string, t: number }> = [];
    const blocks = text.replace(/\r/g, '').split(/\n\n+/);
    for (const block of blocks) {
        const timing = /(\d+:\d{2}(?::\d{2})?(?:\.\d+)?)\s*-->/.exec(block);
        if (!timing) continue;
        const body = block.slice(block.indexOf('\n', timing.index) + 1);
        const voice = /<v\s+([^>]+)>([\s\S]*?)(?:<\/v>|$)/.exec(body);
        const speaker = voice ? voice[1].trim() : 'Unknown';
        const said = (voice ? voice[2] : body).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (said) out.push({ speaker, text: said, t: toSeconds(timing[1]) });
    }
    return out;
};

export const parsePlain = (text: string): Array<{ speaker: string, text: string, t: number }> => {
    const out: Array<{ speaker: string, text: string, t: number }> = [];
    let t = 0;
    for (const raw of text.replace(/\r/g, '').split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const m = /^(?:\[?(\d+:\d{2}(?::\d{2})?)\]?\s+)?([^:]{1,60}):\s+(.+)$/.exec(line);
        if (m) {
            t = m[1] ? toSeconds(m[1]) : t + 5;
            out.push({ speaker: m[2].trim(), text: m[3].trim(), t });
        } else if (out.length) {
            out[out.length - 1].text += ` ${line}`;
        }
    }
    return out;
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const anonymise = (lines: Array<{ speaker: string, text: string, t: number }>, redact: string[]): TranscriptLine[] => {
    const aliases = new Map<string, string>();
    for (const l of lines) {
        if (!aliases.has(l.speaker)) aliases.set(l.speaker, `Person ${String.fromCharCode(65 + (aliases.size % 26))}${aliases.size >= 26 ? Math.floor(aliases.size / 26) : ''}`);
    }
    // Replace full names first, then single name parts (first names, surnames) of 3+ letters
    const replacements: Array<[RegExp, string]> = [];
    for (const [name, alias] of aliases) {
        replacements.push([new RegExp(`\\b${escapeRe(name)}\\b`, 'gi'), alias]);
    }
    for (const [name, alias] of aliases) {
        for (const part of name.split(/\s+/).filter((p) => p.length >= 3)) {
            replacements.push([new RegExp(`\\b${escapeRe(part)}\\b`, 'gi'), alias]);
        }
    }
    for (const term of redact) {
        replacements.push([new RegExp(`\\b${escapeRe(term)}\\b`, 'gi'), '[redacted]']);
    }
    const t0 = lines.length ? lines[0].t : 0;
    return lines.map((l) => ({
        speaker: aliases.get(l.speaker) || 'Person ?',
        text: replacements.reduce((text, [re, to]) => text.replace(re, to), l.text),
        t: Math.max(0, l.t - t0),
    }));
};

const main = () => {
    const opts = flags(process.argv.slice(2));
    if (!opts.file || opts.file === true) {
        console.error('Usage: npm run eval:import -- --file meeting.vtt --title "Name of meeting" --consent [--redact "Company,Product"]');
        process.exit(1);
    }
    if (!opts.consent) {
        console.error('Add --consent to confirm everyone in this meeting agreed to it being recorded and used for testing. Never import an employer\'s meetings.');
        process.exit(1);
    }
    const file = String(opts.file);
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = /^\uFEFF?WEBVTT/.test(raw) || file.toLowerCase().endsWith('.vtt') ? parseVtt(raw) : parsePlain(raw);
    if (parsed.length < 5) {
        console.error(`Only ${parsed.length} lines found - is this a Teams .vtt export or "Name: text" lines?`);
        process.exit(1);
    }
    const redact = typeof opts.redact === 'string' ? opts.redact.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const lines = anonymise(parsed, redact);
    const title = typeof opts.title === 'string' ? opts.title : path.basename(file).replace(/\.[^.]+$/, '');
    const id = `own-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
    const minutes = Math.max(1, Math.round((lines[lines.length - 1].t || lines.length * 5) / 60));
    const transcript: Transcript = { id, source: 'own', title, minutes, lines, attribution: 'Own meeting, recorded and used with participants\' consent' };
    writeJson(path.join(TRANSCRIPTS_DIR, `${stem(id)}.json`), transcript);
    const keyFile = path.join(KEYS_DIR, `${stem(id)}.json`);
    if (!fs.existsSync(keyFile)) {
        const key: AnswerKey = { meetingId: id, source: 'own', reviewed: false, draftedBy: 'import-own: empty - write the decisions in eval:review', decisions: [] };
        writeJson(keyFile, key);
    }
    console.log(`Imported "${title}" as ${id}: ${lines.length} lines, ${new Set(lines.map((l) => l.speaker)).size} people (anonymised).`);
    console.log('Next: npm run eval:review, open it, and add each decision (topic, what happened, status).');
};

if (require.main === module) main();
