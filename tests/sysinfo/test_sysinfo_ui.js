// Stub test for d1-shell@d1ffers/sysinfo.js (feature #9's widget).
// The shell (Main, PanelMenu, St) is faked; enums come from the REAL Clutter
// typelib, and the data comes from the REAL sysinfodata.js on this machine.
// The real look is checked in a real shell, not here.
// Run: GI_TYPELIB_PATH=/usr/lib64/mutter-18 LD_LIBRARY_PATH=/usr/lib64/mutter-18 gjs -m test_sysinfo_ui.js
import GLib from 'gi://GLib';
import RealClutter from 'gi://Clutter?version=18';

const EXT = GLib.canonicalize_filename('../../d1-shell@d1ffers', GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));
const HERE = GLib.path_get_dirname(import.meta.url.replace('file://', ''));
let pass = 0, fail = 0;
const eq = (name, got, want) => {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) pass++; else { fail++; print(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};
const ok = (name, c, info = '') => { if (c) pass++; else { fail++; print(`FAIL ${name} ${info}`); } };
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return false; }));

let src = new TextDecoder().decode(GLib.file_get_contents(`${EXT}/sysinfo.js`)[1]);
const swaps = [
    ["import GObject from 'gi://GObject';", "import {GObject} from './sysinfo_stubs.js';"],
    ["import St from 'gi://St';", "import {St} from './sysinfo_stubs.js';"],
    ["import Clutter from 'gi://Clutter';", "import {Clutter} from './sysinfo_stubs.js';"],
    ["import * as Main from 'resource:///org/gnome/shell/ui/main.js';", "import {Main} from './sysinfo_stubs.js';"],
    ["import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';", "import {PanelMenu} from './sysinfo_stubs.js';"],
    ["from './sysinfodata.js';", `from 'file://${EXT}/sysinfodata.js';`],
];
for (const [a, b] of swaps) {
    if (!src.includes(a)) throw new Error(`sysinfo.js import changed: ${a}`);
    src = src.replace(a, b);
}
if (/resource:\/\/\/|gi:\/\/(?!GLib|Gio)/.test(src)) throw new Error('unhandled import in sysinfo.js');
GLib.file_set_contents(`${HERE}/sysinfo_stubbed.js`, src);

