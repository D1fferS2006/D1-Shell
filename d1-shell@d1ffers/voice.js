/* D1-Shell voice typing — the desktop half (design agreed 2026-11-02, can change).
 *
 * Super+V toggles listening. A dot in the right island shows the state (grey =
 * model loading, red = listening); a bubble under the panel shows the words
 * while they are still changing; each finished phrase is typed into whatever
 * window is focused, through Clutter's virtual keyboard. The speech work is
 * done by the Python helper (voice/d1voice.py) via voicehelper.js.
 *
 * Privacy: hides and stops on the lock screen (session-modes keeps this
 * extension alive there). Nothing is stored anywhere.
 */
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {VoiceHelper} from './voicehelper.js';
import {textToKeys} from './voicekeys.js';

const KEY = 'voice-typing';
const BUBBLE_MAX_WIDTH = 640;
const BUBBLE_MAX_CHARS = 240;   // a long phrase shows its newest words
const DOT_SIZE = 10;
const MOD_WAIT_MS = 3000;
const MODIFIERS = Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK |
    Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.MOD4_MASK | Clutter.ModifierType.SUPER_MASK;

function guard(what, fn) {
    try {
        return fn();
    } catch (e) {
        console.warn(`D1-Shell voice: ${what} — ${e}`);
        return undefined;
    }
}

const VoiceIndicator = GObject.registerClass(
class VoiceIndicator extends PanelMenu.Button {
    _init(onClick) {
        super._init(0.5, 'D1 voice typing', true);   // no menu
        /* Sized from code: CSS width/height on St boxes was ignored (2026-10-10). */
        this._dot = new St.Widget({style_class: 'd1-voice-dot', y_align: Clutter.ActorAlign.CENTER});
        this._dot.set_size(DOT_SIZE, DOT_SIZE);
        this.add_child(this._dot);
        this.connect('button-press-event', () => {
            guard('dot click', onClick);
            return Clutter.EVENT_STOP;
        });
    }

    setLoading(loading) {
        if (loading)
            this._dot.add_style_class_name('d1-voice-loading');
        else
            this._dot.remove_style_class_name('d1-voice-loading');
    }
});

export class VoiceTyping {
    constructor(settings) {
        this._dead = false;
        this._settings = settings;

        this._indicator = new VoiceIndicator(() => this.toggle());
        Main.panel.addToStatusArea('d1-voice', this._indicator, 0, 'right');
        this._indicator.visible = false;

        this._bubble = new St.Label({style_class: 'd1-voice-bubble', text: '', reactive: false});
        this._bubble.clutter_text.line_wrap = true;
        this._bubble.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        /* St.Label ellipsizes by default, which silently defeats line_wrap. */
        this._bubble.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._bubble.visible = false;
        Main.layoutManager.uiGroup.add_child(this._bubble);

        this._helper = new VoiceHelper({onEvent: ev => guard(`event ${ev.ev}`, () => this._onEvent(ev))});
        this._helper.spawn();

        this._sessionId = Main.sessionMode.connect('updated', () => guard('session', () => this._syncLock()));

        try {
            /* POPUP so it still works with a menu open; never the lock screen. */
            Main.wm.addKeybinding(KEY, settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
                () => guard('key', () => this.toggle()));
            this._keyBound = true;
        } catch (e) {
            console.warn(`D1-Shell voice: Super+V not bound — ${e}`);
        }
        console.log('D1-Shell voice: ready');
    }

    get _locked() {
        const mode = Main.sessionMode;
        return mode?.isLocked ?? ['unlock-dialog', 'lock-screen'].includes(mode?.currentMode);
    }

    toggle() {
        if (this._dead || this._locked)
            return;
        if (!this._helper.toggle()) {
            Main.notify('Voice typing unavailable',
                this._helper.gaveUp ? 'The helper keeps crashing — see the journal.'
                    : 'The helper could not start — see the journal.');
        }
    }

    _syncLock() {
        if (this._locked) {
            this._helper.stop();
            this._queue = '';               // nothing is typed onto the lock screen
            this._indicator.visible = false;
            this._setBubble('');
        }
    }

