/**
 * The lock on one customer's Clarus.
 *
 * Everything a customer's Clarus knows (meetings, ledger, sign-ins, settings)
 * is kept on disk as ONE encrypted file. The key to it is random, and is itself
 * locked with each person's password. The host has neither, so whoever runs
 * the server cannot read the meetings from its disk, its backups or its logs.
 *
 * While someone is signed in, or a call is running, the files are unlocked into
 * a memory-only folder that Clarus works in. Changes are locked and saved
 * every few seconds. When nobody needs them the folder is wiped.
 *
 * What this does NOT do: stop someone who controls the server from changing
 * this program itself. That is said plainly in README.md.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const B64 = 'base64url' as const;
// ~64 MB and a noticeable fraction of a second per guess.
const SCRYPT = { N: 2 ** 16, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

type Sealed = { iv: string, tag: string, data: string };
type Lock = Sealed & { salt: string };
export type Person = { id: string, name: string, email: string, lock: Lock, addedAt: string };
type Invite = { id: string, name: string, lock: Lock, expiresAt: string };
type VaultFile = { v: 1, id: string, createdAt: string, people: Person[], invites: Invite[], recovery: Lock };

const derive = (secret: string, salt: Buffer): Promise<Buffer> => new Promise((ok, no) =>
    crypto.scrypt(secret.normalize('NFKC'), salt, 32, SCRYPT, (e, k) => (e ? no(e) : ok(k))));

const seal = (key: Buffer, plain: Buffer, bound: string): Sealed => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(bound));
    const data = Buffer.concat([c.update(plain), c.final()]);
    return { iv: iv.toString(B64), tag: c.getAuthTag().toString(B64), data: data.toString(B64) };
};
/** Throws when the key is wrong or a single byte was changed. */
const open = (key: Buffer, s: Sealed, bound: string): Buffer => {
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(s.iv, B64), { authTagLength: 16 });
    d.setAAD(Buffer.from(bound));
    d.setAuthTag(Buffer.from(s.tag, B64));
    return Buffer.concat([d.update(Buffer.from(s.data, B64)), d.final()]);
};

const writeSafely = (file: string, text: string) => {
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
};

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const sameText = (a: string, b: string) => crypto.timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

/** Only these leave memory. Logs and scratch files are dropped with the folder. */
const KEPT = ['records', 'ledger', 'secrets'];

export class Vault {
    private readonly vaultFile: string;
    private readonly dataFile: string;
    private readonly usedCodes: string;
    private key: Buffer | null = null;
    private savedPrint = '';

    /** `disk` survives restarts and holds only locked files. `memory` is the unlocked folder. */
    constructor(private readonly disk: string, public readonly memory: string) {
        fs.mkdirSync(disk, { recursive: true, mode: 0o700 });
        this.vaultFile = path.join(disk, 'vault.json');
        this.dataFile = path.join(disk, 'data.locked');
        this.usedCodes = path.join(disk, 'used-setup-codes.json');
        this.wipeMemory(); // anything left by a crash
    }

    exists() { return fs.existsSync(this.vaultFile); }
    unlocked() { return this.key !== null; }
    private read(): VaultFile { return JSON.parse(fs.readFileSync(this.vaultFile, 'utf8')); }
    private write(v: VaultFile) { writeSafely(this.vaultFile, JSON.stringify(v, null, 2)); }
    people() { return this.exists() ? this.read().people.map(({ id, name, email, addedAt }) => ({ id, name, email, addedAt })) : []; }
    invites() { return this.exists() ? this.read().invites.filter((i) => Date.parse(i.expiresAt) > Date.now()).map(({ id, name, expiresAt }) => ({ id, name, expiresAt })) : []; }

    private async lockFor(secret: string, key: Buffer, bound: string): Promise<Lock> {
        const salt = crypto.randomBytes(16);
        return { salt: salt.toString(B64), ...seal(await derive(secret, salt), key, bound) };
    }
    private async tryLock(secret: string, lock: Lock, bound: string): Promise<Buffer | null> {
        try { return open(await derive(secret, Buffer.from(lock.salt, B64)), lock, bound); } catch { return null; }
    }

