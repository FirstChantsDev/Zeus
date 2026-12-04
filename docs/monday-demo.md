# Monday demo: Clarus on Orvaly (5 minutes)

Run everything from the Zeus folder (`C:\Users\calvi\zeus`), branch `orvaly`, in **PowerShell**.
On this machine always use `node -r tsx/cjs`, never `npx tsx` (it fails with "`__dirname` is not defined").

## The night before (10 minutes)

1. **Clean ledger with one earlier Atlas decision in it.** The clash question needs an earlier go-live to contradict.
   ```powershell
   Copy-Item ledger\ledger.json "ledger\ledger.backup-$(Get-Date -Format yyyyMMdd-HHmm).json"
   Set-Content ledger\ledger.json '{"entries":[]}'
   ```
   Then run the rehearsal once (see **If it goes wrong**, below). When it ends, the ledger holds *Atlas go-live: 21 October*, *Payments vendor: Meridian* and a conditional DPA. Check at http://localhost:4301 → *View decision ledger →*.
2. In Orvaly, decide whether Clarus should be **Voice on** (recaps read aloud) or chat only.

## On the day, in order

1. **In Orvaly:** start the meeting, then press **record → Start**. Clarus hears nothing until Orvaly is transcribing.
2. **Agents → Bring my agent.** Orvaly copies a sentence such as "Join Orvaly call **2071-EM** and answer…". The code is the bold part, and it works **once only**.
3. **Start Clarus** with that code (replace `XXXX-XX`):
   ```powershell
   Remove-Item Env:ORVALY_MCP_URL -ErrorAction SilentlyContinue; $env:CLARUS_PLATFORM="orvaly"; $env:CLARUS_COCKPIT_PORT="4301"; $env:ORVALY_JOIN_CODE="XXXX-XX"; node -r tsx/cjs apps/teams-bot/src/gate.ts
   ```
4. **Brief it** in a second PowerShell window:
   ```powershell
   Invoke-RestMethod -Method Post -Uri http://localhost:4301/setup -ContentType "application/json" -Body '{"meetingName":"Atlas launch","ownerName":"Calvin","project":"Atlas","lengthMinutes":30,"conditions":["Go-live date for Atlas","Vendor for payments","DPA wording signed off by legal"]}'
   ```
5. **Admit Clarus** from the lobby as soon as it knocks (within about 30 seconds). Open the cockpit: http://localhost:4301

**The three conditions:** *Go-live date for Atlas* · *Vendor for payments* · *DPA wording signed off by legal* (project **Atlas**).

## What to say, and what Clarus does

Pause **about 10 seconds after each line**: lines reach Clarus 3 to 5 seconds after Orvaly hears them, then it judges.

| # | Say | Clarus should |
| --- | --- | --- |
| 1 | "Thanks for joining. Clarus is sitting in to track today's decisions." | Nothing new: it has already greeted the room |
| 2 | "First, payments. We're going with Meridian." | Close **Vendor for payments** on the cockpit, with your words as the evidence |
| 3 | "On the DPA, legal is happy in principle, subject to their redlines on clause 7." | Hold the DPA as **not final**, waiting on clause 7 |
| 4 | "And go-live: we lock the 14th of October. That's final." | Close go-live, then ask in the call: *"On [the night-before date] the Atlas go-live was moved to 21 October. Is 14 October replacing that?"* |
| 5 | "Yes, the 14th replaces it." | Note the answer (no new post) |
| 6 | Type **Clarus, recap** in the call chat | Post: 2 of 3 decided; DPA *not final yet, waiting on clause 7* |
| 7 | End the call | Leave, save the record, write the ledger, draft follow-ups. Show *View past meetings →* and *View decision ledger →* |

**Say decisions outright.** "We lock the 14th. That's final" closes a decision; "the 14th works if…" holds it, and **only a closed decision triggers the clash question** (step 4).

**For the recap, type it** (step 6). Transcription keeps mishearing the name ("Clarice", "Claris", "as we"). If you'd rather say it, say "Clarus", pause, then "can you recap the decisions?".

## If it goes wrong

| Problem | Fix |
| --- | --- |
| No knock in the lobby after 30 seconds | Read the Clarus window. "could not take a seat" means the code was already used: get a new one (step 2) and restart (step 3) |
| "could not connect to Orvaly" | The sign-in lapsed: `node -r tsx/cjs apps/teams-bot/src/orvaly-login.ts`, sign in, restart |
| Clarus silent; the window says transcription is off | Press **record → Start** in Orvaly |
| No recap after you ask by voice | Type **Clarus, recap** in the call chat |
| No clash question at step 4 | Restate it outright: "The 14th is final." If the ledger was not seeded, skip the step and show the ledger page instead |
| Orvaly itself fails | **Switch to the rehearsal**: a scripted Atlas meeting with the real brain, no Orvaly needed. Stop Clarus with Ctrl+C, then:<br>Window 1: `node -r tsx/cjs apps/teams-bot/src/orvaly-rehearsal.ts --gap 5 --end`<br>Window 2: `$env:CLARUS_PLATFORM="orvaly"; $env:ORVALY_MCP_URL="http://localhost:4400/mcp"; $env:CLARUS_COCKPIT_PORT="4301"; node -r tsx/cjs apps/teams-bot/src/gate.ts`<br>Then brief it (step 4). Window 1 shows the meeting and every `CLARUS SAYS`; the cockpit shows the board |

To stop Clarus any time: **Ctrl+C** in its window, or *Shut the agent down* in the cockpit. Both save the record.
