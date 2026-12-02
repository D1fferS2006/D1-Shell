// Tests for d1-shell@d1ffers/voicehelper.js + voicekeys.js against the REAL
// Python helper (user's WAVs as the mic) and the REAL Clutter keysym lookup.
// Run: GI_TYPELIB_PATH=/usr/lib64/mutter-18 LD_LIBRARY_PATH=/usr/lib64/mutter-18 gjs -m test_voicehelper.js
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter?version=18';
import {VoiceHelper, CRASH_LIMIT} from '../../d1-shell@d1ffers/voicehelper.js';
import {textToKeys, KEY_RETURN, KEY_SHIFT_L} from '../../d1-shell@d1ffers/voicekeys.js';

const REC = `${GLib.get_home_dir()}/Apps/d1-voice/test-recordings`;
let pass = 0, fail = 0;
const eq = (name, got, want) => {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) { pass++; print(`PASS ${name}`); } else { fail++; print(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return false; }));
const pidAlive = pid => GLib.file_test(`/proc/${pid}`, GLib.FileTest.EXISTS) &&
    !GLib.file_get_contents(`/proc/${pid}/status`)[1].toString().includes('State:\tZ');

function make(extraArgs) {
    const events = [], logs = [];
    const h = new VoiceHelper({extraArgs, onEvent: e => events.push(e), log: m => logs.push(m)});
    return {h, events, logs};
}
async function until(events, pred, ms = 10000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (events.some(pred)) return true;
        await sleep(50);
    }
    return false;
}
const typed = evs => evs.filter(e => e.ev === 'type').map(e => e.text).join('');

const loop = new GLib.MainLoop(null, false);
(async () => {
    // --- voicekeys with the real Clutter lookup
    const k = c => Clutter.unicode_to_keysym(c);
    const {keys, missing} = textToKeys('Hi, you?\nOK', k);
    eq('keys: one press+release per char, Shift+Enter for new line',
        keys.map(([v, p]) => `${v.toString(16)}${p ? 'v' : '^'}`).join(' '),
        '48v 48^ 69v 69^ 2cv 2c^ 20v 20^ 79v 79^ 6fv 6f^ 75v 75^ 3fv 3f^ ' +
        `${KEY_SHIFT_L.toString(16)}v ${KEY_RETURN.toString(16)}v ${KEY_RETURN.toString(16)}^ ${KEY_SHIFT_L.toString(16)}^ ` +
        '4fv 4f^ 4bv 4b^');
    eq('keys: nothing missing', missing, []);
    eq('keys: £ and é map', [k(0xa3), k(0xe9)].map(v => v.toString(16)), ['a3', 'e9']);

    // --- a full session
    const clip = `${REC}/punct/clip04.wav`;
    let {h, events} = make(['--wav', clip, '--idle-unload', '3']);
    eq('spawn', h.spawn(), true);
    eq('ready', await until(events, e => e.ev === 'ready'), true);
    const pid1 = h.pid;
    eq('toggle starts', h.toggle(), true);
    eq('state starting right away', h.state, 'starting');
    eq('second start while active is a no-op', [h.start(), h.spawnCount], [true, 1]);
    eq('listening', await until(events, e => e.ev === 'listening'), true);
    eq('state listening', h.state, 'listening');
    await sleep(5900 + 1500);
    h.toggle();
    eq('state stopping', h.state, 'stopping');
    eq('stopped', await until(events, e => e.ev === 'stopped'), true);
    eq('state idle', h.state, 'idle');
    eq('typed text', typed(events), 'I finished the report. It is on the shared drive.');
    eq('order: loading, model, listening first',
        events.map(e => e.ev).filter(e => e !== 'ready').slice(0, 3), ['loading', 'model', 'listening']);

    // --- idle exit -> automatic respawn, not a crash
    eq('idle-exit arrives', await until(events, e => e.ev === 'idle-exit', 8000), true);
    eq('respawned with a new process', await until([0], () => h.pid && h.pid !== pid1, 5000), true);
    eq('old process gone', pidAlive(pid1), false);
    eq('no crash reported', events.some(e => e.ev === 'crashed'), false);
    eq('spawn count 2', h.spawnCount, 2);
    eq('new helper ready', await until(events, e => e.ev === 'ready' && events.indexOf(e) > 3), true);

    // --- quick start+stop: writes are chained, no "outstanding operation" error
    events.length = 0;
    h.start(); h.stop();
    eq('quick start/stop ends stopped', await until(events, e => e.ev === 'stopped'), true);
    h.destroy();
    await sleep(300);

    // --- crashes
    ({h, events} = make(['--wav', clip]));
    const logs = [];
    h._log = m => logs.push(m);
    h.spawn();
    await until(events, e => e.ev === 'ready');
    h.start();
    await until(events, e => e.ev === 'listening');
    h._kill();
    eq('crash mid-session -> synthetic stopped', await until(events, e => e.ev === 'stopped' && e.reason === 'crash'), true);
    eq('crash reported, not given up yet', events.find(e => e.ev === 'crashed'), {ev: 'crashed', gaveUp: false});
    eq('state off, no auto-restart after a crash', [h.state, h.pid], ['off', null]);
    eq('crash logged', logs.some(l => l.includes('helper died')), true);
    for (let i = 1; i < CRASH_LIMIT; i++) {
        eq(`start after crash ${i} respawns`, h.start(), true);
        await until(events, e => e.ev === 'listening' && events.indexOf(e) > 0);
        await sleep(300);
        const n = events.filter(e => e.ev === 'crashed').length;
        h._kill();
        await until(events, () => events.filter(e => e.ev === 'crashed').length > n);
    }
    eq('after 3 crashes: gave up', [events.filter(e => e.ev === 'crashed').pop()?.gaveUp, h.gaveUp], [true, true]);
    eq('start refused after giving up', h.start(), false);
    h.destroy();

    // --- missing helper
    const m = new VoiceHelper({python: '/nonexistent/python', log: x => logs.push(x)});
    eq('missing python: spawn false + logged', [m.spawn(), logs.some(l => l.includes('missing /nonexistent'))], [true && false, true]);
    eq('missing python: start false', m.start(), false);

    // --- destroy kills the process, no events after
    ({h, events} = make(['--wav', clip]));
    h.spawn();
    await until(events, e => e.ev === 'ready');
    h.start();
    await until(events, e => e.ev === 'listening');
    const pid3 = h.pid, before = events.length;
    h.destroy();
    await sleep(1500);
    eq('destroy: process gone', pidAlive(pid3), false);
    eq('destroy: no events after', events.length, before);
    eq('destroy: start refused', h.start(), false);
})().catch(e => { fail++; print(`THROW ${e}\n${e.stack}`); }).finally(() => loop.quit());
loop.run();
print(`\n${pass} passed, ${fail} failed`);
