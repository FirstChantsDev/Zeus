# Clarus on Orvaly

Clarus can now join an **Orvaly** call instead of a Teams meeting. Everything else is the same as Teams: the brief, the brain that tracks decisions, nudges, reason-asks, clash checks against the ledger, the cockpit, the meeting record. Only the "ears and mouth" change. On Orvaly there's no browser: Clarus listens and speaks through Orvaly's own AI connector (its MCP server at `https://mcp.orvaly.ai/mcp`).

## What's confirmed, and what isn't yet

| | Status |
| --- | --- |
| Orvaly's connector is reachable and lets apps like Clarus register and sign in (OAuth, one browser sign-in, then a refresh token) | Confirmed 4 Dec |
| Scopes on offer: `documents`, `decisions`, `activity` | Confirmed 4 Dec. "decisions" suggests Clarus may be able to write decisions back to Orvaly |
| The real names and inputs of the "listen" and "say" tools | **Not yet.** Run step 2 below. Clarus guesses them by name and you can override them |
| Whether "listen" hears the whole meeting or only lines addressed to the agent | **Not yet.** Step 4 below. Recap works either way |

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
   - Agents > Bring my agent: copy the one-time code. Put it in `.env` as `ORVALY_JOIN_CODE=...` (only if step 2 shows the listen tool takes a code).
   - `CLARUS_PLATFORM=orvaly npx tsx apps/teams-bot/src/gate.ts`, brief at http://localhost:4300, then admit Clarus from the lobby.
   - Say a decision without addressing Clarus ("let's go with Meridian"). If the cockpit shows the line, Clarus hears everything. If it only shows lines that start with "Clarus", it hears only when addressed: use the fallback demo.

## Monday demo (5 minutes)

1. Start the Orvaly meeting and transcription, bring Clarus in, admit it. It greets the room.
2. A 2-minute conversation with 2 or 3 decisions, one of them "yes, subject to…".
3. "Clarus, recap the decisions": Clarus posts where each one stands, and the "subject to" one shows as not final.
4. Change an earlier decision: Clarus asks whether the new one replaces the old one (needs the ledger to hold the earlier decision: do the rehearsal first).
5. End the call: Clarus writes the record and the ledger entries, and drafts follow-ups in the cockpit.

**Fallback if Clarus only hears when addressed:** do steps 1 and 3, and use the call to ask the founder for full-meeting listening, which is what Clarus needs for steps 2 and 4.

## Settings

| Setting | Meaning |
| --- | --- |
| `CLARUS_PLATFORM=orvaly` | Join Orvaly instead of Teams (default `teams`) |
| `CLARUS_CALL_NAME` | The name people say to Clarus (default `Clarus`) |
| `ORVALY_JOIN_CODE` | The one-time "Bring my agent" code, passed to listen as `code` |
| `ORVALY_LISTEN_TOOL`, `ORVALY_SAY_TOOL` | Override the tool names if auto-detection picks wrong |
| `ORVALY_POLL_MS` | How often Clarus asks Orvaly for new lines (default 2000) |
| `ORVALY_MCP_URL` | Point at the rehearsal server instead of real Orvaly |
| `ORVALY_TOKEN_FILE` | Where the sign-in is stored (default `~/.clarus/orvaly-token.json`) |

## Code

- `apps/teams-bot/src/connectors/orvaly/`: `auth.ts` (sign-in and refresh), `client.ts` (connector), `OrvalyMeeting.ts` (listen loop plus say, in the same shape as the Teams captions and chat), `parse.ts` (reads Orvaly's replies: JSON or "Name: text"), `recap.ts`, `rateLimiter.ts` (max 6 messages a minute, 3 seconds apart).
- `apps/teams-bot/src/gate.ts`: `CLARUS_PLATFORM=orvaly` skips the browser and runs the Orvaly path. Teams is unchanged; both now share one line handler.
- `apps/teams-bot/src/orvaly-login.ts`, `apps/teams-bot/src/orvaly-rehearsal.ts`.
