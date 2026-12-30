/**
 * The pages around the board: signing up, logging in, settings. Plain HTML, one
 * stylesheet and one script file. Logo, fonts and colours are meetclarus.com's.
 */
const C = { bg: '#F6F8FC', surface: '#FFFFFF', ink: '#101A39', muted: '#4E5A73', line: '#DAE0EC', edge: '#8B95AB', blue: '#274BCF', deep: '#1C389F', tint: '#EDF1FD', tintLine: '#C3CFF5', bad: '#A93226', good: '#1F6B50' };
const FONTS = 'https://fonts.googleapis.com/css2?family=DM+Sans:opsz,wght@9..40,400..700&family=Instrument+Serif:ital@0;1&display=swap';
const SANS = "'DM Sans',Arial,sans-serif", SERIF = "'Instrument Serif','Times New Roman',serif";
const MARK = '<path d="M32 7.9a17 17 0 1 0 0 24.2"/><path d="M34 16a10.5 10.5 0 1 0 0 8"/>';
const LOGO = `<svg class="cl-mark" viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="4.4" stroke-linecap="round" aria-hidden="true">${MARK}</svg>Clarus`;
export const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" fill="none" stroke="${C.blue}" stroke-width="4.4" stroke-linecap="round">${MARK}</svg>`;

/** The board, in the product's own logo and words. */
export const brand = (html: string): string => html
    .replaceAll('Clarus<em>.</em>', LOGO)
    .replace(/(id="chatOffNote"[^>]*>)[^<]*/, '$1Clarus needs an AI key before it can start. <a href="/settings#ai">Add one in Settings</a>')
    .replace('</head>', '<link rel="icon" href="/favicon.svg"></head>');

