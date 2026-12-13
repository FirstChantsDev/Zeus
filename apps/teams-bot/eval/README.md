# Clarus test bench

Replays real meeting transcripts through Clarus, compares the ledger it
produces with a person-checked answer key, and scores it. Use it to prove
each change to Clarus's brain helps before it ships, and to quote an honest
number ("tested on 300+ real meetings").

It uses the real product code (the Nudger and ledger-core). Nothing is posted
to any meeting and the company ledger file is never touched.

## What's here

| File | Does |
| --- | --- |
| `load-ami.ts` | Downloads the AMI Meeting Corpus annotations (CC BY 4.0) and makes transcripts + draft keys from the human summaries' decisions |
| `load-meetingbank.ts` | Downloads MeetingBank's test split (city councils, CC BY-NC-SA 4.0) and makes transcripts + draft keys |
| `import-own.ts` | Adds one of your own meetings (Teams `.vtt` or `Name: text` file), anonymised |
| `draft-key.ts` | Claude writes neutral topics (and settles unclear council votes) |
| `review-server.ts` | Local page to check and correct answer keys |
| `replay.ts` | Plays a transcript through Clarus as if live |
| `score.ts` | Compares the ledger with the key |
| `run.ts` | Runs the bench and saves `runs/<time>/summary.md` + `results.json` |
| `selftest.ts` | Checks the bench's own logic, no model needed |
| `keys/` | Answer keys, one JSON per meeting. Committed: they are the test |

`data/` (downloads, transcripts) and `runs/` are gitignored; re-create them
with the loaders.

## Steps (from the repo root, PowerShell or any terminal)

1. **Load meetings** (no API key needed; the loaders download the data):
   ```
   npm run eval:load:ami
   npm run eval:load:meetingbank -- --limit 160
   ```
   That gives about 300 meetings. The 300 keys are already committed in `keys/`, so on a fresh checkout this only re-creates the transcripts.
2. **Draft the missing topics** (uses `ANTHROPIC_API_KEY` from your `.env`):
   ```
   npm run eval:draft
   ```
3. **Check the keys**: `npm run eval:review`, open http://localhost:4310. For each meeting: is each topic neutral (no answer in it)? Is each status right against the transcript? Then "Save and mark checked".
4. **Run**:
   ```
   npm run eval:run -- --limit 20                    # quick, tuning set
   npm run eval:run -- --split holdout --reviewed-only  # the number you quote
   ```
   Add `--price-in` and `--price-out` (USD per million tokens) to see the cost. `--every 15` (default) judges every 15 lines with the live 40-line window; lower is closer to live and costs more. `--mock` checks the plumbing for free.

## How it scores

Clarus is briefed with each key decision's **topic** (as an owner would), plus
one **decoy**: a real topic from a different meeting, which must stay open.

| Score | Meaning |
| --- | --- |
| Decisions caught | Real decisions Clarus logged (not left open) |
| Precision | Of what Clarus logged, the share that was real |
| Right status | Settled / held (conditional, needs approval) / open matches the key |
| Proof quotes found | Every quote on a logged entry really appears in the transcript |
| Named decider spoke | The decider is someone who actually spoke |

## Rules

- **Quote only hold-out scores.** 30% of meetings (chosen by a hash of the id) are the hold-out set. Tune with the default `--split tune`.
- **Change one thing per run** and keep it only if no score drops.
- **Two people label the same 20 meetings** before trusting the key; write a rule wherever they disagree.
- **Own meetings need everyone's consent** (`--consent`). Never import an employer's meetings.
- **MeetingBank is non-commercial**: fine for internal testing; check before naming it in marketing.

## Known limits

- Replay measures how well Clarus **listens and records**. Nobody answers its nudges, so it does not measure how much nudging changes a meeting.
- Clarus only tracks topics it is briefed with; decisions outside the brief are listed in each key's `unbriefed` for a future score.
- AMI summaries record decisions only, so AMI keys start with every real decision as "decided"; reviewers should change any the transcript shows were conditional.
