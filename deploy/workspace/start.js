// The hosting volume arrives owned by root. Hand it to the ordinary user, then
// become that user: nothing that touches the internet runs as root.
const fs = require('fs');
if (process.getuid && process.getuid() === 0) {
    fs.mkdirSync('/data/vault', { recursive: true, mode: 0o700 });
    for (const f of ['/data/vault', ...fs.readdirSync('/data/vault').map((n) => `/data/vault/${n}`)]) fs.chownSync(f, 1000, 1000);
    process.setgroups([]);
    process.setgid(1000);
    process.setuid(1000);
    process.env.HOME = '/tmp/home'; // root's own is not ours any more, and the browser needs one
    fs.mkdirSync('/tmp/home', { recursive: true, mode: 0o700 });
}
// Teams calls need a browser, and the browser needs a screen. This one is only in memory.
if (process.platform === 'linux') {
    const screen = require('child_process').spawn('Xvfb', [':99', '-screen', '0', '1600x900x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
    screen.on('error', () => console.log('[server] no screen: Teams calls will not work'));
    screen.on('exit', () => { console.log('[server] the screen stopped: restarting'); process.kill(process.pid, 'SIGTERM'); });
    process.env.DISPLAY = ':99';
}
// Say what works before anyone relies on it. Nothing here is about a customer.
if (process.platform === 'linux') void (async () => {
    const fs = require('fs'), can = (f) => { try { f(); return 'ok'; } catch { return 'NOT WORKING'; } };
    const mb = (p) => { const s = fs.statfsSync(p); return Math.round((s.bavail * s.bsize) / 1048576); };
    console.log(`[check] storage ${can(() => { fs.writeFileSync('/data/vault/.check', ''); fs.rmSync('/data/vault/.check'); })}, memory folder ${mb('/dev/shm')} MB free, running as ${process.getuid() === 0 ? 'ROOT (wrong)' : 'an ordinary user'}, in ${process.env.RAILWAY_REPLICA_REGION || 'an unknown region'}`);
    await new Promise((r) => setTimeout(r, 1500));
    const fault = (e) => String(e.message).split('\n').filter((l) => /\[err\]|rror|closed/.test(l)).slice(0, 6).join(' | ').slice(0, 900);
    const tryBrowser = async (sandbox) => { const b = await require('playwright').chromium.launch({ headless: false, chromiumSandbox: sandbox }); await b.close(); };
    try {
        await tryBrowser(true);
        process.env.CLARUS_BROWSER_SANDBOX = '1'; // every Teams browser from now on runs sandboxed
        console.log('[check] Teams browser ok, sandboxed');
    } catch (first) {
        try { await tryBrowser(false); console.log(`[check] Teams browser ok, NOT sandboxed: ${fault(first) || 'this server does not allow it'}`); }
        catch (e) { console.log(`[check] Teams browser NOT WORKING: ${fault(e)}`); }
    }
})();
require('tsx/cjs');
require('./server.ts');