/** Laid over Clarus's own board, which takes every colour from these names. */
export const LOOK = `
@import url('${FONTS}');
:root{--bg:${C.bg};--bg-2:#EEF2F9;--s2:#FAFBFE;--s3:#EEF2F9;--line:#E6EAF3;--line2:${C.line};--dash:#BFC8DA;--ink:${C.ink};--t1:${C.ink};--t2:${C.muted};--t3:#66718A;--t4:#7F89A0;--blue:${C.blue};--blue-bg:${C.tint};--blue-bd:${C.tintLine};--blue-2:#3E57B5;--blue-track:#D5DEF9;--head:${SANS};--body:${SANS};--shadow:0 24px 60px rgba(16,26,57,.07)}
.cl-mark{width:1.15em;height:1.15em;margin-right:.36em;flex:none}
.wordmark,.brief-mark{display:inline-flex;align-items:center;font-family:${SANS};font-style:normal;font-weight:600;letter-spacing:-.05em;color:${C.ink}}
.brief-mark{display:flex}
.brief-title{font-weight:600;letter-spacing:-.035em}
.ws-bar{height:46px;display:flex;justify-content:flex-end;align-items:center;gap:12px;padding:0 22px;font:500 13px ${SANS};color:#DCE4FF;background:${C.ink};position:relative;z-index:200}
.ws-bar a{color:#fff;text-decoration:none;border-radius:999px;padding:6px 12px}.ws-bar a:hover{background:rgba(255,255,255,.12)}
.ws-bar .who{margin-right:auto;font-weight:600;color:#fff;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ws-bar .on{display:flex;gap:2px;background:rgba(255,255,255,.12);border-radius:999px;padding:3px}
.ws-bar button{font:600 13px ${SANS};color:#DCE4FF;background:none;border:0;border-radius:999px;min-height:28px;padding:4px 13px;cursor:pointer}
.ws-bar button[aria-pressed=true]{background:#fff;color:${C.ink};cursor:default}
.ws-bar :focus-visible{outline:2px solid #fff;outline-offset:2px}
#wsSays:not(:empty){color:#FFD3C9}
#ledger,#history,#knows,#briefing{top:46px!important}
.ws-bar .tabs{display:flex;gap:4px;margin-right:auto}
.ws-bar .tabs button[aria-current=page]{background:#fff;color:${C.ink}}
.ws-bar .tabs button:hover:not([aria-current=page]){background:rgba(255,255,255,.12)}
.ws-bar .who{margin-right:8px;padding-right:14px;border-right:1px solid rgba(255,255,255,.2);max-width:22ch}
#briefing .brief-note:has(a[onclick^="openLedger"]),.led-connect{display:none}
@media (max-width:760px){.ws-bar{height:auto;flex-wrap:wrap;padding:8px 14px;gap:8px}.ws-bar .lead,.ws-bar .who{display:none}.ws-bar .tabs{order:9;flex-basis:100%;overflow-x:auto;scrollbar-width:none;margin:0;gap:2px;justify-content:space-between}.ws-bar .tabs::-webkit-scrollbar{display:none}.ws-bar .tabs button{white-space:nowrap;font-size:12.5px;padding:4px 7px}#ledger,#history,#knows,#briefing{top:var(--bar,92px)!important}}
`;
const safe = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Whose Clarus this is, and - for people who use more than one - which kind of meeting is next. */
export const bar = (tools: Array<[string, string]>, now: string | null, who: string): string => `<nav class="ws-bar" aria-label="Clarus"><span class="who">${safe(who)}</span><div class="tabs"><button type="button" data-view="history">Past meetings</button><button type="button" data-view="ledger">Decision ledger</button><button type="button" data-view="knows">What Clarus knows</button></div><span id="wsSays" role="status"></span>${tools.length > 1 ? `<span class="lead">Next meeting on</span><div class="on" role="group" aria-label="Next meeting on">${tools.map(([id, label]) => `<button type="button" data-use="${id}" aria-pressed="${id === now}">${label}</button>`).join('')}</div>` : ''}<a href="/settings">Settings</a></nav>
<script>(() => {
  // The three views are the board's own panels: open one, close the rest; the open one again closes it.
  const views = { history: () => openHistory(), ledger: () => openLedger(), knows: () => openKnows() };
  const tabs = [...document.querySelectorAll('[data-view]')];
  const mark = () => tabs.forEach((t) => { const open = document.getElementById(t.dataset.view)?.classList.contains('show'); if (open) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current'); });
  tabs.forEach((t) => t.addEventListener('click', () => {
    const was = document.getElementById(t.dataset.view)?.classList.contains('show');
    Object.keys(views).forEach((v) => document.getElementById(v)?.classList.remove('show'));
    if (!was) views[t.dataset.view]();
    mark();
  }));
  new MutationObserver(mark).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
  const bar = document.querySelector('.ws-bar'), fit = () => document.documentElement.style.setProperty('--bar', bar.offsetHeight + 'px');
  addEventListener('resize', fit); fit();
})();
(() => { document.querySelectorAll('[data-use]').forEach((b) => b.addEventListener('click', async () => {
  if (b.getAttribute('aria-pressed') === 'true') return;
  const says = document.getElementById('wsSays'); says.textContent = '';
  try {
    const a = await (await fetch('/account/use', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: b.dataset.use }) })).json();
    if (a.ok) location.href = a.next || '/'; else says.textContent = a.error;
  } catch { says.textContent = 'Could not switch. Try again.'; }
})); })();</script>`;

