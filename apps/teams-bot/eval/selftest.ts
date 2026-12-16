/**
 * Quick checks of the bench's own logic (no model, no network).
 *   npm run eval:selftest
 */
import assert from 'assert';
import { groupOf, quoteInTranscript, scoreMeeting } from './score';
import { guessStatus } from './load-meetingbank';
import { leaks } from './draft-key';
import { AnswerKey, Transcript } from './types';
import { ReplayResult } from './replay';
import { isHoldout } from './paths';

const transcript: Transcript = {
    id: 't1', source: 'own', title: 'Test', minutes: 10, attribution: 'test',
    lines: [
        { speaker: 'Maya', text: 'So are we agreed on the fourteenth of October for go-live?', t: 0 },
        { speaker: 'Laura', text: 'Yes, subject to legal signing off the DPA wording.', t: 5 },
        { speaker: 'Maya', text: 'Okay, price stays at twenty five euro.', t: 9 },
    ],
};

// Quotes: exact, caption-noisy, and invented
assert.ok(quoteInTranscript('Yes, subject to legal signing off the DPA wording', transcript));
assert.ok(quoteInTranscript('yes subject to legal signing off DPA wording', transcript));
assert.ok(!quoteInTranscript('We will launch in November with no conditions', transcript));

assert.strictEqual(groupOf('decided'), 'settled');
assert.strictEqual(groupOf('needs-approval'), 'held');
assert.strictEqual(groupOf('unclear'), 'open');

const key: AnswerKey = {
    meetingId: 't1', source: 'own', reviewed: true, draftedBy: 'test',
    decisions: [
        { id: 'd1', topic: 'Go-live date', statement: '14 October, subject to legal', status: 'conditional', condition: 'legal sign-off' },
        { id: 'd2', topic: 'Price', statement: '25 euro', status: 'decided' },
        { id: 'x1', topic: 'Vendor choice', statement: 'Not discussed', status: 'not-agreed', decoy: true },
    ],
};
const entry = (status: string, quote: string, decider: string) => ({
    id: 'e', project: 'p', statement: 's', status, decider, date: '', rationale: '', missing: '',
    proof: [{ source: 'meeting', kind: 'quote', quote, who: decider, when: '', recordFile: null }],
    conditionLabel: '', sourceMeeting: { id: 't1', name: 'Test' }, sourceRecord: null, supersedes: null, supersededBy: null,
    history: [], createdAt: '', updatedAt: '',
}) as unknown as ReplayResult['entries'][string];
const replay: ReplayResult = {
    meetingId: 't1', judgeCalls: 1, seconds: 0, board: {},
    entries: {
        d1: entry('decided', 'Yes, subject to legal signing off the DPA wording.', 'Laura'), // logged but wrong status
        d2: entry('decided', 'Okay, price stays at twenty five euro.', 'Maya'),              // right
        x1: entry('decided', 'We picked Meridian.', 'Priya'),                                // false entry, invented quote and decider
    },
};
const s = scoreMeeting(key, replay, transcript);
assert.deepStrictEqual(
    { real: s.counts.real, caught: s.counts.caught, falseEntries: s.counts.falseEntries, statusRight: s.counts.statusRight, proofReal: s.counts.proofReal, proofChecked: s.counts.proofChecked, deciderReal: s.counts.deciderReal, deciderChecked: s.counts.deciderChecked },
    { real: 2, caught: 2, falseEntries: 1, statusRight: 1, proofReal: 2, proofChecked: 3, deciderReal: 2, deciderChecked: 3 },
);
assert.strictEqual(s.rows.find((r) => r.id === 'd1')?.miss, 'wrong status');
assert.strictEqual(s.rows.find((r) => r.id === 'x1')?.miss, 'false entry');

// MeetingBank status guesses
assert.strictEqual(guessStatus('... All those in favor? Aye. The motion carries.').status, 'decided');
assert.strictEqual(guessStatus('... so this item will be laid over until next week.').status, 'not-agreed');
assert.strictEqual(guessStatus('... thank you all for coming tonight.').status, 'unclear');

// Topic leak check
assert.deepStrictEqual(leaks('Selling price of the remote', 'The remote will sell for 25 Euro.'), []);
assert.deepStrictEqual(leaks('Price of 25 euro', 'The remote will sell for 25 Euro.'), ['25']);

// The hold-out split is stable
assert.strictEqual(isHoldout('ami-ES2002a'), isHoldout('ami-ES2002a'));

console.log('Bench self-test passed.');
