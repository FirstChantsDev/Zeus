# Clarus on Orvaly

Clarus can now join an **Orvaly** call instead of a Teams meeting. Everything else is the same as Teams: the brief, the brain that tracks decisions, nudges, reason-asks, clash checks against the ledger, the cockpit, the meeting record. Only the "ears and mouth" change. On Orvaly there's no browser: Clarus listens and speaks through Orvaly's own AI connector (its MCP server at `https://mcp.orvaly.ai/mcp`).

## What's confirmed, and what isn't yet

| | Status |
| --- | --- |
| Orvaly's connector is reachable and lets apps like Clarus register and sign in (OAuth, one browser sign-in, then a refresh token) | Confirmed 4 Dec. Signed in; refresh token held, so no browser again |
| Scopes on offer: `documents`, `decisions`, `activity` | Confirmed 4 Dec, all three granted |
| The real names and inputs of the "listen" and "say" tools | **Confirmed 4 Dec** by the probe: `listen_call{seat, since?, wait_s?}` and `say_in_call{seat, text, reply_to?, ...}`. Captured in `docs/orvaly-tools.md` |
| Clarus takes a **seat** before it can listen or speak | **Confirmed 4 Dec.** `join_call{call}` takes the "Bring my agent" code (or a call link / meeting id) and returns a seat that every other call tool requires. The seat lapses after 30 minutes without a listen, and `leave_call` gives it back |
| Whether "listen" hears the whole meeting or only lines addressed to the agent | **The whole meeting - confirmed on two live calls, 4 Dec.** "Let's go with Meridian for payments" arrived with no name and no address flag. Use the **full** Monday demo, not the fallback |
| How fast lines arrive | **Confirmed 4 Dec: 0.3 to 7.5 seconds** after Orvaly transcribes them, usually 3 to 5, with `ORVALY_WAIT_S=5` |
| The real listen reply | **Confirmed 4 Dec:** JSON with `state`, `transcription` ("on"/"off"), `end_reason`, `next` ("listen"/"stop"), `addressed` (`{id, by, text}`), and `talk` and `chat` lists of `{at, who, from, text}`. `at` is epoch milliseconds; `from` is "team" or "guest", not a name |
| Asking Clarus by name | **Works, via Orvaly's address - confirmed 4 Dec.** Transcription often mishears the name ("Clarice", "Claris", "as we") and splits "Clarus." from the request. Orvaly stitches the address back into one sentence, and Clarus acts on that. Typing "Clarus, recap" in the call chat can't be misheard |
| End of call | **Confirmed 4 Dec:** Clarus sees `state: ended` / `next: stop`, leaves, and saves the record by itself |
| Rate limits | **Confirmed 4 Dec:** 6 posts a minute, 120 an hour. Clarus used about 6 to 8 per call; never limited |
| Can Clarus write decisions back into Orvaly? | **No.** Nothing in the 30 tools creates an outcome; `query_outcomes` only reads. The only ways to put something back are `say_in_call`, `post_to_meeting` (a message on the meeting thread), `share_file_to_call` and `suggest_canvas_change` - and the last two need a person to press Approve. The `decisions` scope buys reading, not writing |

## Run sheet (on your computer, from the Zeus folder)

All commands use `npx tsx` as in the rest of the repo. If you ever see "require is not defined", use `node -r tsx/cjs` in place of `npx tsx`.

1. **Sign Clarus in to Orvaly (once):**
   `npx tsx apps/teams-bot/src/orvaly-login.ts`
   Open the link it prints, sign in with your Orvaly email and code, and approve "Clarus". The browser comes back to localhost and the terminal says "Signed in". The token is stored in `~/.clarus/orvaly-token.json`, never in the repo.
2. **See what Orvaly really offers:**
   `npx tsx apps/teams-bot/src/orvaly-login.ts probe`
   This lists Orvaly's tools and writes them to `docs/orvaly-tools.md`. Send that file to Claude. If it can't pick the listen/say tools, set `ORVALY_LISTEN_TOOL` and `ORVALY_SAY_TOOL` in `.env` to the right names.
3. **Rehearse with no real call (any time):**
   - Terminal 1: `npx tsx apps/teams-bot/src/orvaly-rehearsal.ts`
   - Terminal 2: `CLARUS_PLATFORM=orvaly ORVALY_MCP_URL=http://localhost:4400/mcp npx tsx apps/teams-bot/src/gate.ts`
   - Brief Clarus at http://localhost:4300 with three decisions: "Go-live date for Atlas", "Vendor for payments", "DPA wording signed off by legal". Project: Atlas.
   - Watch Terminal 1: a scripted Atlas meeting plays, and everything Clarus says appears as `CLARUS SAYS`. Checked on 4 Dec without an Anthropic key: greeting, every line arriving, both recaps and a clean shutdown. With your key in `.env` you should also see decisions closing on the cockpit, legal's "subject to clause 7" held open, two recaps, and a clash question when go-live moves from the 14th to the 21st (the clash needs an earlier Atlas go-live decision in the ledger; run the rehearsal twice and the second run will have one).
