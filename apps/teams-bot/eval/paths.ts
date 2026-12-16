import path from 'path';
import fs from 'fs';
import crypto from 'crypto';

/** eval/ itself, wherever the bench is run from */
export const EVAL_DIR = __dirname;
/** Downloaded source material and converted transcripts: gitignored (large, re-creatable) */
export const DATA_DIR = path.join(EVAL_DIR, 'data');
export const RAW_DIR = path.join(DATA_DIR, 'raw');
export const TRANSCRIPTS_DIR = path.join(DATA_DIR, 'transcripts');
/** Answer keys: committed, versioned like code */
export const KEYS_DIR = path.join(EVAL_DIR, 'keys');
/** One folder per run: gitignored */
export const RUNS_DIR = path.join(EVAL_DIR, 'runs');

export const ensureDir = (dir: string) => fs.mkdirSync(dir, { recursive: true });

export const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
export const writeJson = (file: string, value: unknown) => {
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

/** Safe file stem for a meeting id */
export const stem = (meetingId: string) => meetingId.replace(/[^A-Za-z0-9._-]+/g, '_');

/**
 * The hold-out split: 30% of meetings, chosen by a hash of the id so the
 * same meeting is always in the same split. Hold-out meetings are only
 * scored with --split holdout, and that score is the one to quote.
 */
export const isHoldout = (meetingId: string) =>
    parseInt(crypto.createHash('sha256').update(meetingId).digest('hex').slice(0, 8), 16) % 10 < 3;

/** Simple flag parser: --name value / --flag */
export const flags = (argv: string[]) => {
    const out: Record<string, string | true> = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) continue;
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
            out[key] = next;
            i++;
        } else {
            out[key] = true;
        }
    }
    return out;
};
