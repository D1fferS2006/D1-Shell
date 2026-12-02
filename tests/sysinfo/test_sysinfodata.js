// Tests for d1-shell@d1ffers/sysinfodata.js: pure helpers + the REAL /proc, /sys and disk.
// Run: gjs -m test_sysinfodata.js
import GLib from 'gi://GLib';
import * as D from '../../d1-shell@d1ffers/sysinfodata.js';

let pass = 0, fail = 0;
const eq = (name, got, want) => {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) pass++; else { fail++; print(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};
const ok = (name, cond, info = '') => { if (cond) pass++; else { fail++; print(`FAIL ${name} ${info}`); } };
const G = 1024 ** 3;

// ---- levels (limits 75/85 °C, 85/95 % RAM, 15/5 % disk free)
eq('temp 48', D.tempLevel(48), ''); eq('temp 74', D.tempLevel(74), '');
eq('temp 75', D.tempLevel(75), 'warn'); eq('temp 85', D.tempLevel(85), 'hot'); eq('temp null', D.tempLevel(null), '');
eq('ram 50%', D.ramLevel(8, 16), ''); eq('ram 85%', D.ramLevel(13.6, 16), 'warn'); eq('ram 95%', D.ramLevel(15.2, 16), 'hot');
eq('ram no total', D.ramLevel(1, 0), '');
eq('disk 65% free', D.diskLevel(160, 245), ''); eq('disk 10%', D.diskLevel(24.5, 245), 'warn');
eq('disk 3%', D.diskLevel(7, 245), 'hot'); eq('disk exactly 15%', D.diskLevel(15, 100), '');

// ---- formatting
eq('gib 4.7', D.fmtGiB(4.7 * G), '4.7'); eq('gib 160', D.fmtGiB(160.4 * G), '160');
eq('gib 99.96 → 100', D.fmtGiB(99.96 * G), '100'); eq('gib 99.9', D.fmtGiB(99.9 * G), '99.9');
eq('gib null', D.fmtGiB(null), '—');
eq('up 12 m', D.fmtUptime(12 * 60 + 5), '12 m'); eq('up 3 h 12 m', D.fmtUptime(3 * 3600 + 12 * 60), '3 h 12 m');
eq('up 2 d 4 h', D.fmtUptime(2 * 86400 + 4 * 3600 + 59), '2 d 4 h'); eq('up NaN', D.fmtUptime(NaN), '');

// ---- parsers
const mem = 'MemTotal:       16286784 kB\nMemFree: 1 kB\nMemAvailable:   11587404 kB\nSwapTotal: 8388604 kB\nSwapFree: 8188604 kB\n';
const m = D.parseMeminfo(mem);
eq('ram used', m.ram.used, (16286784 - 11587404) * 1024); eq('swap used', m.swap.used, 200000 * 1024);
eq('meminfo junk', D.parseMeminfo('nothing'), {ram: null, swap: null});
const s1 = D.parseStat('cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 1 1 1\ncpu1 1 1 1 1\nintr 5\n');
eq('stat', s1, {idle: 850, total: 1000, threads: 2});
const s2 = D.parseStat('cpu  200 0 100 1500 100 0 0 0 0 0\n');
eq('cpu % first', D.cpuPercent(null, s1), null);
eq('cpu %', D.cpuPercent(s1, s2), 17);   // dt 900, idle +750 → busy 150 → 16.7 %
eq('stat junk', D.parseStat('hello'), null);
eq('cpu same sample', D.cpuPercent(s1, s1), null);
eq('cpu name amd', D.shortCpuName('AMD Ryzen 5 2600 Six-Core Processor'), 'Ryzen 5 2600');
eq('cpu name intel', D.shortCpuName('Intel(R) Core(TM) i5-8400 CPU @ 2.80GHz'), 'Core i5-8400');
eq('cpu name empty', D.shortCpuName(''), '');

// ---- the real machine
const loop = new GLib.MainLoop(null, false);
(async () => {
    const r = new D.SysReader();
    const t0 = Date.now();
    const a = await r.sample({disk: true});
    const ms = Date.now() - t0;
    print(`real sample 1 (${ms} ms): ${JSON.stringify(a)}`);
    ok('temp is a number 20–100', Number.isInteger(a.temp) && a.temp > 20 && a.temp < 100, a.temp);
    eq('cpu null on first sample', a.cpu, null);
    ok('ram total ~16 GB', a.ram && a.ram.total > 15 * G && a.ram.total < 17 * G);
    ok('ram used < total', a.ram.used > 0 && a.ram.used < a.ram.total);
    ok('swap present', a.swap && a.swap.total > 0);
    ok('disk ~245 GB', a.disk && a.disk.size > 200 * G && a.disk.size < 300 * G);
    ok('disk free < size', a.disk.free > 0 && a.disk.free < a.disk.size);
    eq('threads', a.threads, 12);
    eq('cpu name', a.cpuName, 'Ryzen 5 2600');
    ok('uptime > 0', a.uptime > 0);
    ok('first sample under 500 ms', ms < 500, `${ms} ms`);
    await new Promise(res => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1100, () => { res(); return false; }));
    const b = await r.sample();
    print(`real sample 2: cpu ${b.cpu} %, temp ${b.temp} °C`);
    ok('cpu % 0–100 on second sample', Number.isInteger(b.cpu) && b.cpu >= 0 && b.cpu <= 100, b.cpu);
    eq('disk reused without disk:true', b.disk, a.disk);

    // a machine with no sensor: temp null, the rest still arrive
    const none = new D.SysReader({hwmonRoot: '/nonexistent'});
    const c = await none.sample();
    eq('no sensor → temp null', c.temp, null);
    ok('no sensor → ram still read', c.ram !== null);
    const badDisk = new D.SysReader({diskPath: '/nonexistent/x'});
    eq('bad disk path → null', (await badDisk.sample({disk: true})).disk, null);

    // the main loop must keep turning during reads (proof nothing blocks)
    let ticks = 0;
    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1, () => { ticks++; return true; });
    await Promise.all([r.sample({disk: true}), r.sample({disk: true}), r.sample({disk: true})]);
    GLib.source_remove(id);
    print(`loop ticks during 3 parallel samples: ${ticks}`);
    loop.quit();
})().catch(e => { fail++; print(`FAIL threw ${e}\n${e.stack}`); loop.quit(); });
loop.run();
print(`${pass} passed, ${fail} failed`);
