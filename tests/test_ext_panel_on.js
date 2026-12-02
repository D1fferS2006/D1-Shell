// Feature #7 ON version — only valid when this._addShortcutsPanel() is uncommented in extension.js (switched off 2026-11-01).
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

const loop = new GLib.MainLoop(null, false);
(async () => {
    tracker.focus_app = null;
    const ext = new D1ShellExtension(EXT);
    ext.enable();
    eq('dots stay reactive (hover back)', activities.reactive, true);
    eq('click gesture muted', gesture.enabled, false);
    eq('only gestures touched', activities.get_actions()[1].enabled, true);
    eq('one capture handler', leftBox.handlerCount, 1);
    eq('four button signals taken', activities.handlerCount, 4);
    eq('panel not there before import', ext._shortcuts ?? null, null);
    eq('click before import is swallowed safely', leftBox.fire('captured-event', ev(T.BUTTON_PRESS)), true);
    await tick();

    const panel = ext._shortcuts;
    eq('panel created', !!panel, true);
    eq('panel registered', manager.menus.length, 1);
    const k = keys.get('open-shortcuts');
    eq('Super+/ bound', !!k, true);
    eq('bound with our settings', k?.settings, {fake: 'settings'});
    eq('modes normal|overview|popup', k?.modes, 7);
    eq('ignore autorepeat', k?.flags, 16);

    // the dots
    eq('capture: left press swallowed, never toggles', [leftBox.fire('captured-event', ev(T.BUTTON_PRESS, 1)), panel.isOpen], [true, false]);
    eq('capture: release swallowed', leftBox.fire('captured-event', ev(T.BUTTON_RELEASE, 1)), true);
    eq('capture: scroll swallowed', leftBox.fire('captured-event', ev(T.SCROLL)), true);
    eq('right press swallowed, no open', [leftBox.fire('captured-event', ev(T.BUTTON_PRESS, 3)), panel.isOpen], [true, false]);
    eq('middle press swallowed, no open', [leftBox.fire('captured-event', ev(T.BUTTON_PRESS, 2)), panel.isOpen], [true, false]);
    eq('capture: touch swallowed, never toggles', [leftBox.fire('captured-event', ev(T.TOUCH_BEGIN)), panel.isOpen], [true, false]);
    eq('hover passes through', leftBox.fire('captured-event', ev(T.ENTER)), false);
    eq('leave passes through', leftBox.fire('captured-event', ev(T.LEAVE)), false);
    eq('keys pass through', leftBox.fire('captured-event', ev(T.KEY_PRESS)), false);
    let backupResult; for (const [n, fn] of activities._h.values()) if (n === 'button-press-event') backupResult = fn(activities, ev(T.BUTTON_PRESS, 1));
    eq('button press opens and stops', [backupResult, panel.isOpen], [true, true]);
    eq('dots look pressed', activities.pseudo.has('active'), true);
    panel.close();
    eq('pressed look gone', activities.pseudo.has('active'), false);
    const btn = (sig, e) => { let r; for (const [n, fn] of activities._h.values()) if (n === sig) r = fn(activities, e); return r; };
    eq('button release swallowed', [btn('button-release-event', ev(T.BUTTON_RELEASE)), panel.isOpen], [true, false]);
    eq('button scroll swallowed', [btn('scroll-event', ev(T.SCROLL)), panel.isOpen], [true, false]);
    eq('button right press no open', [btn('button-press-event', ev(T.BUTTON_PRESS, 3)), panel.isOpen], [true, false]);
    eq('touch begin opens', [btn('touch-event', ev(T.TOUCH_BEGIN)), panel.isOpen], [true, true]);
    eq('touch end swallowed', [btn('touch-event', ev(T.TOUCH_END)), panel.isOpen], [true, true]);
    panel.close();

    // the keyboard shortcut
    k.fn(); eq('Super+/ opens', panel.isOpen, true);
    k.fn(); eq('Super+/ again closes', panel.isOpen, false);
    Main.modalCount = 1;
    k.fn(); eq('not over another modal', panel.isOpen, false);
    Main.modalCount = 0;
    await tick();

    // disable
    ext.disable();
    eq('key removed', keys.has('open-shortcuts'), false);
    eq('menu unregistered', manager.menus.length, 0);
    eq('panel destroyed', panel.menu, null);
    eq('capture handler gone', leftBox.handlerCount, 0);
    eq('session handlers gone', sessionMode.handlerCount, 0);
    eq('panel classes gone', [...Main.panel.classes], []);
    eq('dots still reactive', activities.reactive, true);
    eq('click gesture restored', gesture.enabled, true);
    eq('button signals disconnected', activities.handlerCount, 0);

    // enable then disable before the import resolves
    const ext2 = new D1ShellExtension(EXT);
    ext2.enable(); ext2.disable();
    await tick();
    eq('no late panel', ext2._shortcuts ?? null, null);
    eq('no late key', keys.has('open-shortcuts'), false);
    eq('no late menu', manager.menus.length, 0);

    // and a normal second cycle still works
    const ext3 = new D1ShellExtension(EXT);
    ext3.enable(); await tick();
    let r3; for (const [n, fn] of activities._h.values()) if (n === 'button-press-event') r3 = fn(activities, ev(T.BUTTON_PRESS));
    eq('second cycle opens from dots', ext3._shortcuts.isOpen, true);
    ext3.disable();
    eq('second cycle clean', [keys.size, manager.menus.length, leftBox.handlerCount], [0, 0, 0]);
})().catch(e => { fail++; print(`THROW ${e}\n${e.stack}`); }).finally(() => loop.quit());
loop.run();
print(`${pass} passed, ${fail} failed`);
