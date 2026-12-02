/* Fake shell pieces for test_voice_ui.js. Enum values and the keysym lookup
 * are the REAL ones (setRealClutter); everything else mirrors only what
 * voice.js uses. When a real-desktop bug appears, add it here first. */
class Signals {
    constructor() { this._h = new Map(); this._next = 1; }
    connect(name, fn) { const id = this._next++; this._h.set(id, [name, fn]); return id; }
    disconnect(id) { if (!this._h.delete(id)) throw new Error(`bad disconnect ${id}`); }
    emit(name, ...a) { let r; for (const [n, fn] of [...this._h.values()]) if (n === name) r = fn(this, ...a); return r; }
    get handlerCount() { return this._h.size; }
}

class Actor extends Signals {
    constructor(props = {}) {
        super();
        this.classes = new Set((props.style_class ?? '').split(' ').filter(Boolean));
        delete props.style_class;
        Object.assign(this, props);
        this.children = [];
        if (this.visible === undefined) this.visible = true;
        this.destroyed = false;
        this.x = this.y = 0;
        this.width = -1;
    }
    add_child(c) { this.children.push(c); c.parent = this; }
    add_style_class_name(n) { this.classes.add(n); }
    remove_style_class_name(n) { this.classes.delete(n); }
    set_size(w, h) { this.w = w; this.h = h; }
    set_width(w) { this.width = w; }
    set_position(x, y) { this.x = x; this.y = y; }
    destroy() { this.destroyed = true; }
}

export const St = {
    Widget: class extends Actor {},
    Label: class extends Actor {
        constructor(p) {
            super(p);
            this.clutter_text = {line_wrap: false, ellipsize: 3, line_wrap_mode: 0}; // St default: END
        }
        /* about 8 px a character, so width maths can be checked */
        get_preferred_width() { const n = (this.text ?? '').length * 8; return [n, n]; }
    },
};

export const GObject = {registerClass: cls => cls};

export const PanelMenu = {
    Button: class extends Actor {
        constructor(...a) { super(); this._init(...a); }
        _init(align, name, dontCreateMenu) { this.align = align; this.nameText = name; this.noMenu = dontCreateMenu; }
    },
};

let real = null;
export const keyboard = {log: [], type: null};
export function setRealClutter(C) {
    real = C;
    Object.assign(Clutter, {
        ModifierType: C.ModifierType, KeyState: C.KeyState, InputDeviceType: C.InputDeviceType,
        ActorAlign: C.ActorAlign, EVENT_STOP: C.EVENT_STOP,
        unicode_to_keysym: c => C.unicode_to_keysym(c),
    });
}
export const Clutter = {
    get_default_backend: () => ({
        get_default_seat: () => ({
            create_virtual_device: type => {
                keyboard.type = type;
                return {notify_keyval: (t, k, s) => keyboard.log.push([k, s])};
            },
        }),
    }),
};

export const Meta = {KeyBindingFlags: {IGNORE_AUTOREPEAT: 16}};
export const Shell = {ActionMode: {NORMAL: 1, OVERVIEW: 2, POPUP: 4}};

export const keys = new Map();
export const notes = [];
const statusAdded = new Map(), statusBox = new Map();
export const Main = {
    panel: {
        height: 32,
        added: statusAdded,
        box: statusBox,
        addToStatusArea(role, ind, pos, box) { statusAdded.set(role, ind); statusBox.set(role, [pos, box]); },
    },
    layoutManager: {uiGroup: new Actor(), primaryMonitor: {x: 0, y: 0, width: 1920, height: 1080}},
    sessionMode: Object.assign(new Signals(), {currentMode: 'user'}),
    wm: {
        addKeybinding(name, settings, flags, modes, fn) { keys.set(name, {settings, flags, modes, fn}); },
        removeKeybinding(name) { if (!keys.delete(name)) throw new Error(`no key ${name}`); },
    },
    notify: (a, b) => notes.push([a, b]),
};

export const pointer = {mods: 0};
globalThis.global = {get_pointer: () => [0, 0, pointer.mods]};

export const helpers = [];
export class VoiceHelper {
    constructor({onEvent}) {
        this.onEvent = onEvent; this.toggles = 0; this.stops = 0; this.spawned = false;
        this.destroyed = false; this.refuse = false; this.gaveUp = false;
        helpers.push(this);
    }
    spawn() { this.spawned = true; return true; }
    toggle() { this.toggles++; return !this.refuse; }
    stop() { this.stops++; }
    destroy() { this.destroyed = true; }
    emit(ev) { this.onEvent(ev); }
}
