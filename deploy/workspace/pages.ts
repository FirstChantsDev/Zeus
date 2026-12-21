/**
 * The pages around the board: setting up, signing in, settings. Plain HTML, one
 * stylesheet and one script file, in the same colours as the board.
 */
const C = { bg: '#FAF8F3', surface: '#FFFFFF', ink: '#1C1A16', muted: '#5D5849', line: '#E3DED2', accent: '#2B3FC4', tint: '#EEF0FB', tintLine: '#C7CDF0', bad: '#8F3420' };
const FONTS = `https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400..700&family=Newsreader:ital,opsz,wght@0,6..72,400..600;1,6..72,500..600&display=swap`;

/** The strip above the board: where the next meeting is, and settings. */
export const LOOK = `
.ws-bar{height:44px;display:flex;justify-content:flex-end;align-items:center;gap:12px;padding:0 22px;font:500 13px var(--body);color:var(--t2);background:var(--bg-2);border-bottom:1px solid var(--line2);position:relative;z-index:200}
.ws-bar a{color:var(--blue);text-underline-offset:3px;margin-left:8px}
.ws-bar .on{display:flex;gap:2px;background:var(--line2);border-radius:999px;padding:2px}
.ws-bar button{font:600 13px var(--body);color:var(--t2);background:none;border:0;border-radius:999px;min-height:30px;padding:4px 13px;cursor:pointer}
.ws-bar button[aria-pressed=true]{background:var(--s1);color:var(--ink);cursor:default}.ws-bar button:focus-visible{outline:2px solid var(--blue)}
#wsSays{color:var(--red);margin-right:auto}
#ledger,#history,#knows,#briefing{top:44px!important}
@media (max-width:640px){.ws-bar{padding:0 14px}.ws-bar .lead{display:none}}
`;
/** Only for people who use more than one: which kind of meeting Clarus gets ready for. */
export const bar = (tools: Array<[string, string]>, now: string | null): string => `<nav class="ws-bar" aria-label="Clarus"><span id="wsSays" role="status"></span>${tools.length > 1 ? `<span class="lead">Next meeting on</span><div class="on" role="group" aria-label="Next meeting on">${tools.map(([id, label]) => `<button type="button" data-use="${id}" aria-pressed="${id === now}">${label}</button>`).join('')}</div>` : ''}<a href="/w/settings">Settings</a></nav>
<script>(() => { document.querySelectorAll('[data-use]').forEach((b) => b.addEventListener('click', async () => {
  if (b.getAttribute('aria-pressed') === 'true') return;
  const says = document.getElementById('wsSays'); says.textContent = '';
  try {
    const a = await (await fetch('/w/api/use', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: b.dataset.use }) })).json();
    if (a.ok) location.href = a.next || '/'; else says.textContent = a.error;
  } catch { says.textContent = 'Could not switch. Try again.'; }
})); })();</script>`;

