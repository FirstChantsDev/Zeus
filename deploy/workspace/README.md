# A customer's own Clarus

One of these runs per customer: its own web address, storage, people and keys. It joins their Teams and Orvaly calls: they choose which after signing in, and can switch on the board. It shares only the program with everyone else's.

## Who can see what

| | The customer and people they invite | Calvin / FirstChants | Other customers |
|---|---|---|---|
| Meetings, decisions, transcripts | Yes | No | No |
| Names and emails of people with a sign-in | Yes | Yes, they are in `vault.json` | No |
| When it was used, and that a call ran | Yes | Yes, from the server log | No |

- **On disk** there is one encrypted file (AES-256-GCM). Its key is random, and is locked with each person's password (scrypt). We hold neither.
- **While someone is signed in or a call is running**, files are unlocked in memory only (`/dev/shm`), then wiped.
- **Logs** carry fixed phrases such as "in the lobby". What Clarus prints is never passed on.
- **Lost password and lost recovery code** means the data is gone. We cannot get it back.

## What it learns

After each call Clarus keeps a few facts about the business and suggests decisions, each with the exact words behind it. They live in the same locked file. The customer can see and remove every one, or switch learning off, under "What Clarus knows". Nothing reaches the ledger or a call without their yes.

## What this does not protect against

- **Someone who controls the server could change this program** so it copies meetings while they are unlocked. If a customer needs protection from that too, run it on *their* hosting account: it is the same container.
- **Anthropic** receives what is said, to understand it. A customer can use their own key under Settings, under their own agreement.
- **Teams or Orvaly** already has the call.
- **For a Teams call** a browser runs inside the container, in private mode. It may use the container's own temporary disk while the call runs; that is never the volume.

## Settings for the host

| Variable | |
|---|---|
| `PUBLIC_URL` | The https address, https, no trailing slash |
| `SETUP_CODE` | 20+ random characters. Works once. Send the customer `PUBLIC_URL/w/setup#CODE` |
| `ANTHROPIC_API_KEY` | A key made only for this customer, with a monthly limit. Optional if they bring their own |

Mount a volume at `/data`. Allow 2 GB of memory: the Teams browser needs it. Run one copy only, never two.

Updating restarts it: check no call is running first (the log says "finished" after each). Everyone has to sign in again.

## Checks

`node -r tsx/cjs deploy/workspace/test.ts` tries to break in from outside, from another customer's copy, from the disk and from the logs. Add `--call` for a practice call.
