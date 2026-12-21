// The hosting volume arrives owned by root. Hand it to the ordinary user, then
// become that user: nothing that touches the internet runs as root.
const fs = require('fs');
if (process.getuid && process.getuid() === 0) {
    fs.mkdirSync('/data/vault', { recursive: true, mode: 0o700 });
    for (const f of ['/data/vault', ...fs.readdirSync('/data/vault').map((n) => `/data/vault/${n}`)]) fs.chownSync(f, 1000, 1000);
    process.setgroups([]);
    process.setgid(1000);
    process.setuid(1000);
}
// Teams calls need a browser, and the browser needs a screen. This one is only in memory.
if (process.platform === 'linux') {
    const screen = require('child_process').spawn('Xvfb', [':99', '-screen', '0', '1600x900x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
    screen.on('error', () => console.log('[server] no screen: Teams calls will not work'));
    screen.on('exit', () => { console.log('[server] the screen stopped: restarting'); process.kill(process.pid, 'SIGTERM'); });
    process.env.DISPLAY = ':99';
}
require('tsx/cjs');
require('./server.ts');