export const STYLE = `
@import url('${FONTS}');
*{box-sizing:border-box;margin:0}
body{background:${C.bg};color:${C.ink};font:400 16px/1.55 'Instrument Sans',Helvetica,Arial,sans-serif;min-height:100dvh}
main{width:min(100% - 40px,440px);margin:0 auto;padding:clamp(40px,11vh,110px) 0 60px}
main.wide{width:min(100% - 40px,720px);padding-top:40px}
.mark{font:italic 600 23px 'Newsreader',Georgia,serif;margin-bottom:28px;display:block;color:inherit;text-decoration:none}.mark b{color:${C.accent}}
h1{font:500 clamp(30px,6vw,38px)/1.12 'Newsreader',Georgia,serif;letter-spacing:-.015em;text-wrap:balance;margin-bottom:12px}
h2{font:500 23px/1.25 'Newsreader',Georgia,serif;margin-bottom:6px}
p{text-wrap:pretty}.quiet{color:${C.muted}}.small{font-size:14px}
form,.stack{display:grid;gap:16px;margin-top:24px}
label{display:grid;gap:6px;font-weight:500;font-size:15px}
label small{font-weight:400;color:${C.muted};font-size:14px}
input{font:inherit;color:inherit;background:${C.surface};border:1px solid #9C917F;border-radius:8px;padding:11px 13px;width:100%;min-height:46px}
button,.btn{font:600 15px 'Instrument Sans',Helvetica,Arial,sans-serif;border-radius:8px;padding:11px 18px;min-height:46px;border:1px solid ${C.accent};background:${C.accent};color:#fff;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;transition:background-color .15s}
button:hover,.btn:hover{background:#22339F}
.plain{background:transparent;color:${C.accent}}.plain:hover{background:${C.tint}}
.danger{background:transparent;color:${C.bad};border-color:${C.bad}}.danger:hover{background:#F8E9E4}
button[disabled]{opacity:.6;cursor:default}
a{color:${C.accent};text-underline-offset:3px}
:focus-visible{outline:3px solid ${C.accent};outline-offset:2px}
.said{min-height:1.5em;font-size:15px}main>.said{margin:4px 0 14px}.said.bad{color:${C.bad}}.said.good{color:#1F6B50}
.pick{grid-template-columns:auto 1fr;align-items:start;gap:14px;background:${C.surface};border:1px solid ${C.line};border-radius:12px;padding:16px;cursor:pointer}.pick:hover{border-color:${C.tintLine}}.pick:has(:checked){border-color:${C.accent};background:${C.tint}}
.pick input{width:20px;height:20px;min-height:0;margin:2px 0 0;accent-color:${C.accent}}.pick small{display:block;margin-top:2px}
section{border-top:1px solid ${C.line};padding:26px 0}
.row{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:10px 0}
.row>span{min-width:0;overflow-wrap:anywhere}
.keep{background:${C.tint};border:1px solid ${C.tintLine};border-radius:8px;padding:16px;font:500 17px/1.7 ui-monospace,Consolas,monospace;overflow-wrap:anywhere;user-select:all}
.top{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:28px}.top .mark{margin:0}
.top div{display:flex;gap:10px}.top .btn,.top button{min-height:40px;padding:8px 14px}.top .btn,.top button{white-space:nowrap}@media (max-width:480px){.top{flex-wrap:wrap}}
ol.log{list-style:none;padding:0;margin-top:12px;font-size:14px;max-height:300px;overflow:auto}ol.log li{display:flex;gap:16px;padding:5px 0}ol.log time{color:${C.muted};flex:0 0 118px;font-variant-numeric:tabular-nums}
details summary{cursor:pointer;font-weight:500;color:${C.accent};padding:6px 0}
[hidden]{display:none!important}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;

const field = (name: string, label: string, extra = '', hint = '') =>
    `<label>${label}${hint ? `<small>${hint}</small>` : ''}<input name="${name}" required ${extra}></label>`;
const PASSWORD_HINT = 'At least 12 characters. Three or four random words works well.';
const who = `${field('name', 'Your name', 'autocomplete="name" maxlength="60"')}${field('email', 'Email', 'type="email" autocomplete="email"')}`;
const newPassword = field('password', 'Choose a password', 'type="password" autocomplete="new-password" minlength="12"', PASSWORD_HINT);
const said = '<p class="said" role="status" aria-live="polite"></p>';

const tool = (name: string, label: string, hint: string) => `<label class="pick"><input type="checkbox" name="${name}"><span>${label}<small>${hint}</small></span></label>`;
const pick = tool('teams', 'Microsoft Teams', 'Paste the meeting link and Clarus asks to be let in, like any guest.')
    + tool('orvaly', 'Orvaly', "Bring Clarus in with a code from your call. You'll sign in to Orvaly once.");

const PAGES = {
    setup: () => `<h1>Set up your Clarus</h1>
