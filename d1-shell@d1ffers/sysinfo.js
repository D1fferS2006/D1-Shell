/* D1-Shell system info — the desktop half (feature #9, 2026-11-02; all choices can change).
 *
 * Chosen from rendered mock-ups 2026-11-02: panel style "A" (icon + number for
 * CPU temperature, RAM used, disk free) and dropdown "B" (four big-number
 * tiles). Sits in the right island, LEFT of the voice-typing dot, so reading
 * right to left: Quick Settings, dot, system info.
 *
 * Refresh: the panel every 3 s, the dropdown every 1 s while it is open, disk
 * free once a minute (and whenever the dropdown opens). All reads are async
 * (sysinfodata.js), and a new read never starts while one is still running.
 *
 * Hidden on the lock screen, with the timer stopped (session-modes keeps the
 * extension alive there).
 */
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {SysReader, tempLevel, ramLevel, diskLevel, fmtGiB, fmtUptime, LIMITS} from './sysinfodata.js';

const PANEL_MS = 3000;
const OPEN_MS = 1000;
const DISK_MS = 60000;
/* Sized from code: CSS width/height on St boxes was ignored (2026-10-10). */
const MENU_W = 300;
const TILE_GAP = 8;
const TILE_W = (MENU_W - TILE_GAP) / 2;
const PANEL_ICON = 14;
const TILE_ICON = 13;
const LEVEL_CLASSES = ['d1-sysinfo-warn', 'd1-sysinfo-hot'];

function guard(what, fn) {
    try {
        return fn();
    } catch (e) {
        console.warn(`D1-Shell sysinfo: ${what} — ${e}`);
        return undefined;
    }
}

function box(styleClass, vertical, props = {}) {
    return new St.BoxLayout({
        orientation: vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL,
        style_class: styleClass,
        ...props,
    });
}

function setLevel(actor, level) {
    for (const c of LEVEL_CLASSES)
        actor.remove_style_class_name(c);
    if (level)
        actor.add_style_class_name(`d1-sysinfo-${level}`);
}

const SystemInfoButton = GObject.registerClass(
class SystemInfoButton extends PanelMenu.Button {
    _init(icons) {
        super._init(0.5, 'D1 system info', false);
        this._icons = icons;

        /* ---- panel: icon + number, three times ---- */
        const row = box('d1-sysinfo-box', false, {y_align: Clutter.ActorAlign.CENTER});
        this.add_child(row);
        this.items = {};
        for (const key of ['temp', 'ram', 'disk']) {
            const item = box('d1-sysinfo-item', false, {y_align: Clutter.ActorAlign.CENTER});
            item.add_child(new St.Icon({gicon: icons[key], icon_size: PANEL_ICON,
                style_class: 'd1-sysinfo-icon', y_align: Clutter.ActorAlign.CENTER}));
            const label = new St.Label({text: '—', y_align: Clutter.ActorAlign.CENTER});
            item.add_child(label);
            row.add_child(item);
            this.items[key] = {item, label};
        }

        /* ---- dropdown: header, 2 × 2 tiles, footer ----
         * Straight into menu.box: a PopupBaseMenuItem would reserve a
         * check-mark slot on the left (learned 2026-10-10). */
        const root = box('d1-sysinfo-root', true);
        root.set_width(MENU_W);
        this.menu.box.add_child(root);

        const head = box('d1-sysinfo-head', false);
        head.add_child(new St.Label({text: 'System', x_expand: true}));
        this._cpuName = new St.Label({text: ''});
        head.add_child(this._cpuName);
        root.add_child(head);

        this.tiles = {};
        const rows = [[['temp', 'CPU temp'], ['cpu', 'CPU load']], [['ram', 'RAM used'], ['disk', 'Disk free']]];
        for (const pair of rows) {
            const r = box('d1-sysinfo-row', false);
            for (const [key, title] of pair) {
                const tile = box('d1-sysinfo-tile', true, {x_expand: false});
                tile.set_width(TILE_W);
                const k = box('d1-sysinfo-key', false);
                k.add_child(new St.Icon({gicon: icons[key], icon_size: TILE_ICON,
                    y_align: Clutter.ActorAlign.CENTER}));
                k.add_child(new St.Label({text: title, y_align: Clutter.ActorAlign.CENTER}));
                tile.add_child(k);
                const big = new St.Label({text: '—', style_class: 'd1-sysinfo-big'});
                tile.add_child(big);
                const small = new St.Label({text: '', style_class: 'd1-sysinfo-small'});
                tile.add_child(small);
                r.add_child(tile);
                this.tiles[key] = {big, small};
            }
            root.add_child(r);
        }

        const foot = box('d1-sysinfo-foot', false);
        foot.add_child(new St.Label({text: 'Updates every 1 s while open', x_expand: true}));
        this._uptime = new St.Label({text: ''});
        foot.add_child(this._uptime);
        root.add_child(foot);
    }

    render(s) {
        const tl = tempLevel(s.temp);
        const rl = s.ram ? ramLevel(s.ram.used, s.ram.total) : '';
        const dl = s.disk ? diskLevel(s.disk.free, s.disk.size) : '';
        const temp = s.temp === null ? '—' : `${s.temp}°`;
        const ram = s.ram ? `${fmtGiB(s.ram.used)}G` : '—';
        const disk = s.disk ? `${fmtGiB(s.disk.free)}G` : '—';

        const p = this.items;
        p.temp.label.text = temp; setLevel(p.temp.item, tl);
        p.ram.label.text = ram; setLevel(p.ram.item, rl);
        p.disk.label.text = disk; setLevel(p.disk.item, dl);

        const t = this.tiles;
        t.temp.big.text = temp; setLevel(t.temp.big, tl);
        t.temp.small.text = `amber ${LIMITS.tempWarn} · red ${LIMITS.tempHot} °C`;
        t.cpu.big.text = s.cpu === null ? '—' : `${s.cpu}%`;
        t.cpu.small.text = s.threads ? `${s.threads} threads` : '';
        t.ram.big.text = ram; setLevel(t.ram.big, rl);
        t.ram.small.text = s.ram
            ? `of ${fmtGiB(s.ram.total)} GB${s.swap ? ` · swap ${fmtGiB(s.swap.used)} G` : ''}` : '';
        t.disk.big.text = disk; setLevel(t.disk.big, dl);
        t.disk.small.text = s.disk ? `of ${fmtGiB(s.disk.size)} GB` : '';

        this._cpuName.text = s.cpuName ?? '';
        this._uptime.text = Number.isFinite(s.uptime) ? `up ${fmtUptime(s.uptime)}` : '';
    }
});

