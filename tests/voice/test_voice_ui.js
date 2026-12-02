// Stub test for d1-shell@d1ffers/voice.js (the desktop half of voice typing).
// Enum values and the keysym lookup come from the REAL Clutter/Pango typelibs
// (a stub wrong in the same direction as the code is worse than none); only the
// shell (Main, PanelMenu, St, the virtual keyboard, the helper) is faked.
// The real look and real typing are checked in a real shell, not here.
// Run: GI_TYPELIB_PATH=/usr/lib64/mutter-18 LD_LIBRARY_PATH=/usr/lib64/mutter-18 gjs -m test_voice_ui.js
import GLib from 'gi://GLib';
import RealClutter from 'gi://Clutter?version=18';

const EXT = GLib.canonicalize_filename('../../d1-shell@d1ffers', GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));
const HERE = GLib.path_get_dirname(import.meta.url.replace('file://', ''));
let pass = 0, fail = 0;
const eq = (name, got, want) => {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) pass++; else { fail++; print(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};
const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return false; }));

// ---- write a stubbed copy of voice.js next to this file
let src = new TextDecoder().decode(GLib.file_get_contents(`${EXT}/voice.js`)[1]);
const swaps = [
    ["import GObject from 'gi://GObject';", "import {GObject} from './voice_stubs.js';"],
    ["import St from 'gi://St';", "import {St} from './voice_stubs.js';"],
    ["import Clutter from 'gi://Clutter';", "import {Clutter} from './voice_stubs.js';"],
    ["import Meta from 'gi://Meta';", "import {Meta} from './voice_stubs.js';"],
    ["import Shell from 'gi://Shell';", "import {Shell} from './voice_stubs.js';"],
    ["import * as Main from 'resource:///org/gnome/shell/ui/main.js';", "import {Main} from './voice_stubs.js';"],
    ["import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';", "import {PanelMenu} from './voice_stubs.js';"],
    ["import {VoiceHelper} from './voicehelper.js';", "import {VoiceHelper} from './voice_stubs.js';"],
    ["import {textToKeys} from './voicekeys.js';", `import {textToKeys} from 'file://${EXT}/voicekeys.js';`],
];
for (const [a, b] of swaps) {
    if (!src.includes(a)) throw new Error(`voice.js import changed: ${a}`);
    src = src.replace(a, b);
}
if (/resource:\/\/\/|gi:\/\/(?!GLib|Pango)/.test(src)) throw new Error('unhandled import in voice.js');
GLib.file_set_contents(`${HERE}/voice_stubbed.js`, src);

