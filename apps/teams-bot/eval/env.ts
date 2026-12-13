/**
 * Loads ANTHROPIC_API_KEY (and anything else) from a .env file, whichever
 * folder the bench is started from: the current folder, apps/teams-bot,
 * or the repo root - the same .env the bot already uses.
 */
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

for (const file of [path.join(process.cwd(), '.env'), path.join(__dirname, '..', '.env'), path.join(__dirname, '..', '..', '..', '.env')]) {
    if (fs.existsSync(file)) dotenv.config({ path: file, quiet: true });
}