    /** A setup code works once, ever - even after everything is deleted. */
    setupCodeUsed(code: string) {
        try { return (JSON.parse(fs.readFileSync(this.usedCodes, 'utf8')) as string[]).includes(hash(code)); } catch { return false; }
    }

    /** The customer's first person. Returns the recovery code, which is shown once and never stored. */
    async create(who: { name: string, email: string, password: string }, setupCode: string): Promise<{ person: Person, recovery: string }> {
        if (this.exists()) throw new Error('already set up');
        const id = crypto.randomUUID();
        const key = crypto.randomBytes(32);
        const recovery = (crypto.randomBytes(20).toString('hex').match(/.{5}/g) ?? []).join('-');
        const personId = crypto.randomUUID();
        const person: Person = { id: personId, name: who.name, email: who.email.toLowerCase(), addedAt: new Date().toISOString(), lock: await this.lockFor(who.password, key, `${id}:person:${personId}`) };
        const recoveryLock = await this.lockFor(recovery, key, `${id}:recovery`);
        if (this.exists()) throw new Error('already set up'); // two people racing for the one code
        let used: string[] = [];
        try { used = JSON.parse(fs.readFileSync(this.usedCodes, 'utf8')); } catch { /* first one */ }
        writeSafely(this.usedCodes, JSON.stringify([...used, hash(setupCode)]));
        this.write({ v: 1, id, createdAt: new Date().toISOString(), people: [person], invites: [], recovery: recoveryLock });
        this.key = key;
        this.openMemory();
        this.save(true);
        return { person, recovery };
    }

    /** null for a wrong email OR a wrong password, taking the same time either way. */
    async signIn(email: string, password: string): Promise<Person | null> {
        const v = this.read();
        const person = v.people.find((p) => sameText(p.email, email.trim().toLowerCase()));
        const key = await this.tryLock(password, person?.lock ?? v.recovery, person ? `${v.id}:person:${person.id}` : 'nobody');
        if (!person || !key) return null;
        this.unlockWith(key);
        return person;
    }

    async recover(email: string, code: string, newPassword: string): Promise<Person | null> {
        const v = this.read();
        const key = await this.tryLock(code.trim().toLowerCase(), v.recovery, `${v.id}:recovery`);
        const person = v.people.find((p) => p.email === email.trim().toLowerCase());
        if (!key || !person) return null;
        person.lock = await this.lockFor(newPassword, key, `${v.id}:person:${person.id}`);
        this.write(v);
        this.unlockWith(key);
        return person;
    }

    async changePassword(personId: string, current: string, next: string): Promise<boolean> {
        const v = this.read();
        const person = v.people.find((p) => p.id === personId);
        const key = person && await this.tryLock(current, person.lock, `${v.id}:person:${person.id}`);
        if (!person || !key) return false;
        person.lock = await this.lockFor(next, key, `${v.id}:person:${person.id}`);
        this.write(v);
        return true;
    }

    async checkPassword(personId: string, password: string): Promise<boolean> {
        const v = this.read();
        const person = v.people.find((p) => p.id === personId);
        return Boolean(person && await this.tryLock(password, person.lock, `${v.id}:person:${person.id}`));
    }

    /** A colleague. The secret in the link is the only thing that opens it, once, for 7 days. */
    async invite(name: string): Promise<string> {
        if (!this.key) throw new Error('locked');
        const v = this.read();
        const id = crypto.randomUUID(), secret = crypto.randomBytes(32).toString(B64);
        const lock = await this.lockFor(secret, this.key, `${v.id}:invite:${id}`);
        v.invites = [...v.invites.filter((i) => Date.parse(i.expiresAt) > Date.now()), { id, name, lock, expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() }];
        this.write(v);
        return `${id}.${secret}`;
    }
    cancelInvite(id: string) { const v = this.read(); v.invites = v.invites.filter((i) => i.id !== id); this.write(v); }