const loop = new GLib.MainLoop(null, false);
(async () => {
    // imported inside the loop: in gjs a top-level await import() deadlocks
    const S = await import('./voice_stubs.js');
    S.setRealClutter(RealClutter);
    const {VoiceTyping} = await import('./voice_stubbed.js');
    const {Main, helpers, keyboard, keys, notes, pointer} = S;
    const v = new VoiceTyping({fake: 'settings'});
    const h = helpers[0];
    const ind = Main.panel.added.get('d1-voice');
    eq('helper spawned at start', h.spawned, true);
    eq('indicator in the right island, index 0, hidden', [Main.panel.box.get('d1-voice'), ind.visible], [[0, 'right'], false]);
    eq('Super+V bound with the extension settings', keys.get('voice-typing')?.settings, {fake: 'settings'});
    eq('bubble in uiGroup, hidden', [Main.layoutManager.uiGroup.children.includes(v._bubble), v._bubble.visible], [true, false]);
    eq('bubble: wrap on, ellipsize off', [v._bubble.clutter_text.line_wrap, v._bubble.clutter_text.ellipsize], [true, 0]);

    keys.get('voice-typing').fn();
    eq('key toggles the helper', h.toggles, 1);
    h.emit({ev: 'loading'});
    eq('loading: grey dot shown', [ind.visible, ind._dot.classes.has('d1-voice-loading')], [true, true]);
    eq('dot sized from code', [ind._dot.w, ind._dot.h], [10, 10]);
    h.emit({ev: 'listening'});
    eq('listening: red dot', [ind.visible, ind._dot.classes.has('d1-voice-loading')], [true, false]);
    h.emit({ev: 'partial', text: 'buy milk bre'});
    eq('partial: bubble shows text', [v._bubble.visible, v._bubble.text], [true, 'buy milk bre']);
    eq('bubble centred under the panel', [v._bubble.x, v._bubble.y, v._bubble.width], [(1920 - 96) / 2, 32 + 8, 96]);
    h.emit({ev: 'partial', text: 'x'.repeat(1000)});
    eq('long text: newest 240 chars, width capped', [v._bubble.text.length, v._bubble.width], [241, 640]);
    h.emit({ev: 'partial', text: ''});
    eq('empty partial hides the bubble', v._bubble.visible, false);

    // typing, no modifiers held
    pointer.mods = 0;
    h.emit({ev: 'type', text: 'Hi?'});
    eq('typed via virtual keyboard, real keyvals, press then release',
        keyboard.log.map(([k, s]) => `${k.toString(16)}${s === RealClutter.KeyState.PRESSED ? 'v' : '^'}`).join(' '),
        '48v 48^ 69v 69^ 3fv 3f^');
    eq('keyboard device is a KEYBOARD_DEVICE', keyboard.type, RealClutter.InputDeviceType.KEYBOARD_DEVICE);

    // typing waits while Super is held
    keyboard.log.length = 0;
    pointer.mods = RealClutter.ModifierType.MOD4_MASK;
    h.emit({ev: 'type', text: 'ab'});
    h.emit({ev: 'type', text: '.'});
    await sleep(200);
    eq('Super held: nothing typed yet', keyboard.log.length, 0);
    pointer.mods = 0;
    await sleep(150);
    eq('Super released: queued text typed in order', keyboard.log.filter(([, s]) => s === RealClutter.KeyState.PRESSED)
        .map(([k]) => String.fromCharCode(k)).join(''), 'ab.');
    // gives up waiting after 3 s
    keyboard.log.length = 0;
    pointer.mods = RealClutter.ModifierType.CONTROL_MASK;
    h.emit({ev: 'type', text: 'z'});
    await sleep(3300);
    eq('modifier stuck: types anyway after 3 s', keyboard.log.length, 2);
    pointer.mods = 0;

    h.emit({ev: 'stopped', reason: 'key'});
    eq('stopped: dot + bubble hidden', [ind.visible, v._bubble.visible], [false, false]);

    // helper refuses (gave up) -> notification
    h.refuse = true; h.gaveUp = true;
    v.toggle();
    eq('refused start -> notification', notes.at(-1)?.[1], 'The helper keeps crashing — see the journal.');
    h.refuse = false; h.gaveUp = false;

    // dot click toggles
    const before = h.toggles;
    ind.emit('button-press-event');
    eq('dot click toggles', h.toggles, before + 1);

    // lock screen
    h.emit({ev: 'listening'});
    h.emit({ev: 'partial', text: 'secret'});
    pointer.mods = RealClutter.ModifierType.MOD4_MASK;
    h.emit({ev: 'type', text: 'queued'});
    Main.sessionMode.currentMode = 'unlock-dialog';
    Main.sessionMode.emit('updated');
    eq('lock: helper stopped, dot + bubble hidden', [h.stops, ind.visible, v._bubble.visible], [1, false, false]);
    pointer.mods = 0;
    keyboard.log.length = 0;
    await sleep(200);
    eq('lock: queued text is NOT typed', keyboard.log.length, 0);
    const t = h.toggles;
    v.toggle();
    eq('lock: toggle ignored', h.toggles, t);
    h.emit({ev: 'loading'});
    h.emit({ev: 'partial', text: 'x'});
    h.emit({ev: 'type', text: 'y'});
    eq('lock: late events show nothing, type nothing', [ind.visible, v._bubble.visible, keyboard.log.length], [false, false, 0]);
    Main.sessionMode.currentMode = 'user';
    Main.sessionMode.emit('updated');

    // crash
    h.emit({ev: 'listening'});
    h.emit({ev: 'crashed', gaveUp: false});
    eq('crash: dot hidden', ind.visible, false);

    // destroy
    pointer.mods = RealClutter.ModifierType.MOD4_MASK;
    h.emit({ev: 'type', text: 'pending'});
    v.destroy();
    pointer.mods = 0;
    await sleep(200);
    eq('destroy: key removed, session handler gone, helper destroyed',
        [keys.has('voice-typing'), Main.sessionMode.handlerCount, h.destroyed], [false, 0, true]);
    eq('destroy: indicator + bubble destroyed', [ind.destroyed, Main.layoutManager.uiGroup.children[0].destroyed], [true, true]);
    eq('destroy: pending text never typed, no timer left', [keyboard.log.length, v._typeTimer ?? 0], [0, 0]);
    h.emit({ev: 'type', text: 'late'});
    eq('destroy: late events ignored', keyboard.log.length, 0);
})().catch(e => { fail++; print(`THROW ${e}\n${e.stack}`); }).finally(() => loop.quit());
loop.run();
print(`${pass} passed, ${fail} failed`);