const walk = (a, out = []) => { out.push(a); for (const c of a.children ?? []) walk(c, out); return out; };
const loop = new GLib.MainLoop(null, false);
(async () => {
    const S = await import('./sysinfo_stubs.js');
    S.setRealClutter(RealClutter);
    const {SystemInfo} = await import('./sysinfo_stubbed.js');
    const D = await import(`file://${EXT}/sysinfodata.js`);

    // ---- placement + first render
    const si = new SystemInfo(EXT);
    const reg = S.Main.panel.added.get('d1-sysinfo');
    eq('added to right box at index 0', [reg.pos, reg.box], [0, 'right']);
    const btn = reg.ind;
    eq('has a menu', !!btn.menu, true);
    eq('menu width set from code', btn.menu.box.children[0].width, 300);
    const tiles = walk(btn.menu.box).filter(a => a.classes.has('d1-sysinfo-tile'));
    eq('four tiles', tiles.length, 4);
    eq('tile widths', tiles.map(t => t.width), [146, 146, 146, 146]);
    await sleep(300);
    const txt = () => ['temp', 'ram', 'disk'].map(k => btn.items[k].label.text);
    const first = txt();
    print(`panel after first read: ${first.join('  ')}`);
    ok('temp shows like 49°', /^\d+°$/.test(first[0]), first[0]);
    ok('ram shows like 4.7G', /^\d+\.\dG$/.test(first[1]), first[1]);
    ok('disk shows like 160G', /^\d+G$/.test(first[2]), first[2]);
    eq('cpu % unknown on first read', btn.tiles.cpu.big.text, '—');
    eq('icons are file + themed', walk(btn).filter(a => a.gicon).length, 3);
    ok('panel timer running', si._timer > 0);

    // ---- open: 1 s refresh, cpu % arrives, disk re-read
    btn.menu.open();
    await sleep(1300);
    ok('cpu % after opening', /^\d+%$/.test(btn.tiles.cpu.big.text), btn.tiles.cpu.big.text);
    eq('cpu name header', btn._cpuName.text, 'Ryzen 5 2600');
    ok('uptime footer', /^up /.test(btn._uptime.text), btn._uptime.text);
    eq('threads line', btn.tiles.cpu.small.text, '12 threads');
    ok('ram small line', /^of 15\.5 GB · swap /.test(btn.tiles.ram.small.text), btn.tiles.ram.small.text);
    print(`tiles: ${['temp', 'cpu', 'ram', 'disk'].map(k => `${btn.tiles[k].big.text} (${btn.tiles[k].small.text})`).join(' | ')}`);

    // count reads over ~2.2 s open vs closed
    let reads = 0;
    const orig = si._reader.sample.bind(si._reader);
    si._reader.sample = o => { reads++; return orig(o); };
    await sleep(2200);
    ok('open: ~1 read a second', reads >= 2 && reads <= 3, reads);
    btn.menu.close();
    reads = 0;
    await sleep(3300);
    eq('closed: 1 read per 3 s', reads, 1);

    // ---- warning levels reach panel + tiles
    const fake = {temp: 90, cpu: 50, ram: {used: 15.2 * 2 ** 30, total: 15.5 * 2 ** 30}, swap: null,
        disk: {free: 20 * 2 ** 30, size: 245 * 2 ** 30}, uptime: 60, threads: 12, cpuName: 'X'};
    btn.render(fake);
    const lvl = a => [...a.classes].filter(c => /warn|hot/.test(c));
    eq('temp hot in panel', lvl(btn.items.temp.item), ['d1-sysinfo-hot']);
    eq('ram hot in panel', lvl(btn.items.ram.item), ['d1-sysinfo-hot']);
    eq('disk warn in panel', lvl(btn.items.disk.item), ['d1-sysinfo-warn']);
    eq('temp hot tile', lvl(btn.tiles.temp.big), ['d1-sysinfo-hot']);
    eq('ram small without swap', btn.tiles.ram.small.text, 'of 15.5 GB');
    btn.render({...fake, temp: 50, ram: {used: 1, total: 10}, disk: {free: 100, size: 200}});
    eq('levels cleared', [lvl(btn.items.temp.item), lvl(btn.items.ram.item), lvl(btn.items.disk.item)], [[], [], []]);
    btn.render({...fake, temp: null, ram: null, disk: null, cpu: null});
    eq('missing values show a dash', txt(), ['—', '—', '—']);

    // ---- busy guard: a slow read never overlaps the next
    let inFlight = 0, maxIn = 0;
    si._reader.sample = async o => { inFlight++; maxIn = Math.max(maxIn, inFlight); await sleep(4000); inFlight--; return orig(o); };
    si._tick(false); si._tick(false); si._tick(true);
    await sleep(50);
    eq('only one read at a time', maxIn, 1);
    si._reader.sample = orig;
    await sleep(4100);

    // ---- lock screen
    btn.menu.open();
    S.Main.sessionMode.isLocked = true; S.Main.sessionMode.currentMode = 'unlock-dialog';
    S.Main.sessionMode.emit('updated');
    eq('hidden when locked', btn.visible, false);
    eq('menu closed when locked', btn.menu.isOpen, false);
    eq('no timer when locked', si._timer, 0);
    S.Main.sessionMode.isLocked = false; S.Main.sessionMode.currentMode = 'user';
    S.Main.sessionMode.emit('updated');
    eq('shown after unlock', btn.visible, true);
    ok('timer back after unlock', si._timer > 0);

    // ---- destroy mid-read: nothing written after
    let release;
    si._busy = false;
    si._reader.sample = () => new Promise(r => { release = r; });
    si._tick(false);
    btn.items.temp.label.text = 'MARK';
    const sessionBefore = S.Main.sessionMode.handlerCount;
    si.destroy();
    release(fake);
    await sleep(20);
    eq('timer removed', si._timer, 0);
    eq('button destroyed', btn.destroyed, true);
    eq('session handler gone', S.Main.sessionMode.handlerCount, sessionBefore - 1);
    eq('menu handler gone', btn.menu.handlerCount, 0);
    eq('no render after destroy', btn.items.temp.label.text, 'MARK');
    si.destroy();   // twice must not throw
    pass++;
    loop.quit();
})().catch(e => { fail++; print(`FAIL threw ${e}\n${e.stack}`); loop.quit(); });
loop.run();
print(`${pass} passed, ${fail} failed`);