<p class="quiet">Clarus keeps track of the decisions in your calls. Only people you invite can open it.</p>
<form data-send="setup">${who}${newPassword}
<p class="small quiet">Your password locks your meetings. We don't have a copy, so we can't open your saved meetings or reset it for you.</p>
<button>Create my Clarus</button>${said}</form>
<div id="recovery" class="stack" hidden><p><b>Save this recovery code now.</b> It's the only way back in if you forget your password. It won't be shown again.</p>
<p class="keep" id="code"></p><button type="button" class="plain" data-copy="code">Copy the code</button><a class="btn" href="/">I've saved it, continue</a></div>`,
    signin: () => `<h1>Sign in</h1><form data-send="signin">${field('email', 'Email', 'type="email" autocomplete="username"')}${field('password', 'Password', 'type="password" autocomplete="current-password"')}
<button>Sign in</button>${said}</form><p class="small" style="margin-top:12px"><a href="/w/recover">I've forgotten my password</a></p>`,
    recover: () => `<h1>Get back in</h1><p class="quiet">Use the recovery code you saved when Clarus was set up.</p>
<form data-send="recover">${field('email', 'Email', 'type="email" autocomplete="username"')}${field('code', 'Recovery code', 'autocomplete="off" spellcheck="false"')}${newPassword}<button>Set my new password</button>${said}</form>
<p class="small" style="margin-top:12px"><a href="/w/signin">Back to sign in</a></p>`,
    join: () => `<h1>Join your team on Clarus</h1><p class="quiet">You'll be able to see every meeting and decision in this Clarus.</p>
<form data-send="join">${who}${newPassword}<button>Join</button>${said}</form>`,
    closed: () => `<h1>Not set up yet</h1><p>Open the setup link you were sent to start.</p>`,
    starting: () => `<h1>Getting Clarus ready</h1><p class="quiet">This page opens by itself in a few seconds.</p>`,
    meetings: () => `<h1>Where do you meet?</h1><p class="quiet">Pick every one you use. You can change this later in Settings.</p>
<form data-send="tools">${pick}<button>Continue</button>${said}</form>`,
    settings: () => `<div class="top"><a class="mark" href="/">Clarus<b>.</b></a><div><a class="btn plain" href="/">Open Clarus</a><button class="plain" data-do="signout">Sign out</button></div></div>
<h1>Settings</h1>${said}
<section><h2>Where you meet</h2><form data-send="tools" id="tools">${pick}<button>Save</button>${said}</form></section>
<section id="orvaly" hidden><h2>Orvaly</h2><p class="quiet" id="orvalySays">Checking…</p><div class="row"><a class="btn" id="connect" href="/w/orvaly/connect">Connect Orvaly</a><button class="plain" id="disconnect" data-do="orvaly-disconnect" data-sure="Clarus won't be able to join calls until you connect again. Disconnect?" hidden>Disconnect</button></div></section>
<section><h2>People</h2><p class="quiet">Everyone here can see every meeting and decision.</p><div id="people"></div><div id="invites"></div>
<details><summary>Invite someone</summary><form data-send="invite">${field('name', 'Their name', 'maxlength="60"')}${field('password', 'Your password', 'type="password" autocomplete="current-password"')}<button>Create an invitation link</button>${said}</form><div id="link" class="stack" hidden><p class="small">Send this privately. It works once, for 7 days.</p><p class="keep" id="inviteLink"></p><button type="button" class="plain" data-copy="inviteLink">Copy the link</button></div></details></section>
<section><h2>AI key</h2><p class="quiet" id="aiSays"></p><details><summary>Use your own Anthropic key</summary><form data-send="ai-key"><label>Key<small>Your calls are then billed to you, under your own agreement with Anthropic. Leave empty to remove it.</small><input name="key" type="password" autocomplete="off"></label><button>Save</button>${said}</form></details></section>
<section><h2>Your password</h2><details><summary>Change it</summary><form data-send="password">${field('password', 'Current password', 'type="password" autocomplete="current-password"')}${field('next', 'New password', 'type="password" autocomplete="new-password" minlength="12"', PASSWORD_HINT)}<button>Change password</button>${said}</form></details></section>
<section><h2>Your data</h2><p class="quiet">Meetings and decisions are locked with your password. They're sent to Anthropic's AI to be understood, and kept only here.</p>
<div class="row"><a class="btn plain" href="/w/export">Download everything</a></div>
<details><summary>Delete everything</summary><form data-send="delete"><p class="small">Removes every meeting, decision and sign-in for good. Nobody can bring it back.</p><label>Type: delete everything<input name="confirm" required autocomplete="off"></label>${field('password', 'Your password', 'type="password" autocomplete="current-password"')}<button class="danger">Delete everything</button>${said}</form></details></section>
<section><h2>What's happened</h2><p class="quiet">Who came in, and what they changed.</p><ol class="log" id="log" tabindex="0" aria-label="Activity"></ol></section>`,
};