    _onEvent(ev) {
        if (this._dead)
            return;
        switch (ev.ev) {
        case 'loading':
            this._indicator.setLoading(true);
            this._indicator.visible = !this._locked;
            break;
        case 'listening':
            this._indicator.setLoading(false);
            this._indicator.visible = !this._locked;
            break;
        case 'partial':
            this._setBubble(ev.text ?? '');
            break;
        case 'type':
            this._type(ev.text ?? '');
            break;
        case 'stopped':
            this._indicator.visible = false;
            this._setBubble('');
            if (ev.reason === 'silence')
                console.log('D1-Shell voice: stopped after 60 s of silence');
            break;
        case 'error':
            console.warn(`D1-Shell voice: helper error — ${ev.msg}`);
            break;
        case 'crashed':
            this._indicator.visible = false;
            this._setBubble('');
            break;
        }
    }

    _setBubble(text) {
        if (!text || this._locked) {
            this._bubble.visible = false;
            this._bubble.text = '';
            return;
        }
        if (text.length > BUBBLE_MAX_CHARS)
            text = `…${text.slice(-BUBBLE_MAX_CHARS)}`;
        this._bubble.text = text;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        this._bubble.set_width(-1);
        const [, natural] = this._bubble.get_preferred_width(-1);
        const width = Math.min(natural, BUBBLE_MAX_WIDTH, monitor.width - 32);
        this._bubble.set_width(width);
        this._bubble.set_position(
            monitor.x + Math.floor((monitor.width - width) / 2),
            monitor.y + Main.panel.height + 8);
        this._bubble.visible = true;
    }

    /* Text is queued and typed only while no modifier key is physically held:
     * the last phrase arrives ~0.7 s after the Super+V that stops listening,
     * and if Super (or Ctrl/Alt/Shift) were still down every letter would
     * become a shortcut (Super+A = app grid). Waits up to MOD_WAIT_MS. */
    _type(text) {
        if (!text || this._locked)
            return;
        this._queue = (this._queue ?? '') + text;
        this._waited = this._waited ?? 0;
        this._flushTyping();
    }

    _flushTyping() {
        if (this._dead || !this._queue || this._typeTimer)
            return;
        const [, , mods] = global.get_pointer();
        if ((mods & MODIFIERS) && this._waited < MOD_WAIT_MS) {
            this._typeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                this._typeTimer = 0;
                this._waited += 50;
                guard('typing', () => this._flushTyping());
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        if (mods & MODIFIERS)
            console.warn('D1-Shell voice: a modifier is still held after 3 s, typing anyway');
        const text = this._queue;
        this._queue = '';
        this._waited = 0;
        if (!this._keyboard) {
            const seat = Clutter.get_default_backend().get_default_seat();
            this._keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        }
        const {keys, missing} = textToKeys(text, c => Clutter.unicode_to_keysym(c));
        for (const [keyval, pressed] of keys) {
            this._keyboard.notify_keyval(GLib.get_monotonic_time(), keyval,
                pressed ? Clutter.KeyState.PRESSED : Clutter.KeyState.RELEASED);
        }
        if (missing.length)
            console.warn(`D1-Shell voice: no key for ${JSON.stringify(missing.join(''))}`);
    }

    destroy() {
        this._dead = true;
        if (this._typeTimer) {
            GLib.source_remove(this._typeTimer);
            this._typeTimer = 0;
        }
        this._queue = '';
        if (this._keyBound) {
            guard('remove key', () => Main.wm.removeKeybinding(KEY));
            this._keyBound = false;
        }
        if (this._sessionId) {
            guard('disconnect session', () => Main.sessionMode.disconnect(this._sessionId));
            this._sessionId = 0;
        }
        guard('helper', () => this._helper?.destroy());
        this._helper = null;
        guard('bubble', () => this._bubble?.destroy());
        this._bubble = null;
        guard('indicator', () => this._indicator?.destroy());
        this._indicator = null;
        this._keyboard = null;
    }
}
