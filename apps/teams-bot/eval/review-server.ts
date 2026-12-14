/**
 * M3 (part 2): the answer-key review page.
 *
 *   npm run eval:review      then open http://localhost:4310
 *
 * Left: the meetings, unchecked first. Middle: the key - topic (what Clarus
 * is briefed with), what actually happened, the status, and for held
 * decisions what they wait on. Right: the transcript, searchable, so every
 * status can be checked against what was said. "Save and mark checked"
 * sets reviewed: true with your name. Only listens on this computer.
 */
import express from 'express';
import fs from 'fs';
import path from 'path';
import { AnswerKey, Transcript } from './types';
import { KEYS_DIR, TRANSCRIPTS_DIR, flags, readJson, stem, writeJson } from './paths';

const PORT = Number(flags(process.argv.slice(2)).port || 4310);
const STATUSES = ['decided', 'conditional', 'needs-approval', 'not-agreed', 'unclear'];

const app = express();
app.use(express.json({ limit: '2mb' }));

const keyPath = (id: string) => path.join(KEYS_DIR, `${stem(id)}.json`);

app.get('/api/keys', (_req, res) => {
    const files = fs.existsSync(KEYS_DIR) ? fs.readdirSync(KEYS_DIR).filter((f) => f.endsWith('.json')).sort() : [];
    res.json(files.map((f) => {
        const k = readJson<AnswerKey>(path.join(KEYS_DIR, f));
        return { meetingId: k.meetingId, source: k.source, reviewed: k.reviewed, decisions: k.decisions.length, missingTopics: k.decisions.filter((d) => !d.topic.trim()).length };
    }));
});

app.get('/api/keys/:id', (req, res) => {
    const file = keyPath(req.params.id);
    if (!fs.existsSync(file)) { res.status(404).json({ error: 'No such key' }); return; }
    const key = readJson<AnswerKey>(file);
    const tFile = path.join(TRANSCRIPTS_DIR, `${stem(key.meetingId)}.json`);
    const transcript = fs.existsSync(tFile) ? readJson<Transcript>(tFile) : null;
    res.json({ key, transcript });
});

app.post('/api/keys/:id', (req, res) => {
    const file = keyPath(req.params.id);
    if (!fs.existsSync(file)) { res.status(404).json({ error: 'No such key' }); return; }
    const before = readJson<AnswerKey>(file);
    const incoming = req.body as Partial<AnswerKey>;
    if (!Array.isArray(incoming.decisions)) { res.status(400).json({ error: 'decisions missing' }); return; }
    const decisions = incoming.decisions.map((d, i) => ({
        id: String(d.id || `d${i + 1}`),
        topic: String(d.topic || '').trim(),
        statement: String(d.statement || '').trim(),
        status: (STATUSES.includes(String(d.status)) ? d.status : 'unclear') as AnswerKey['decisions'][number]['status'],
        ...(d.condition ? { condition: String(d.condition).trim() } : {}),
        ...(d.owner ? { owner: String(d.owner).trim() } : {}),
        ...(d.reason ? { reason: String(d.reason).trim() } : {}),
        ...(d.decoy ? { decoy: true } : {}),
    })).filter((d) => d.topic || d.statement);
    const updated: AnswerKey = {
        ...before,
        decisions,
        notes: typeof incoming.notes === 'string' ? incoming.notes : before.notes,
        reviewed: Boolean(incoming.reviewed),
        ...(incoming.reviewed ? { reviewedBy: String(incoming.reviewedBy || 'unknown') } : {}),
    };
    writeJson(file, updated);
    res.json({ ok: true });
});

app.get('/', (_req, res) => {
    res.type('html').send(PAGE);
});