    async accept(token: string, who: { name: string, email: string, password: string }): Promise<Person | 'taken' | null> {
        const [id, secret] = token.split('.');
        const v = this.read();
        const invite = v.invites.find((i) => i.id === id && Date.parse(i.expiresAt) > Date.now());
        const key = invite && secret ? await this.tryLock(secret, invite.lock, `${v.id}:invite:${id}`) : null;
        if (!key) return null;
        const email = who.email.toLowerCase();
        const personId = crypto.randomUUID();
        const lock = await this.lockFor(who.password, key, `${v.id}:person:${personId}`);
        const now = this.read(); // may have changed while the lock was made
        if (!now.invites.some((i) => i.id === id)) return null;
        if (now.people.some((p) => p.email === email)) return 'taken';
        const person: Person = { id: personId, name: who.name, email, addedAt: new Date().toISOString(), lock };
        this.write({ ...now, people: [...now.people, person], invites: now.invites.filter((i) => i.id !== id) });
        this.unlockWith(key);
        return person;
    }

    /** Takes someone's access away. The last person cannot be removed. */
    remove(personId: string): boolean {
        const v = this.read();
        if (v.people.length < 2 || !v.people.some((p) => p.id === personId)) return false;
        this.write({ ...v, people: v.people.filter((p) => p.id !== personId) });
        return true;
    }

    // ── the unlocked folder ─────────────────────────────────────────────

    private unlockWith(key: Buffer) {
        if (this.key) return; // already open for someone else
        this.key = key;
        this.openMemory();
    }

    private wipeMemory() { fs.rmSync(this.memory, { recursive: true, force: true }); }

    private openMemory() {
        this.wipeMemory();
        for (const d of KEPT) fs.mkdirSync(path.join(this.memory, d), { recursive: true, mode: 0o700 });
        if (!fs.existsSync(this.dataFile)) return;
        const files = JSON.parse(open(this.key!, JSON.parse(fs.readFileSync(this.dataFile, 'utf8')), `${this.read().id}:data`).toString('utf8')) as Record<string, string>;
        for (const [name, content] of Object.entries(files)) {
            const target = path.resolve(this.memory, name);
            if (!target.startsWith(path.resolve(this.memory) + path.sep)) continue;
            fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
            fs.writeFileSync(target, Buffer.from(content, 'base64'), { mode: 0o600 });
        }
        this.savedPrint = this.print();
    }

    private list(): string[] {
        const out: string[] = [];
        const walk = (rel: string) => {
            let names: fs.Dirent[] = [];
            try { names = fs.readdirSync(path.join(this.memory, rel), { withFileTypes: true }); } catch { return; }
            for (const n of names) {
                const p = path.posix.join(rel, n.name);
                if (n.isDirectory()) walk(p); else if (n.isFile() && !n.name.endsWith('.tmp')) out.push(p);
            }
        };
        KEPT.forEach(walk);
        return out.sort();
    }
    private print(): string {
        return this.list().map((f) => { try { const s = fs.statSync(path.join(this.memory, f)); return `${f}:${s.size}:${s.mtimeMs}`; } catch { return ''; } }).join('|');
    }

    /** Locks and saves whatever changed. Cheap when nothing did. */
    save(force = false): boolean {
        if (!this.key) return false;
        const print = this.print();
        if (!force && print === this.savedPrint) return false;
        const files: Record<string, string> = {};
        for (const f of this.list()) { try { files[f] = fs.readFileSync(path.join(this.memory, f)).toString('base64'); } catch { /* deleted meanwhile */ } }
        if (fs.existsSync(this.dataFile)) fs.copyFileSync(this.dataFile, `${this.dataFile}.previous`);
        writeSafely(this.dataFile, JSON.stringify(seal(this.key, Buffer.from(JSON.stringify(files)), `${this.read().id}:data`)));
        this.savedPrint = print;
        return true;
    }

    /** Saves, forgets the key and wipes the unlocked folder. */
    lock() {
        if (!this.key) return;
        this.save();
        this.key.fill(0);
        this.key = null;
        this.wipeMemory();
        this.savedPrint = '';
    }

    /** Everything, readable, for the customer to take away. */
    export(): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const f of this.list()) {
            if (f.startsWith('secrets/')) continue; // sign-ins are not theirs to carry around in a file
            const text = fs.readFileSync(path.join(this.memory, f), 'utf8');
            try { out[f] = JSON.parse(text); } catch { out[f] = text; }
        }
        return out;
    }

    /** Gone for good, including the backup copy. */
    destroy() {
        this.key?.fill(0);
        this.key = null;
        this.wipeMemory();
        for (const f of [this.dataFile, `${this.dataFile}.previous`, this.vaultFile]) fs.rmSync(f, { force: true });
    }
}