export const page = (name: keyof typeof PAGES): string => {
    const wide = name === 'settings';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Clarus</title><link rel="stylesheet" href="/w/app.css"></head><body data-page="${name}"><main${wide ? ' class="wide"' : ''}>${wide ? '' : `<span class="mark">Clarus<b>.</b></span>`}${PAGES[name]()}</main><script src="/w/app.js"></script></body></html>`;
};

/** Text goes on the page as text, never as HTML. */
export const SCRIPT = `'use strict';
const $ = (id) => document.getElementById(id);
const secret = location.hash.slice(1);
const tell = (el, text, good) => { if (el) { el.textContent = text; el.className = 'said ' + (good ? 'good' : 'bad'); } };
const send = async (what, body) => {
  try {
    const r = await fetch('/w/api/' + what, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (r.status === 401 && document.body.dataset.page === 'settings' && !body.password) { location.href = '/w/signin'; return { ok: false, error: '' }; }
    return await r.json();
  } catch { return { ok: false, error: 'Could not reach Clarus. Check your connection and try again.' }; }
};
document.querySelectorAll('form[data-send]').forEach((form) => form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const what = form.dataset.send, button = form.querySelector('button'), out = form.querySelector('.said');
  const body = Object.fromEntries(new FormData(form));
  if (what === 'setup') body.code = secret;
  if (what === 'join') body.invite = secret;
  button.disabled = true; tell(out, 'One moment…', true);
  const a = await send(what, body);
  button.disabled = false;
  if (!a.ok) { tell(out, a.error || 'That did not work. Try again.'); return; }
  tell(out, '', true);
  if (what === 'setup') { history.replaceState(null, '', '/w/setup'); $('code').textContent = a.recovery; form.hidden = true; $('recovery').hidden = false; $('recovery').scrollIntoView({ block: 'nearest' }); return; }
  if (what === 'delete') { location.href = '/w/signin'; return; }
  if (['signin', 'recover', 'join'].includes(what)) { location.href = '/'; return; }
  if (what === 'tools') { if (a.next) { location.href = a.next; return; } if (document.body.dataset.page === 'meetings') { location.href = '/'; return; } tell(out, 'Saved.', true); load(); return; }
  form.reset();
  if (what === 'invite') { $('inviteLink').textContent = a.link; $('link').hidden = false; } else tell(out, 'Saved.', true);
  load();
}));
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.copy) { try { await navigator.clipboard.writeText($(b.dataset.copy).textContent); b.textContent = 'Copied'; } catch { b.textContent = 'Select it and copy by hand'; } return; }
  if (!b.dataset.do) return;
  if (b.dataset.sure && !confirm(b.dataset.sure)) return;
  const body = { id: b.dataset.id };
  if (b.dataset.do === 'remove') { body.password = prompt('Enter your password to remove them.'); if (!body.password) return; }
  const a = await send(b.dataset.do, body);
  if (b.dataset.do === 'signout' && a.ok) { location.href = '/w/signin'; return; }
  tell(document.querySelector('main > .said'), a.ok ? 'Done.' : a.error, a.ok); load();
});
const row = (text, label, what, id, sure) => {
  const d = document.createElement('div'); d.className = 'row';
  const s = document.createElement('span'); s.textContent = text; d.append(s);
  if (label) { const b = document.createElement('button'); b.className = 'plain'; b.textContent = label; b.dataset.do = what; b.dataset.id = id; if (sure) b.dataset.sure = sure; d.append(b); }
  return d;
};
async function load() {
  if (document.body.dataset.page !== 'settings') return;
  let a; try { a = await (await fetch('/w/api/me')).json(); } catch { return; }
  if (!a.ok) { location.href = '/w/signin'; return; }
  for (const t of ['teams', 'orvaly']) $('tools').elements[t].checked = a.tools.includes(t);
  $('orvaly').hidden = !a.tools.includes('orvaly');
  $('orvalySays').textContent = a.orvaly ? 'Connected. Clarus can join your calls when you bring it in.' : 'Connect Orvaly so Clarus can join your calls. You sign in on Orvaly\\'s own page.';
  $('connect').textContent = a.orvaly ? 'Connect again' : 'Connect Orvaly'; $('connect').className = a.orvaly ? 'btn plain' : 'btn'; $('disconnect').hidden = !a.orvaly;
  $('aiSays').textContent = a.aiKey ? 'Using your own key, ' + a.aiKey + '.' : 'Using the key that came with your Clarus.';
  $('people').replaceChildren(...a.people.map((p) => row(p.name + ' · ' + p.email + (p.id === a.me.id ? ' (you)' : ''), a.people.length > 1 && p.id !== a.me.id ? 'Remove' : '', 'remove', p.id)));
  $('invites').replaceChildren(...a.invites.map((i) => row('Invited: ' + i.name + ', until ' + new Date(i.expiresAt).toLocaleDateString(), 'Cancel', 'invite-cancel', i.id, 'Cancel this invitation?')));
  $('log').replaceChildren(...a.activity.map((n) => { const li = document.createElement('li'), t = document.createElement('time'), s = document.createElement('span'); t.textContent = new Date(n.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); s.textContent = n.who + ' ' + n.what; li.append(t, s); return li; }));
}
if (document.body.dataset.page === 'settings') {
  const top = document.querySelector('main > .said');
  if (secret === 'orvaly-connected') tell(top, 'Orvaly is connected.', true);
  if (secret === 'orvaly-failed') tell(top, 'Orvaly did not connect. Try again.');
  if (secret === 'start') tell(top, 'Almost there. Connect Orvaly so Clarus can join your calls.', true);
  history.replaceState(null, '', '/w/settings');
  load();
}
`;