app.listen(PORT, '127.0.0.1', () => {
    console.log(`Answer-key review: http://localhost:${PORT}`);
});

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Clarus test bench - answer keys</title>
<style>
body{margin:0;font:14px/1.45 system-ui,sans-serif;color:#1c1a16;background:#faf8f3;display:grid;grid-template-columns:240px 1fr 420px;height:100vh}
aside,main,section{overflow:auto;padding:16px;border-right:1px solid #e3ded2}
h1{font-size:16px;margin:0 0 12px}h2{font-size:15px;margin:0 0 8px}
button{font:inherit;cursor:pointer;border:1px solid #c9c3b4;background:#fff;border-radius:999px;padding:6px 14px}
button.primary{background:#2b3fc4;border-color:#2b3fc4;color:#fff}
.meet{display:block;width:100%;text-align:left;border-radius:8px;margin:0 0 4px;padding:6px 8px}
.meet.on{border-color:#2b3fc4}.ok{color:#1f7659}.todo{color:#a07826}
.card{background:#fff;border:1px solid #e3ded2;border-radius:10px;padding:12px;margin:0 0 12px}
label{display:block;font-size:12px;color:#5d5849;margin:8px 0 2px}
input,select,textarea{font:inherit;width:100%;box-sizing:border-box;border:1px solid #c9c3b4;border-radius:6px;padding:6px}
.line{margin:0 0 4px}.who{font-weight:600}.hit{background:#fff1b8}
.row{display:flex;gap:8px;align-items:center;margin-top:12px}
</style></head><body>
<aside><h1>Answer keys</h1><div id="list"></div></aside>
<main><div id="editor"><p>Pick a meeting on the left.</p></div></main>
<section><h2>Transcript</h2><label for="find">Search the transcript</label><input id="find" placeholder="e.g. agreed, subject to, price"><div id="transcript"></div></section>
<script>
const STATUSES = ${JSON.stringify(STATUSES)};
let current = null, transcript = null;
const el = (tag, props = {}, kids = []) => { const n = document.createElement(tag); Object.assign(n, props); kids.forEach(k => n.append(k)); return n; };
async function loadList() {
  const keys = await (await fetch('/api/keys')).json();
  keys.sort((a, b) => Number(a.reviewed) - Number(b.reviewed) || a.meetingId.localeCompare(b.meetingId));
  const list = document.getElementById('list'); list.replaceChildren();
  list.append(el('p', { textContent: keys.filter(k => k.reviewed).length + ' of ' + keys.length + ' checked' }));
  for (const k of keys) {
    const b = el('button', { className: 'meet' + (current && current.meetingId === k.meetingId ? ' on' : '') });
    b.append(el('span', { className: k.reviewed ? 'ok' : 'todo', textContent: k.reviewed ? 'Checked ' : 'To check ' }), k.meetingId);
    if (k.missingTopics) b.append(el('div', { textContent: k.missingTopics + ' topic(s) missing - run eval:draft' }));
    b.onclick = () => open(k.meetingId);
    list.append(b);
  }
}
async function open(id) {
  const data = await (await fetch('/api/keys/' + encodeURIComponent(id))).json();
  current = data.key; transcript = data.transcript; render(); renderTranscript(); loadList();
}
function field(d, name, labelText, multiline) {
  const id = 'f-' + d.id + '-' + name;
  const input = el(multiline ? 'textarea' : 'input', { id, value: d[name] || '', rows: 2 });
  input.oninput = () => { d[name] = input.value; };
  return [el('label', { htmlFor: id, textContent: labelText }), input];
}
function render() {
  const ed = document.getElementById('editor'); ed.replaceChildren();
  ed.append(el('h1', { textContent: current.meetingId + (current.reviewed ? ' (checked)' : ' (draft)') }));
  ed.append(el('p', { textContent: current.draftedBy }));
  if (current.notes) ed.append(el('p', { textContent: 'Note: ' + current.notes }));
  current.decisions.forEach((d, i) => {
    const c = el('div', { className: 'card' });
    c.append(el('h2', { textContent: (d.decoy ? 'Decoy (from another meeting) ' : 'Decision ') + d.id }));
    c.append(...field(d, 'topic', 'Topic Clarus is briefed with (must not give the answer away)'));
    c.append(...field(d, 'statement', 'What actually happened', true));
    const sid = 'f-' + d.id + '-status';
    const sel = el('select', { id: sid });
    STATUSES.forEach(s => sel.append(el('option', { value: s, textContent: s, selected: d.status === s })));
    sel.onchange = () => { d.status = sel.value; };
    c.append(el('label', { htmlFor: sid, textContent: 'Status a perfect ledger records' }), sel);
    c.append(...field(d, 'condition', 'Waiting on (only for conditional / needs-approval)'));
    c.append(...field(d, 'owner', 'Who agreed it (if said)'));
    c.append(...field(d, 'reason', 'Reason given (if said)'));
    const rm = el('button', { textContent: 'Remove this decision' });
    rm.onclick = () => { current.decisions.splice(i, 1); render(); };
    c.append(el('div', { className: 'row' }, [rm]));
    ed.append(c);
  });
  const add = el('button', { textContent: 'Add a decision' });
  add.onclick = () => { current.decisions.push({ id: 'd' + (current.decisions.length + 1), topic: '', statement: '', status: 'decided' }); render(); };
  const nameId = 'reviewer';
  const name = el('input', { id: nameId, value: localStorage.getItem('reviewer') || '' });
  const save = el('button', { className: 'primary', textContent: 'Save and mark checked' });
  save.onclick = () => persist(true, name.value);
  const draft = el('button', { textContent: 'Save as draft' });
  draft.onclick = () => persist(false, name.value);
  ed.append(add, el('label', { htmlFor: nameId, textContent: 'Your name' }), name, el('div', { className: 'row' }, [save, draft]));
}
async function persist(reviewed, who) {
  try { localStorage.setItem('reviewer', who); } catch (e) {}
  if (reviewed && current.decisions.some(d => !d.topic.trim())) { alertBox('Every decision needs a topic before it can be marked checked.'); return; }
  const r = await fetch('/api/keys/' + encodeURIComponent(current.meetingId), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...current, reviewed, reviewedBy: who }) });
  if (r.ok) { current.reviewed = reviewed; render(); loadList(); alertBox(reviewed ? 'Saved and marked checked.' : 'Saved as draft.'); }
}
function alertBox(text) { const p = el('p', { textContent: text, className: 'ok' }); document.getElementById('editor').prepend(p); setTimeout(() => p.remove(), 3000); }
function renderTranscript() {
  const box = document.getElementById('transcript'); box.replaceChildren();
  if (!transcript) { box.append(el('p', { textContent: 'Transcript not found - run the loader.' })); return; }
  const q = document.getElementById('find').value.trim().toLowerCase();
  for (const l of transcript.lines) {
    const p = el('p', { className: 'line' + (q && l.text.toLowerCase().includes(q) ? ' hit' : '') });
    const m = Math.floor(l.t / 60), s = String(Math.floor(l.t % 60)).padStart(2, '0');
    p.append(el('span', { className: 'who', textContent: m + ':' + s + ' ' + l.speaker + ': ' }), l.text);
    box.append(p);
  }
  const first = box.querySelector('.hit'); if (first) first.scrollIntoView({ block: 'center' });
}
document.getElementById('find').oninput = renderTranscript;
loadList();
</script></body></html>`;
