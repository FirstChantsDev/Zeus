/**
 * Clarus's scorecard for saved calls.
 *   node -r tsx/cjs apps/teams-bot/src/scorecard.ts              the latest call
 *   node -r tsx/cjs apps/teams-bot/src/scorecard.ts <record.json> one call
 *   node -r tsx/cjs apps/teams-bot/src/scorecard.ts --all        every call, one line each
 */
import * as fs from 'fs';
import * as path from 'path';
import { recordsDir } from './lib/MeetingRecord';
import { scorecard, scorecardText } from './lib/Scorecard';

const dir = recordsDir();
const args = process.argv.slice(2);
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
const read = (f: string) => JSON.parse(fs.readFileSync(path.isAbsolute(f) || fs.existsSync(f) ? f : path.join(dir, f), 'utf8'));

if (args.includes('--all')) {
    for (const f of files) {
        const s = scorecard(read(f));
        const q = s.rated ? `${s.questions.answered}/${s.questions.heard} answered` : 'questions n/a';
        console.log(`${f.slice(0, 16)}  ${s.meeting.slice(0, 40).padEnd(40)}  closed ${s.decisions.closed}/${s.decisions.closed + s.decisions.open}  nudges ${s.nudges}  recaps ${s.recaps}  ${q}  sent ${s.followUps.sent}`);
    }
} else {
    const f = args[0] ?? files[files.length - 1];
    if (!f) { console.log(`No saved calls in ${dir}`); process.exit(0); }
    console.log(scorecardText(scorecard(read(f))));
}