export const STYLE = `
@import url('${FONTS}');
*{box-sizing:border-box;margin:0}
html{scroll-behavior:smooth;scroll-padding-top:20px}
body{background:${C.bg};color:${C.ink};font:400 16px/1.55 ${SANS};min-height:100dvh}
.logo{display:inline-flex;align-items:center;font-weight:600;font-size:25px;letter-spacing:-.05em;color:inherit;text-decoration:none}
.cl-mark{width:1.15em;height:1.15em;margin-right:.36em;flex:none}
h1{font-weight:600;font-size:clamp(30px,5vw,38px);line-height:1.12;letter-spacing:-.03em;text-wrap:balance;margin-bottom:10px}
h2{font-weight:600;font-size:20px;line-height:1.3;letter-spacing:-.02em;margin-bottom:5px}
p{text-wrap:pretty}.quiet{color:${C.muted}}.small{font-size:14px}
a{color:${C.blue};text-underline-offset:3px}

/* Signing up and logging in: the form beside what you are getting. */
.split{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.05fr);min-height:100dvh;background:${C.surface}}
.side{display:flex;flex-direction:column;padding:32px clamp(24px,5vw,72px) 40px}
.side main{width:100%;max-width:410px;margin:auto;padding:44px 0}
.sky{position:relative;overflow:hidden;color:#fff;display:flex;flex-direction:column;justify-content:center;gap:clamp(32px,6vh,60px);padding:48px clamp(28px,5vw,76px);background:radial-gradient(120% 62% at 78% 108%,#FFC98F 0%,#F2A08C 24%,rgba(176,122,190,.75) 46%,rgba(70,84,186,0) 74%),linear-gradient(172deg,#07154A 0%,#15348F 46%,#4259B8 76%,#8E7CC6 100%)}
.sky .say{font-weight:500;font-size:clamp(36px,4.1vw,58px);line-height:1.04;letter-spacing:-.035em}
.sky .say em{display:block;font:italic 400 1.1em/1.05 ${SERIF};letter-spacing:-.02em}
.shot{background:#fff;color:${C.ink};border-radius:18px;padding:22px;max-width:470px;box-shadow:0 30px 70px rgba(7,16,60,.34)}
.shot header{display:flex;justify-content:space-between;gap:12px;font-size:13.5px;color:${C.muted};margin-bottom:14px}.shot header b{color:${C.ink};font-weight:600}
.shot .d{border-top:1px solid ${C.line};padding:13px 0}.shot .d:last-child{padding-bottom:0}
.shot .d div{display:flex;justify-content:space-between;gap:14px;align-items:baseline;font-weight:600;font-size:16px;letter-spacing:-.01em}
.shot .d span{font-size:12.5px;font-weight:600;border-radius:999px;padding:3px 10px;white-space:nowrap;background:#E8F4EE;color:${C.good}}.shot .d span.w{background:#FDF3DF;color:#805A10}
.shot .d p{font-size:14px;line-height:1.45;color:${C.muted};margin-top:3px}
@media (max-width:900px){.split{grid-template-columns:1fr}.side{padding:24px 22px 32px}.side main{padding:36px 0;margin:0 auto}.sky{padding:44px 22px 52px;gap:30px}.shot{padding:18px}}

form,.stack{display:grid;gap:16px;margin-top:24px}
label{display:grid;gap:6px;font-weight:500;font-size:15px}
label small{font-weight:400;color:${C.muted};font-size:14px}
input{font:inherit;color:inherit;background:${C.surface};border:1px solid ${C.edge};border-radius:10px;padding:11px 14px;width:100%;min-height:48px}
input:hover{border-color:${C.muted}}
button,.btn{font:600 15.5px ${SANS};border-radius:999px;padding:12px 22px;min-height:48px;border:1px solid ${C.blue};background:${C.blue};color:#fff;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;transition:background-color .15s,border-color .15s}
button:hover,.btn:hover{background:${C.deep};border-color:${C.deep}}
.plain{background:transparent;color:${C.ink};border-color:${C.line}}.plain:hover{background:${C.bg};border-color:${C.edge}}
.danger{background:transparent;color:${C.bad};border-color:${C.bad}}.danger:hover{background:#FBEDEA;border-color:${C.bad}}
button[disabled]{opacity:.6;cursor:default}
:focus-visible{outline:3px solid ${C.blue};outline-offset:2px}
.said{font-size:15px}.said:empty{display:none}.said.bad{color:${C.bad}}.said.good{color:${C.good}}
.keep{background:${C.tint};border:1px solid ${C.tintLine};border-radius:12px;padding:16px;font:500 16.5px/1.7 ui-monospace,Consolas,monospace;overflow-wrap:anywhere;user-select:all}
.two{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.foot{margin-top:22px}
.pick{grid-template-columns:auto 1fr;align-items:start;gap:14px;background:${C.surface};border:1px solid ${C.line};border-radius:14px;padding:17px;cursor:pointer;transition:border-color .15s,background-color .15s}.pick:hover{border-color:${C.edge}}.pick:has(:checked){border-color:${C.blue};background:${C.tint}}
.pick input{width:20px;height:20px;min-height:0;margin:2px 0 0;accent-color:${C.blue}}.pick small{display:block;margin-top:2px}

/* Settings and reading pages */
.page{width:min(100% - 40px,720px);margin:0 auto;padding:28px 0 80px}
.top{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:44px;flex-wrap:wrap}.top div{display:flex;gap:10px}.top .btn,.top button{min-height:42px;padding:8px 18px;white-space:nowrap}
.page>.said{margin:6px 0 0}
section{border-top:1px solid ${C.line};padding:28px 0}h1+section,.said+section{margin-top:26px}
section form{max-width:440px}section form button{justify-self:start}
.row{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:10px 0}
.row>span{min-width:0;overflow-wrap:anywhere}
.row button,.row .btn{min-height:42px;padding:8px 18px}
ol.log{list-style:none;padding:0;margin-top:12px;font-size:14px;max-height:300px;overflow:auto}ol.log li{display:flex;gap:16px;padding:5px 0}ol.log time{color:${C.muted};flex:0 0 118px;font-variant-numeric:tabular-nums}
details summary{cursor:pointer;font-weight:500;color:${C.blue};padding:7px 0}
.read p,.read ul{max-width:62ch}.read ul{padding-left:20px;display:grid;gap:7px;margin-top:8px}
[hidden]{display:none!important}
@media (prefers-reduced-motion:reduce){*{transition:none!important;scroll-behavior:auto!important}}
`;