export class SystemInfo {
    constructor(extensionPath) {
        this._dead = false;
        this._busy = false;
        this._timer = 0;
        this._lastDisk = 0;
        this._reader = new SysReader();

        const own = name => new Gio.FileIcon({file: Gio.File.new_for_path(`${extensionPath}/icons/${name}`)});
        const icons = {
            temp: own('d1-temp-symbolic.svg'),
            ram: own('d1-ram-symbolic.svg'),
            cpu: own('d1-cpu-symbolic.svg'),
            disk: new Gio.ThemedIcon({name: 'drive-harddisk-solidstate-symbolic'}),
        };

        this._button = new SystemInfoButton(icons);
        /* Index 0 = leftmost in the right box. extension.js adds this AFTER the
         * voice dot (also index 0), so it ends up left of the dot. */
        Main.panel.addToStatusArea('d1-sysinfo', this._button, 0, 'right');

        this._openId = this._button.menu.connect('open-state-changed', (_m, open) =>
            guard('open-state-changed', () => {
                this._schedule();
                if (open)
                    this._tick(true);
            }));
        this._sessionId = Main.sessionMode.connect('updated', () => guard('session', () => this._syncLock()));

        this._syncLock();
        console.log('D1-Shell sysinfo: ready');
    }

    get _locked() {
        const mode = Main.sessionMode;
        return mode?.isLocked ?? ['unlock-dialog', 'lock-screen'].includes(mode?.currentMode);
    }

    _syncLock() {
        if (this._dead)
            return;
        const locked = this._locked;
        if (locked)
            this._button.menu.close();
        this._button.visible = !locked;
        this._schedule();
        if (!locked)
            this._tick(false);
    }

    /* One repeating timer: 1 s while the dropdown is open, 3 s otherwise,
     * none at all while locked. */
    _schedule() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (this._dead || this._locked)
            return;
        const ms = this._button.menu.isOpen ? OPEN_MS : PANEL_MS;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._tick(false);
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _tick(forceDisk) {
        if (this._dead || this._busy)
            return;
        this._busy = true;
        try {
            const now = GLib.get_monotonic_time() / 1000;
            const disk = forceDisk || now - this._lastDisk >= DISK_MS;
            if (disk)
                this._lastDisk = now;
            const s = await this._reader.sample({disk});
            if (this._dead)
                return;            /* destroyed while the read was running */
            this._button.render(s);
        } catch (e) {
            console.warn(`D1-Shell sysinfo: update failed — ${e}`);
        } finally {
            this._busy = false;
        }
    }

    destroy() {
        this._dead = true;
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (this._openId)
            guard('disconnect menu', () => this._button.menu.disconnect(this._openId));
        if (this._sessionId)
            guard('disconnect session', () => Main.sessionMode.disconnect(this._sessionId));
        this._openId = this._sessionId = 0;
        guard('button', () => this._button?.destroy());
        this._button = null;
    }
}
