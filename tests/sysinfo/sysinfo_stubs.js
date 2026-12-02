/* Fake shell pieces for test_sysinfo_ui.js. Enum values come from the REAL
 * Clutter typelib (setRealClutter); everything else mirrors only what
 * sysinfo.js uses. When a real-desktop bug appears, add it here first. */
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
        this.width = -1;
    }
    /* style_class assignment reparses, like the real St (a lesson from 2026-09-22) */
    set style_class(v) { this.classes = new Set(String(v).split(' ').filter(Boolean)); }
    add_child(c) { this.children.push(c); c.parent = this; }
    add_style_class_name(n) { this.classes.add(n); }
    remove_style_class_name(n) { this.classes.delete(n); }
    set_width(w) { this.width = w; }
    destroy() { this.destroyed = true; for (const c of this.children) c.destroy(); }
}
export const St = {
    BoxLayout: class extends Actor {},
    Label: class extends Actor {},
    Icon: class extends Actor {},
};
export const GObject = {registerClass: cls => cls};
class Menu extends Signals {
    constructor() { super(); this.box = new Actor(); this.isOpen = false; }
    open() { if (!this.isOpen) { this.isOpen = true; this.emit('open-state-changed', true); } }
    close() { if (this.isOpen) { this.isOpen = false; this.emit('open-state-changed', false); } }
    destroy() { this.box.destroy(); }
}
export const PanelMenu = {
    Button: class extends Actor {
        constructor(...a) { super(); this._init(...a); }
        _init(align, name, dontCreateMenu) {
            this.align = align; this.nameText = name;
            this.menu = dontCreateMenu ? null : new Menu();
        }
        destroy() { this.menu?.destroy(); super.destroy(); }
    },
};
let realC = null;
export function setRealClutter(C) {
    realC = C;
    Object.assign(Clutter, {Orientation: C.Orientation, ActorAlign: C.ActorAlign});
}
export const Clutter = {};
const added = new Map();
export const Main = {
    panel: {added, addToStatusArea(role, ind, pos, box) { added.set(role, {ind, pos, box}); }},
    sessionMode: Object.assign(new Signals(), {currentMode: 'user', isLocked: false}),
};
