# Clarus online

One site where anyone can sign up. Each account gets its own private Clarus: its own lock, storage, people and running copy, which joins their Teams, Google Meet and Orvaly calls. They choose which after signing up, and can switch on the board.

## Who can see what

| | An account and the people it invites | Calvin / FirstChants | Other customers |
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
- **Teams, Google Meet or Orvaly** already has the call.
- **For a Teams or Meet call** a browser runs inside the container, in private mode. It may use the container's own temporary disk while the call runs; that is never the volume.

## Settings for the host

| Variable | |
|---|---|
| `PUBLIC_URL` | The https address, https, no trailing slash |
| `SIGNUPS` | `closed` stops new accounts (invitations still work) |
| `MAX_ACCOUNTS`, `MAX_OPEN` | How many accounts, and how many open at once (200 and 12) |
| `FREE_CALLS` | Calls each account gets on the shared AI key (5) |
| `ANTHROPIC_API_KEY` | The shared key for free calls. Set a monthly limit on it at Anthropic |

Mount a volume at `/data`. Allow 2 GB of memory: the Teams browser needs it.

All accounts' copies run as the same system user in one container, so a fault in the Teams browser could in principle reach another account's open data. Before opening sign-ups widely, give each copy its own user or container. Run one copy only, never two.

Updating restarts it: check no call is running first (the log says "finished" after each). Everyone has to sign in again.

## Checks

`node -r tsx/cjs deploy/workspace/test.ts` tries to break in from outside, from another customer's copy, from the disk and from the logs. Add `--call` for a practice call.
