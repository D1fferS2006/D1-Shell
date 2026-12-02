/* D1-Shell — "Keep Awake" tile inside the Quick Settings menu (right corner).
 *
 * Three mutually exclusive modes, picked from the tile's own menu:
 *
 *   Off                       no inhibitor — GNOME behaves normally
 *   Screen off, keep working  flags 4  — display sleeps, machine never suspends
 *   Fully awake               flags 12 — display stays on too
 *
 * The middle one is the point of the feature: the monitor powers down on its
 * normal idle timer while a long compile keeps running. See keepawake.js for
 * why dropping the idle bit achieves that, and why metadata.json must keep the
 * `unlock-dialog` session mode for it to survive the screen locking.
 *
 * Follows the current GNOME 45+ Quick Settings pattern: a SystemIndicator that
 * carries QuickSettings items, registered with addExternalIndicator(). The
 * indicator itself shows no panel icon on purpose — this lives in the menu, not
 * in the bar. Modelled closely on the shell's own ui/status/powerProfiles.js,
 * read out of the installed 50.4 GResource rather than recalled.
 *
 * No GSettings schema, deliberately: the mode is in-memory, so it starts at Off
 * at every login, which is the right default for something that changes how
 * your machine sleeps.
 */

import GObject from 'gi://GObject';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {KeepAwake, NO_INHIBIT, SUSPEND_ONLY, SUSPEND_AND_IDLE} from './keepawake.js';

/* Listed in the order they appear in the menu: least intrusive first.
 * Every icon name here was checked against /usr/share/icons/Adwaita — a
 * missing symbolic icon renders as a broken square. */
const MODES = [
    {
        id: 'off',
        name: 'Off',
        flags: NO_INHIBIT,
        subtitle: null,
        iconName: 'weather-clear-symbolic',
    },
    {
        id: 'working',
        name: 'Screen off, keep working',
        flags: SUSPEND_ONLY,
        subtitle: 'Screen may sleep',
        iconName: 'weather-clear-night-symbolic',
    },
    {
        id: 'awake',
        name: 'Fully awake',
        flags: SUSPEND_AND_IDLE,
        subtitle: 'Screen stays on',
        iconName: 'weather-clear-symbolic',
    },
];

const MODE_OFF = MODES[0];
const MODE_DEFAULT_ACTIVE = MODES[1];   /* what a plain body click turns on */

function modeById(id) {
    return MODES.find(m => m.id === id) ?? null;
}

function modeByFlags(flags) {
    return MODES.find(m => m.flags === flags) ?? null;
}

const KeepAwakeToggle = GObject.registerClass(
class KeepAwakeToggle extends QuickSettings.QuickMenuToggle {
    constructor() {
        super({
            title: 'Keep Awake',
            menuButtonAccessibleName: 'Open keep awake menu',
        });

        /* `toggleMode` is deliberately NOT set. Three modes can't live in a
         * boolean, so `this._mode` is the single source of truth and `checked`
         * is only ever an output of _sync(). That also means the old
         * notify::checked re-entrancy guard is gone: nothing writes `checked`
         * except _sync(), and St.Button already ignores unchanged values. */
        this._keepAwake = new KeepAwake('d1-shell');
        this._mode = MODE_OFF;
        this._lastActive = MODE_DEFAULT_ACTIVE;
        this._items = new Map();
        this._destroyed = false;

        /* Body click flips between Off and whichever mode was on last.
         * Without toggleMode, `this.checked` here is still the PRE-click
         * value — same trick the shell's own power-profiles tile uses. */
        this.connect('clicked', () => {
            this._setMode(this.checked ? MODE_OFF.id : this._lastActive.id);
        });

        const section = new PopupMenu.PopupMenuSection();
        for (const mode of MODES) {
            const item = new PopupMenu.PopupImageMenuItem(mode.name, mode.iconName);
            item.connect('activate', () => this._setMode(mode.id));
            this._items.set(mode.id, item);
            section.addMenuItem(item);
        }
        this.menu.addMenuItem(section);
        this.menu.setHeader('weather-clear-symbolic', 'Keep Awake');

        this._sync();
    }

    _setMode(id) {
        const mode = modeById(id);
        if (!mode || this._destroyed || mode === this._mode)
            return;

        const previous = this._mode;

        /* Optimistic: paint the new mode immediately so the menu never feels
         * laggy, then correct ourselves if the D-Bus call actually fails. */
        this._mode = mode;
        if (mode.flags !== NO_INHIBIT)
            this._lastActive = mode;
        this._sync();

        this._keepAwake.apply(mode.flags, error => {
            if (!error || this._destroyed)
                return;

            console.warn(`D1-Shell: Keep Awake could not switch to "${mode.name}" — ${error}`);
            /* Fall back to what the session manager really has, not to what we
             * hoped for — otherwise the tile lies about the machine's state. */
            this._mode = modeByFlags(this._keepAwake.flags) ?? previous;
            this._sync();
        });
    }

    /* The one place that touches the widget's appearance. */
    _sync() {
        const {subtitle, iconName} = this._mode;
        this.set({subtitle, iconName});
        this.checked = this._mode.flags !== NO_INHIBIT;

        for (const [id, item] of this._items) {
            item.setOrnament(id === this._mode.id
                ? PopupMenu.Ornament.CHECK
                : PopupMenu.Ornament.NONE);
        }
    }

    destroy() {
        this._destroyed = true;
        this._items.clear();
        /* Releases the inhibitor if one is still held. */
        this._keepAwake.destroy();
        this._keepAwake = null;
        super.destroy();
    }
});

export const CaffeineIndicator = GObject.registerClass(
class CaffeineIndicator extends QuickSettings.SystemIndicator {
    constructor() {
        super();
        this.quickSettingsItems.push(new KeepAwakeToggle());
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});