4. **The real call:**
   - In Orvaly, start a meeting and press record > Start (Clarus only hears while it's transcribing).
   - Agents > Bring my agent: copy the one-time code. Put it in `.env` as `ORVALY_JOIN_CODE=...`. This is **required** - Clarus swaps the code for a seat, and Orvaly refuses to let it listen or speak without one.
   - `CLARUS_PLATFORM=orvaly npx tsx apps/teams-bot/src/gate.ts`, brief at http://localhost:4300, then admit Clarus from the lobby.
   - Say a decision without addressing Clarus ("let's go with Meridian"). If the cockpit shows the line, Clarus hears everything. If it only shows lines that start with "Clarus", it hears only when addressed: use the fallback demo.

## Monday demo (5 minutes)

1. Start the Orvaly meeting and transcription, bring Clarus in, admit it. It greets the room.
2. A 2-minute conversation with 2 or 3 decisions, one of them "yes, subject to…".
3. "Clarus, recap the decisions": Clarus posts where each one stands, and the "subject to" one shows as not final.
4. Change an earlier decision: Clarus asks whether the new one replaces the old one (needs the ledger to hold the earlier decision: do the rehearsal first).
5. End the call: Clarus writes the record and the ledger entries, and drafts follow-ups in the cockpit.

**Fallback if Clarus only hears when addressed:** do steps 1 and 3, and use the call to ask the founder for full-meeting listening, which is what Clarus needs for steps 2 and 4.

## Asking Clarus things in the call

Say Clarus's name, then the request. Orvaly passes Clarus the whole sentence even when the transcript splits it.

| Say | Who can | Clarus |
| --- | --- | --- |
| "Clarus, recap" / "sum up" / "where are we" / "what have we decided so far" | Anyone | Posts where every condition in **this** meeting stands. No AI call, so it's instant |
| "Clarus, what did we decide about the vendor?" / "why did we move the go-live?" / "…last time" | Your team | Answers **from the ledger only** (every past meeting for the briefed project), with who agreed it and when. Says so when there's no decision on record; never guesses. A guest gets "Sorry, I can only share past decisions with [owner]'s team" |
| "Clarus, add a condition that…" / "change the vendor one to…" / "drop the DPA condition" | **The owner only**: the name in the brief | Makes the change exactly as the cockpit would (same audit trail, same re-judging) and confirms it. If it can't tell which condition was meant, it asks; it never guesses. Anyone else gets "Only [owner] can change what I'm tracking." "Mark that closed" is not a change to the list: the room decides |

**Proactive flag.** When someone states something the ledger has since moved past ("legal is planning around the 14th" when a later meeting moved go-live to the 21st), Clarus says so: *"Heads up: on 4 Dec the Atlas go-live was moved to 21 October, agreed by Maya. Is that still the plan?"* It stays quiet when the line agrees with the record, when someone is **making** a new decision (that's the clash question's job), and whenever it's unsure. It raises each ledger entry at most once per meeting, together with the clash question. A free word match screens every line first, so only likely lines cost an AI call. Off switch: `CLARUS_LEDGER_FLAG=off`.

All of this needs a **project** in the brief: the ledger is searched within that project only.

## Settings

| Setting | Meaning |
| --- | --- |
| `CLARUS_PLATFORM=orvaly` | Join Orvaly instead of Teams (default `teams`) |
| `CLARUS_CALL_NAME` | The name people say to Clarus (default `Clarus`) |
| `ORVALY_JOIN_CODE` | The one-time "Bring my agent" code, passed to `join_call` to get the seat. Required for a real call |
| `ORVALY_LISTEN_TOOL`, `ORVALY_SAY_TOOL`, `ORVALY_JOIN_TOOL`, `ORVALY_LEAVE_TOOL` | Override the tool names if Orvaly renames them |
| `ORVALY_POLL_MS` | Pause between listens (default 2000) |
| `CLARUS_LEDGER_FLAG` | `off` stops the proactive "that's been updated" flag (default on) |
| `ORVALY_REPLY_TO` | `off` posts answers plainly in the call chat instead of as a reply to the request (default on) |
| `CLARUS_COCKPIT_PORT` | Move the cockpit off 4300 (e.g. when another one is running) |
| `LEDGER_DIR`, `ZEUS_RECORDS_DIR` | Point the ledger and the meeting records somewhere else, e.g. a throwaway folder for a test run |
| `ORVALY_WAIT_S` | How long each listen waits at Orvaly, 1-50 seconds (default 5). Orvaly returns the moment someone says "Clarus", but ordinary lines only come back when the wait ends - so a long wait leaves the cockpit that far behind the room |
| `ORVALY_MCP_URL` | Point at the rehearsal server instead of real Orvaly |
| `ORVALY_TOKEN_FILE` | Where the sign-in is stored (default `~/.clarus/orvaly-token.json`) |

## Code

- `apps/teams-bot/src/connectors/orvaly/`: `auth.ts` (sign-in and refresh), `client.ts` (connector), `OrvalyMeeting.ts` (listen loop plus say, in the same shape as the Teams captions and chat), `parse.ts` (reads Orvaly's replies: JSON or "Name: text"), `recap.ts`, `rateLimiter.ts` (max 6 messages a minute, 3 seconds apart).
- `apps/teams-bot/src/gate.ts`: `CLARUS_PLATFORM=orvaly` skips the browser and runs the Orvaly path. Teams is unchanged; both now share one line handler.
- `apps/teams-bot/src/orvaly-login.ts`, `apps/teams-bot/src/orvaly-rehearsal.ts`. The rehearsal server offers the **real** tool names and the seat flow (`join_call`, `listen_call`, `say_in_call`, `leave_call`), so rehearsing exercises the same code path as a live call. Like Orvaly, it also returns `addressed` for lines naming Clarus, and marks guests `from: "guest"`. `--script features` plays the ledger-in-the-call script: run it after an Atlas run, brief owner **Maya**, project **Atlas**.

Note on `npx tsx`: on this machine it fails with "`__dirname` is not defined" (the same ESM quirk as "require is not defined"). Use `node -r tsx/cjs` in place of `npx tsx` for every command here.