const field = (name: string, label: string, extra = '', hint = '') =>
    `<label>${label}${hint ? `<small>${hint}</small>` : ''}<input name="${name}" required ${extra}></label>`;
const PASSWORD_HINT = 'At least 12 characters. Three or four random words works well.';
const who = `${field('name', 'Your name', 'autocomplete="name" maxlength="60"')}${field('email', 'Work email', 'type="email" autocomplete="email"')}`;
const newPassword = field('password', 'Password', 'type="password" autocomplete="new-password" minlength="12"', PASSWORD_HINT);
const current = (label = 'Your password') => field('password', label, 'type="password" autocomplete="current-password"');
const said = '<p class="said" role="status" aria-live="polite"></p>';
const tool = (name: string, label: string, hint: string) => `<label class="pick"><input type="checkbox" name="${name}"><span>${label}<small>${hint}</small></span></label>`;
const pick = tool('teams', 'Microsoft Teams', 'Paste the meeting link and Clarus asks to be let in, like any guest.')
    + tool('meet', 'Google Meet', 'Paste the meeting link and Clarus asks to join. Someone in the call lets it in.')
    + tool('orvaly', 'Orvaly', "Bring Clarus in with a code from your call. You'll sign in to Orvaly once.");

const sky = `<aside class="sky"><p class="say">Miss the meeting. <em>Never the decision.</em></p>
<div class="shot"><header><b>Atlas launch</b><span>Example</span></header>
<div class="d"><div>Launch on 14 October<span>Decided</span></div><p>Maya: “Meridian’s window closes on the 15th, so let’s go a week earlier.”</p></div>
<div class="d"><div>Launch budget<span class="w">Still open</span></div><p>Clarus asked the room at 10:20. Tom is checking the number.</p></div></div></aside>`;

