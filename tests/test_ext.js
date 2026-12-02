// Feature #7 OFF (2026-11-01): dots look-only, no Super+/ key, no panel.
// The panel-on checks live in test_ext_panel_on.js.
import GLib from 'gi://GLib';
import D1ShellExtension from './extension.js';
import {Clutter, Main, leftBox, activities, ev, keys, manager, sessionMode, tracker, gesture} from './stubs.js';

const EXT = GLib.canonicalize_filename('../d1-shell@d1ffers', GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));
const T = Clutter.EventType;
let pass = 0, fail = 0;
const eq = (name, got, want) => {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) pass++; else { fail++; print(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};
const tick = () => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => { r(); return false; }));
const btn = (sig, e) => { let r; for (const [n, fn] of activities._h.values()) if (n === sig) r = fn(activities, e); return r; };

const loop = new GLib.MainLoop(null, false);
(async () => {
    tracker.focus_app = null;
    const ext = new D1ShellExtension(EXT);
    ext.enable();
    await tick();
    eq('dots stay reactive (hover)', activities.reactive, true);
    eq('click gesture muted (no overview)', gesture.enabled, false);
    eq('no panel created', ext._shortcuts ?? null, null);
    eq('no menu registered', manager.menus.length, 0);
    eq('Super+/ not bound', keys.has('open-shortcuts'), false);

    eq('capture: left press swallowed', leftBox.fire('captured-event', ev(T.BUTTON_PRESS, 1)), true);
    eq('capture: scroll swallowed', leftBox.fire('captured-event', ev(T.SCROLL)), true);
    eq('capture: touch swallowed', leftBox.fire('captured-event', ev(T.TOUCH_BEGIN)), true);
    eq('hover passes through', leftBox.fire('captured-event', ev(T.ENTER)), false);
    eq('keys pass through', leftBox.fire('captured-event', ev(T.KEY_PRESS)), false);
    eq('button press swallowed, nothing opens', [btn('button-press-event', ev(T.BUTTON_PRESS, 1)), ext._shortcuts ?? null], [true, null]);
    eq('touch swallowed, nothing opens', [btn('touch-event', ev(T.TOUCH_BEGIN)), ext._shortcuts ?? null], [true, null]);
    eq('no pressed look left behind', activities.pseudo.has('active'), false);

    ext.disable();
    eq('capture handler gone', leftBox.handlerCount, 0);
    eq('session handlers gone', sessionMode.handlerCount, 0);
    eq('panel classes gone', [...Main.panel.classes], []);
    eq('click gesture restored', gesture.enabled, true);
    eq('button signals disconnected', activities.handlerCount, 0);

    const ext2 = new D1ShellExtension(EXT);
    ext2.enable(); await tick(); ext2.disable();
    eq('second cycle clean', [keys.size, manager.menus.length, leftBox.handlerCount, activities.handlerCount], [0, 0, 0, 0]);
})().catch(e => { fail++; print(`THROW ${e}\n${e.stack}`); }).finally(() => loop.quit());
loop.run();
print(`${pass} passed, ${fail} failed`);
