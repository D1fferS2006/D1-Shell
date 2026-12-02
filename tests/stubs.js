/* Fake shell pieces for the shortcuts panel. Just enough behaviour to drive
 * shortcutpanel.js: children, style classes, pseudo classes, signals. */

class Signals {
    constructor() { this._h = new Map(); this._next = 1; }
    connect(name, fn) { const id = this._next++; this._h.set(id, [name, fn]); return id; }
    disconnect(id) { if (!this._h.delete(id)) throw new Error(`bad disconnect ${id}`); }
    emit(name, ...a) { for (const [n, fn] of [...this._h.values()]) if (n === name) fn(this, ...a); }
    get handlerCount() { return this._h.size; }
}

class Actor extends Signals {
    constructor(props = {}) {
        super();
        Object.assign(this, props);
        this.children = [];
        this.classes = new Set((props.style_class ?? '').split(' ').filter(Boolean));
        this.pseudo = new Set();
        this.visible = true;
        this.destroyed = false;
    }
    add_child(c) { this.children.push(c); c.parent = this; }
    set_child(c) { this.children = [c]; c.parent = this; }
    get_children() { return this.children; }
    contains(a) { for (let x = a; x; x = x.parent) if (x === this) return true; return false; }
    set_width(w) { this.width = w; }
    set_height(h) { this.height = h; }
    get_preferred_height() { const n = this.children.length * 30; return [n, n]; }
    destroy_all_children() { for (const c of this.children) c.destroyed = true; this.children = []; }
    destroy() { this.destroyed = true; }
    add_style_class_name(n) { this.classes.add(n); }
    remove_style_class_name(n) { this.classes.delete(n); }
    add_style_pseudo_class(n) { this.pseudo.add(n); }
    remove_style_pseudo_class(n) { this.pseudo.delete(n); }
    hide() { this.visible = false; }
    show() { this.visible = true; }
}

export const St = {
    BoxLayout: class extends Actor {},
    Label: class extends Actor {},
    Widget: class extends Actor {},
    Button: class extends Actor { click() { this.emit('clicked'); } },
    ScrollView: class extends Actor {
        constructor(p) { super(p); this.vadjustment = {value: 99}; }
        set_policy(h, v) { this.policy = [h, v]; }
    },
    Side: {TOP: 'top'},
    PolicyType: {NEVER: 'never', AUTOMATIC: 'auto'},
};

export const Clutter = {
    Orientation: {VERTICAL: 'v', HORIZONTAL: 'h'},
    ActorAlign: {CENTER: 'center', FILL: 'fill', START: 'start'},
};

export const tracker = {focus_app: null};
export const Shell = {WindowTracker: {get_default: () => tracker}};
export function fakeApp(id, name) { return {get_id: () => id, get_name: () => name}; }

export const manager = {menus: [], addMenu(m) { this.menus.push(m); },
    removeMenu(m) { this.menus = this.menus.filter(x => x !== m); }};
export const activities = new Actor({name: 'activities'});
export const uiGroup = new Actor({name: 'uiGroup'});
export const sessionMode = Object.assign(new Signals(), {currentMode: 'user'});

export const Main = {
    panel: {statusArea: {activities}, menuManager: manager},
    uiGroup,
    sessionMode,
};

export const BoxPointer = {PopupAnimation: {FULL: 3}};

class PopupMenuStub extends Signals {
    constructor(source, align, side) {
        super();
        this.sourceActor = source; this.align = align; this.side = side;
        this.actor = new Actor({name: 'boxpointer'});
        /* BoxPointer.setSourceAlignment reuses the arrow alignment, unset until setPosition */
        this.actor.setPosition = (src, a) => { this.actor.posSource = src; this.actor.arrowAlign = a; };
        this.actor.setSourceAlignment = a => { if (this.actor.arrowAlign === undefined) throw new Error('NaN: setPosition first'); this.actor.sourceAlign = a; };
        this.items = []; this.box = new Actor({name: 'menu-box'}); this.isOpen = false; this.destroyed = false; this.anim = [];
    }
    addMenuItem(i) { this.items.push(i); }
    open(a) { this.anim.push(a); this.isOpen = true; this.emit('open-state-changed', true); }
    close(a) { this.anim.push(a); if (!this.isOpen) return; this.isOpen = false; this.emit('open-state-changed', false); }
    toggle() { this.isOpen ? this.close(3) : this.open(3); }
    destroy() { this.close(); this.actor.destroy(); this.destroyed = true; }
}
export const PopupMenu = {
    PopupMenu: PopupMenuStub,
    PopupBaseMenuItem: class extends Actor {},
};

/* ---- extra pieces for driving extension.js ---- */
Object.assign(Clutter, {
    EventType: {BUTTON_PRESS: 1, BUTTON_RELEASE: 2, SCROLL: 3, TOUCH_BEGIN: 4, TOUCH_UPDATE: 5,
        TOUCH_END: 6, ENTER: 7, LEAVE: 8, KEY_PRESS: 9},
    EVENT_STOP: true, EVENT_PROPAGATE: false, BUTTON_PRIMARY: 1,
});
export const Meta = {KeyBindingFlags: {IGNORE_AUTOREPEAT: 16}};
Object.assign(Shell, {ActionMode: {NORMAL: 1, OVERVIEW: 2, POPUP: 4}});

export const leftBox = new Actor({name: 'left'});
leftBox.add_child(activities);
activities.reactive = true;
/* Call the handler for `name` directly so its return value can be checked. */
leftBox.fire = (name, ev) => { let r; for (const [n, fn] of leftBox._h.values()) if (n === name) r = fn(leftBox, ev); return r; };
export const ev = (type, button = 1) => ({type: () => type, get_button: () => button});

const panelActor = new Actor({name: 'panel'});
Object.assign(Main.panel, {
    _leftBox: leftBox, _centerBox: new Actor(), _rightBox: new Actor(),
    add_style_class_name: n => panelActor.classes.add(n),
    remove_style_class_name: n => panelActor.classes.delete(n),
    get_children: () => [],
    classes: panelActor.classes,
});
Main.panel.statusArea.quickSettings = {addExternalIndicator() {}};
Main.modalCount = 0;
export const keys = new Map();
Main.wm = {
    addKeybinding(name, settings, flags, modes, fn) { keys.set(name, {settings, flags, modes, fn}); },
    removeKeybinding(name) { if (!keys.delete(name)) throw new Error(`no key ${name}`); },
};
export class Extension {
    constructor(path) { this.path = path; this._settings = {fake: 'settings'}; }
    getSettings() { return this._settings; }
}
globalThis.global = {display: {}};
Clutter.ClickGesture = class { constructor() { this.enabled = true; } };
export const gesture = new Clutter.ClickGesture();
activities.get_actions = () => [gesture, {enabled: true, other: true}];