const PAGES = {
    signup: `<h1>Create your Clarus</h1><p class="quiet">Clarus joins your calls and keeps track of what gets decided, who decided it and why.</p>
<form data-send="signup">${who}<label>Team or company<small>Optional. Shown at the top of your Clarus.</small><input name="team" maxlength="60" autocomplete="organization"></label>${newPassword}
<button>Create account</button>${said}<p class="small quiet">Your password locks your meetings, so we can't open what you've saved. <a href="/privacy">How your data is handled</a></p></form>
<p class="foot" id="other">Already have an account? <a href="/login">Log in</a></p>
<div id="recovery" class="stack" hidden><h1>Save your recovery code</h1><p>If you forget your password, this is the only way back in. We don't keep a copy and it won't be shown again.</p>
<p class="keep" id="code"></p><div class="two"><button type="button" class="plain" data-copy="code">Copy</button><button type="button" class="plain" data-save="code">Download</button></div><a class="btn" href="/">I've saved it</a></div>`,
    login: `<h1>Welcome back</h1><form data-send="login">${field('email', 'Email', 'type="email" autocomplete="username"')}${current('Password')}
<button>Log in</button>${said}</form><p class="foot"><a href="/recover">Forgot your password?</a></p><p style="margin-top:8px">New to Clarus? <a href="/signup">Create an account</a></p>`,
    recover: `<h1>Get back in</h1><p class="quiet">Use the recovery code you saved when you signed up.</p>
<form data-send="recover">${field('email', 'Email', 'type="email" autocomplete="username"')}${field('code', 'Recovery code', 'autocomplete="off" spellcheck="false"')}${field('password', 'New password', 'type="password" autocomplete="new-password" minlength="12"', PASSWORD_HINT)}<button>Set new password</button>${said}</form>
<p class="foot"><a href="/login">Back to log in</a></p>`,
    join: `<h1>Join your team</h1><p class="quiet">You've been invited to a shared Clarus. You'll see every meeting and decision in it.</p>
<form data-send="join">${who}${newPassword}<button>Join</button>${said}</form>`,
    start: `<h1>Where do you meet?</h1><p class="quiet">Pick every one you use. You can change this later in Settings.</p>
<form data-send="tools">${pick}<button>Continue</button>${said}</form>`,
    closed: `<h1>New accounts are closed right now</h1><p class="quiet">If you already have one, you can still <a href="/login">log in</a>.</p>`,
    starting: `<h1>Getting your Clarus ready</h1><p class="quiet">This page opens by itself in a few seconds.</p>`,
    privacy: `<div class="top"><a class="logo" href="/">${LOGO}</a></div><div class="read"><h1>How your data is handled</h1>
<section><h2>Your meetings are locked</h2><p>Everything Clarus saves for you is encrypted with a key that only your password or recovery code can open. We don't have either. If you lose both, nobody can bring it back.</p></section>
<section><h2>While Clarus is working</h2><p>When you're logged in or Clarus is in a call, your data is unlocked in the server's memory so it can do its job. It's wiped when you log out and no call is running. Our logs never contain what anyone said.</p><p style="margin-top:10px">We run the server and the software, so you are trusting us to run them as described here.</p></section>
<section><h2>Who else receives it</h2><ul><li>Anthropic, whose AI reads what's said in a call to work out what was decided.</li><li>Teams, Google Meet or Orvaly, where the call already takes place.</li></ul></section>
<section><h2>What we can see</h2><p>The name and email of everyone with a login, and when your Clarus was used.</p></section>
<section><h2>In the call</h2><p>Clarus joins under its own name and tells everyone it's an AI agent. You're responsible for having permission to bring it in.</p></section>
<section><h2>Taking it with you</h2><p>In Settings you can download everything, or delete your account for good.</p></section></div>`,
    settings: `<div class="top"><a class="logo" href="/">${LOGO}</a><div><a class="btn plain" href="/">Back to Clarus</a><button class="plain" data-do="logout">Log out</button></div></div>
<h1>Settings</h1>${said}
<section><h2>Where you meet</h2><form data-send="tools" id="tools">${pick}<button>Save</button>${said}</form></section>
<section id="orvaly" hidden><h2>Orvaly</h2><p class="quiet" id="orvalySays">Checking…</p><div class="row"><a class="btn" id="connect" href="/orvaly/connect">Connect Orvaly</a><button class="plain" id="disconnect" data-do="orvaly-disconnect" data-sure="Clarus won't be able to join Orvaly calls until you connect again. Disconnect?" hidden>Disconnect</button></div></section>
<section id="cal"><h2>Calendar</h2><p class="quiet" id="calSays">Connect your calendar and Clarus reads your coming meetings and their invites, then suggests what to decide. It can only read, never change anything.</p>
<details id="calMore"><summary>Connect a calendar</summary><form data-send="calendar"><label>Private iCal link<small><b>Google Calendar:</b> Settings, pick your calendar, then copy "Secret address in iCal format". <b>Outlook:</b> Settings, Calendar, Shared calendars, Publish a calendar, then copy the ICS link.</small><input name="link" type="url" autocomplete="off" spellcheck="false" placeholder="https://calendar.google.com/calendar/ical/..."></label><button>Connect</button>${said}</form></details><div class="row" id="calOff" hidden><button class="plain" data-do="calendar-remove" data-sure="Clarus will stop seeing your coming meetings. Disconnect?">Disconnect calendar</button></div></section>
<section><h2>Team</h2><p class="quiet">Everyone here can see every meeting and decision.</p><div id="people"></div><div id="invites"></div>
<details><summary>Invite someone</summary><form data-send="invite">${field('name', 'Their name', 'maxlength="60"')}${current()}<button>Create invitation link</button>${said}</form><div id="link" class="stack" hidden><p class="small">Send this privately. It works once, for 7 days.</p><p class="keep" id="inviteLink"></p><button type="button" class="plain" data-copy="inviteLink">Copy the link</button></div></details>
<details><summary>Change the team name</summary><form data-send="team" id="team"><label>Team or company<input name="team" maxlength="60" autocomplete="organization"></label><button>Save</button>${said}</form></details></section>
<section id="ai"><h2>AI usage</h2><p class="quiet" id="aiSays"></p><details id="aiMore"><summary>Use your own Anthropic key</summary><form data-send="ai-key"><label>Key<small>Your calls are then billed to you, under your own agreement with Anthropic. Leave empty to remove it.</small><input name="key" type="password" autocomplete="off"></label><button>Save</button>${said}</form></details></section>
<section><h2>Password</h2><details><summary>Change your password</summary><form data-send="password">${current('Current password')}${field('next', 'New password', 'type="password" autocomplete="new-password" minlength="12"', PASSWORD_HINT)}<button>Change password</button>${said}</form></details></section>
<section><h2>Your data</h2><p class="quiet">Meetings and decisions are locked with your password. <a href="/privacy">How your data is handled</a></p>
<div class="row"><a class="btn plain" href="/export">Download everything</a></div>
<details><summary>Delete this account</summary><form data-send="delete"><p class="small">Removes every meeting, decision and login in this Clarus for good, for the whole team. Nobody can bring it back.</p><label>Type: delete everything<input name="confirm" required autocomplete="off"></label>${current()}<button class="danger">Delete everything</button>${said}</form></details></section>
<section><h2>Activity</h2><p class="quiet">Who came in, and what they changed.</p><ol class="log" id="log" tabindex="0" aria-label="Activity"></ol></section>`,
};
const TITLES: Record<keyof typeof PAGES, string> = { signup: 'Create your account', login: 'Log in', recover: 'Get back in', join: 'Join your team', start: 'Where do you meet?', closed: 'Clarus', starting: 'Getting ready', privacy: 'How your data is handled', settings: 'Settings' };

export const page = (name: keyof typeof PAGES): string => {
    const body = name === 'settings' || name === 'privacy'
        ? `<main class="page">${PAGES[name]}</main>`
        : `<div class="split"><div class="side"><a class="logo" href="/">${LOGO}</a><main>${PAGES[name]}</main></div>${sky}</div>`;
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${name === 'signup' || name === 'privacy' ? '<meta name="description" content="Clarus joins your calls and keeps track of what gets decided, who decided it and why.">' : '<meta name="robots" content="noindex">'}<title>${TITLES[name]}${name === 'closed' ? '' : ' · Clarus'}</title><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/app.css"></head><body data-page="${name}">${body}<script src="/app.js"></script></body></html>`;
};

/** Text goes on the page as text, never as HTML. */
export const SCRIPT = `'use strict';
const $ = (id) => document.getElementById(id);
const on = document.body.dataset.page;
const secret = location.hash.slice(1);
const tell = (el, text, good) => { if (el) { el.textContent = text; el.className = 'said ' + (good ? 'good' : 'bad'); } };
const send = async (what, body) => {
  try {
    const r = await fetch('/account/' + what, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (r.status === 401 && ['settings', 'start'].includes(on) && !body.password) { location.href = '/login'; return { ok: false, error: '' }; }
    return await r.json();
  } catch { return { ok: false, error: 'Could not reach Clarus. Check your connection and try again.' }; }
};
document.querySelectorAll('form[data-send]').forEach((form) => form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const what = form.dataset.send, button = form.querySelector('button'), out = form.querySelector('.said');
  const body = Object.fromEntries(new FormData(form));
  if (what === 'join') body.invite = secret;
  button.disabled = true; tell(out, 'One moment…', true);
  const a = await send(what, body);
  button.disabled = false;
  if (!a.ok) { tell(out, a.error || 'That did not work. Try again.'); return; }
  tell(out, '', true);
  if (what === 'signup') { document.querySelectorAll('main > *').forEach((x) => { x.hidden = x.id !== 'recovery'; }); $('code').textContent = a.recovery; scrollTo(0, 0); return; }
  if (what === 'delete') { location.href = '/signup'; return; }
  if (['login', 'recover', 'join'].includes(what)) { location.href = '/'; return; }
  if (what === 'tools') { if (a.next) { location.href = a.next; return; } if (on === 'start') { location.href = '/'; return; } }
  else form.reset();
  if (what === 'calendar') { tell(out, a.count ? 'Connected. I can see ' + a.count + ' meeting' + (a.count === 1 ? '' : 's') + ' in the next two weeks.' : 'Connected, but I see no meetings in the next two weeks.', true); load(); return; }
  if (what === 'invite') { $('inviteLink').textContent = a.link; $('link').hidden = false; } else tell(out, 'Saved.', true);
  load();
}));
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.copy) { try { await navigator.clipboard.writeText($(b.dataset.copy).textContent); b.textContent = 'Copied'; } catch { b.textContent = 'Select it and copy by hand'; } return; }
  if (b.dataset.save) {
    const a = document.createElement('a');
    a.href = 'data:text/plain;charset=utf-8,' + encodeURIComponent('Clarus recovery code\\n\\n' + $(b.dataset.save).textContent + '\\n\\nKeep this somewhere safe. With your email, it opens your Clarus.\\n');
    a.download = 'clarus-recovery-code.txt'; a.click(); b.textContent = 'Downloaded'; return;
  }
  if (!b.dataset.do) return;
  if (b.dataset.sure && !confirm(b.dataset.sure)) return;
  const body = { id: b.dataset.id };
  if (b.dataset.do === 'remove') { body.password = prompt('Enter your password to remove them.'); if (!body.password) return; }
  const a = await send(b.dataset.do, body);
  if (b.dataset.do === 'logout' && a.ok) { location.href = '/login'; return; }
  tell(document.querySelector('main > .said'), a.ok ? 'Done.' : a.error, a.ok); load();
});
const row = (text, label, what, id, sure) => {
  const d = document.createElement('div'); d.className = 'row';
  const s = document.createElement('span'); s.textContent = text; d.append(s);
  if (label) { const b = document.createElement('button'); b.className = 'plain'; b.textContent = label; b.dataset.do = what; b.dataset.id = id; if (sure) b.dataset.sure = sure; d.append(b); }
  return d;
};
async function load() {
  if (on !== 'settings') return;
  let a; try { a = await (await fetch('/account')).json(); } catch { return; }
  if (!a.ok) { location.href = '/login'; return; }
  for (const t of ['teams', 'meet', 'orvaly']) $('tools').elements[t].checked = a.tools.includes(t);
  $('team').elements.team.value = a.team;
  $('calSays').textContent = a.calendar ? 'Connected. Clarus reads your coming meetings and their invites, and suggests what to decide.' : 'Connect your calendar and Clarus reads your coming meetings and their invites, then suggests what to decide. It can only read, never change anything.';
  $('calOff').hidden = !a.calendar; $('calMore').querySelector('summary').textContent = a.calendar ? 'Use a different calendar' : 'Connect a calendar';
  $('orvaly').hidden = !a.tools.includes('orvaly');
  $('orvalySays').textContent = a.orvaly ? 'Connected. Clarus can join your calls when you bring it in.' : 'Connect Orvaly so Clarus can join your calls. You sign in on Orvaly\\'s own page.';
  $('connect').textContent = a.orvaly ? 'Connect again' : 'Connect Orvaly'; $('connect').className = a.orvaly ? 'btn plain' : 'btn'; $('disconnect').hidden = !a.orvaly;
  $('aiSays').textContent = a.aiKey ? 'Using your own key, ' + a.aiKey + '.' : !a.sharedKey ? 'Clarus needs an AI key before it can start. Add yours below.' : a.callsLeft + ' of ' + a.freeCalls + ' free calls left.';
  if (!a.aiKey && (!a.sharedKey || !a.callsLeft)) $('aiMore').open = true;
  $('people').replaceChildren(...a.people.map((p) => row(p.name + ' · ' + p.email + (p.id === a.me.id ? ' (you)' : ''), a.people.length > 1 && p.id !== a.me.id ? 'Remove' : '', 'remove', p.id)));
  $('invites').replaceChildren(...a.invites.map((i) => row('Invited: ' + i.name + ', until ' + new Date(i.expiresAt).toLocaleDateString(), 'Cancel', 'invite-cancel', i.id, 'Cancel this invitation?')));
  $('log').replaceChildren(...a.activity.map((n) => { const li = document.createElement('li'), t = document.createElement('time'), s = document.createElement('span'); t.textContent = new Date(n.at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); s.textContent = n.who + ' ' + n.what; li.append(t, s); return li; }));
}
if (on === 'join' && !secret) tell(document.querySelector('form .said'), 'This page needs the full invitation link. Open it again from the message you were sent.');
if (on === 'settings') {
  const top = document.querySelector('main > .said');
  if (secret === 'orvaly-connected') tell(top, 'Orvaly is connected.', true);
  if (secret === 'orvaly-failed') tell(top, 'Orvaly did not connect. Try again.');
  if (secret === 'start') tell(top, 'Almost there. Connect Orvaly so Clarus can join your calls.', true);
  if (secret !== 'ai') history.replaceState(null, '', '/settings');
  load();
}
`;
