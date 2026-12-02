/* D1-Shell — GNOME Shell extension (GNOME 45+ ESM format).
 *
 * Feature #1: transparent top panel with rounded "island" backgrounds.
 * Feature #2: the left corner (GNOME's workspace dots) never opens the
 *             overview — it still shows which workspace you're on, and
 *             since feature #7 a left click opens the shortcuts panel
 *             instead. Overview stays on Super.
 * Feature #6: D1-AI's small Chrome "corner window" is pinned bottom-right,
 *             Always on Top, on all workspaces (corner.js).
 * Feature #7: the shortcuts panel, from the dots or Super+/ (shortcutpanel.js).
 * Feature #8: voice typing, Super+V (voice.js + voicehelper.js + voicekeys.js,
 *             speech by the Python helper in ../voice/).
 *
 * Styling is done by stylesheet.css; this file only adds CSS classes and
 * takes over input on the left group. No timers, no loops, no polling.
 * disable() puts everything back exactly as it was.
 */

import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

/* Bump when this file changes — it's how we tell from the journal whether the
 * shell actually reloaded our code (GNOME caches extension modules per session). */
const BUILD = '2026-11-02-sysinfo';

const PANEL_CLASS = 'd1-panel';
const ISLAND_CLASS = 'd1-island';

/* The three panel groups, by their internal names. We don't trust these to
 * exist forever (GNOME renames internals between versions), so _findBoxes()
 * falls back to walking the panel's children instead of assuming. */
const BOX_NAMES = ['_leftBox', '_centerBox', '_rightBox'];

/* Input we take over on the left group: all of it is swallowed, and a left
 * press or a touch opens the shortcuts panel. Crossing events (enter/leave)
 * are deliberately left alone, so hover works and nothing gets stuck in a
 * half-hovered state. */
const INERT_EVENTS = [
    Clutter.EventType.BUTTON_PRESS,
    Clutter.EventType.BUTTON_RELEASE,
    Clutter.EventType.SCROLL,
    Clutter.EventType.TOUCH_BEGIN,
    Clutter.EventType.TOUCH_UPDATE,
    Clutter.EventType.TOUCH_END,
];

export default class D1ShellExtension extends Extension {
    enable() {
        this._styled = [];
        this._mutedGestures = [];
        this._captureTarget = null;
        this._captureId = 0;

        console.log(`D1-Shell: enable (build ${BUILD})`);

        Main.panel.add_style_class_name(PANEL_CLASS);

        const boxes = this._findBoxes();
        if (boxes.length === 0) {
            /* Shows up in `journalctl --user -b`. The panel still goes
             * transparent; we just couldn't find groups to paint. */
            console.warn('D1-Shell: no panel groups found — panel layout changed?');
        }

        for (const box of boxes) {
            box.add_style_class_name(ISLAND_CLASS);
            this._styled.push(box);
        }

        /* Kept separate on purpose: this is the one part that couldn't be tested
         * against a real shell, so a failure here must not take the transparent
         * panel down with it. GNOME would otherwise disable the whole extension. */
        try {
            this._takeOverLeftCorner();
        } catch (e) {
            console.warn(`D1-Shell: could not take over left corner — ${e}`);
        }

        this._addQuickSettingsToggle();
        /* Feature #5 is switched off (2026-09-26): D1-AI was restarted from
         * scratch and the user wants to try something other than the popup.
         * The code stays; uncomment to bring it back. disable() already copes
         * with it never having been added. */
        // this._addAIPopup();

        this._addCornerWindow();
        /* Feature #7 is switched off (2026-11-01): the user doesn't use the
         * shortcuts panel. The code stays; uncomment to bring it back. The dots
         * go back to look-only (their click calls this._shortcuts?.toggle(),
         * a no-op while it is null) and Super+/ is not bound. */
        // this._addShortcutsPanel();

        this._addVoiceTyping();
        this._addSystemInfo();
    }

    /* Feature #8 — voice typing. Same containment as the others: dynamic import
     * + catch, so a failure only logs and every other feature keeps running. */
    _addVoiceTyping() {
        this._wantVoice = true;

        /* Kept so feature #9 can wait for it: never rejects (the catch ends it). */
        this._voiceReady = import('./voice.js').then(({VoiceTyping}) => {
            if (!this._wantVoice)
                return;             /* disabled again before the import resolved */
            this._voice = new VoiceTyping(this.getSettings());
        }).catch(e => {
            console.warn(`D1-Shell: voice typing unavailable — ${e}`);
        });
    }

    /* Feature #9 — system info in the panel. Same containment: dynamic import
     * + catch. It waits for voice typing first because both go in at index 0
     * of the right box, and the last one added ends up leftmost — the order
     * wanted is (right to left) Quick Settings, voice dot, system info. */
    _addSystemInfo() {
        this._wantSysInfo = true;

        Promise.all([import('./sysinfo.js'), this._voiceReady]).then(([{SystemInfo}]) => {
            if (!this._wantSysInfo)
                return;             /* disabled again before the import resolved */
            this._sysinfo = new SystemInfo(this.path);
        }).catch(e => {
            console.warn(`D1-Shell: system info unavailable — ${e}`);
        });
    }

    /* Feature #7 — the shortcuts panel. Same containment as #3, #5 and #6:
     * dynamic import + catch, so a failure only logs and the dots simply stay
     * look-only. The shortcut is bound only once the panel exists. */
    _addShortcutsPanel() {
        this._wantShortcuts = true;

        import('./shortcutpanel.js').then(({ShortcutsPanel}) => {
            if (!this._wantShortcuts)
                return;             /* disabled again before the import resolved */
            this._shortcuts = new ShortcutsPanel(this.path);
            this._bindShortcutsKey();
        }).catch(e => {
            console.warn(`D1-Shell: shortcuts panel unavailable — ${e}`);
        });
    }

    _bindShortcutsKey() {
        try {
            /* Same modes as the D1-AI popup, for the same reasons: POPUP so a
             * second press closes it, never the lock screen. */
            Main.wm.addKeybinding(
                'open-shortcuts',
                this.getSettings(),
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
                () => {
                    try {
                        if (this._shortcuts?.isOpen)
                            this._shortcuts.close();
                        else if (!this._otherModalUp())
                            this._shortcuts?.open();
                    } catch (e) {
                        console.warn(`D1-Shell: shortcuts key — ${e}`);
                    }
                });
            this._shortcutsKeyBound = true;
        } catch (e) {
            /* A missing/uncompiled schema lands here. The dots still work. */
            console.warn(`D1-Shell: shortcuts key not bound — ${e}`);
        }
    }

    /* Feature #6 — the corner window for D1-AI's web tabs. Same containment as
     * #3 and #5: dynamic import + catch, so a failure here only logs. */
    _addCornerWindow() {
        this._wantCorner = true;

        import('./corner.js').then(({CornerWindow}) => {
            if (!this._wantCorner)
                return;             /* disabled again before the import resolved */
            this._corner = new CornerWindow(global.display);
        }).catch(e => {
            console.warn(`D1-Shell: corner window unavailable — ${e}`);
        });
    }

    /* Feature #5 — the D1-AI popup.
     *
     * Same containment as feature #3, for the same reason: a dynamic import so
     * a module that fails to parse can't stop the whole extension loading, and
     * a catch so a failure here leaves features 1-3 running. The keybinding is
     * registered only after the widget exists, so a shortcut can never point at
     * nothing. */
    _addAIPopup() {
        this._wantAI = true;

        import('./aichat.js').then(({D1AIIndicator}) => {
            if (!this._wantAI)
                return;             /* disabled again before the import resolved */
            this._ai = new D1AIIndicator(this);
            /* Index 0 of the right group puts it left of Quick Settings. It
             * shares the right island rather than getting its own — the panel
             * has three groups and adding a fourth child to it is the kind of
             * internals guess this project has been bitten by. */
            Main.panel.addToStatusArea('d1-ai', this._ai, 0, 'right');
            this._bindAIShortcut();
        }).catch(e => {
            console.warn(`D1-Shell: D1-AI popup unavailable — ${e}`);
        });
    }

    /* True when some other modal (polkit, shutdown, …) holds the shell.
     * Name-independent: the shell's JS is not readable on this machine, so a
     * missing modalCount degrades to "assume nothing is up" rather than
     * throwing. */
    _otherModalUp() {
        const count = Main.modalCount;
        return typeof count === 'number' && count > 0;
    }

    _bindAIShortcut() {
        try {
            /* Deliberately NOT LOCK_SCREEN/UNLOCK_SCREEN: the extension stays
             * alive when locked (Keep Awake needs that), so without this the
             * shortcut would open a chat log on the lock screen. */
            Main.wm.addKeybinding(
                'open-ai-popup',
                this.getSettings(),
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                /* POPUP is what lets a second press CLOSE it: while a panel
                 * menu is open the shell's action mode is POPUP, not NORMAL, so
                 * a NORMAL-only binding never fires and the shortcut looks
                 * one-way. SYSTEM_MODAL stays out now that this is a dropdown
                 * again — binding it there would fire over polkit prompts.
                 *
                 * Deliberately NOT lock screen — the extension stays alive when
                 * locked, and a chat log there is a privacy hole. */
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
                () => {
                    try {
                        if (this._ai?.isOpen)
                            this._ai.close();
                        else if (!this._otherModalUp())
                            this._ai?.open();
                    } catch (e) {
                        console.warn(`D1-Shell: AI shortcut — ${e}`);
                    }
                });
            this._aiKeyBound = true;
        } catch (e) {
            /* A missing/uncompiled schema lands here. The button still works. */
            console.warn(`D1-Shell: AI shortcut not bound — ${e}`);
        }
    }

    /* Feature #3 — the Keep Awake toggle in the Quick Settings menu.
     *
     * Loaded with a *dynamic* import on purpose: a static import of
     * quickSettings.js would be evaluated before enable() runs, so if GNOME ever
     * moves that module the whole extension would fail to load and take the
     * transparent panel down with it. This way a failure is contained and just
     * logs. Same reasoning as the try/catch above. */
    _addQuickSettingsToggle() {
        this._wantToggle = true;

        import('./caffeine.js').then(({CaffeineIndicator}) => {
            if (!this._wantToggle)
                return;             /* disabled again before the import resolved */
            this._caffeine = new CaffeineIndicator();
            Main.panel.statusArea.quickSettings.addExternalIndicator(this._caffeine);
        }).catch(e => {
            console.warn(`D1-Shell: Quick Settings toggle unavailable — ${e}`);
        });
    }

    disable() {
        /* First, so the inhibitor is released even if something below throws. */
        this._wantToggle = false;
        this._caffeine?.destroy();
        this._caffeine = null;

        /* Next, so the microphone closes and the helper process ends. */
        this._wantVoice = false;
        try {
            this._voice?.destroy();
        } catch (e) {
            console.warn(`D1-Shell: could not stop voice typing — ${e}`);
        }
        this._voice = null;
        this._voiceReady = null;

        this._wantSysInfo = false;
        try {
            this._sysinfo?.destroy();
        } catch (e) {
            console.warn(`D1-Shell: could not stop system info — ${e}`);
        }
        this._sysinfo = null;

        this._wantCorner = false;
        try {
            this._corner?.destroy();
        } catch (e) {
            console.warn(`D1-Shell: could not stop corner window — ${e}`);
        }
        this._corner = null;

        /* Next, so an in-flight HTTP read is cancelled and the shortcut stops
         * pointing at a destroyed widget. Both are guarded: disable() must get
         * all the way to the end even if one step fails. */
        this._wantAI = false;
        if (this._aiKeyBound) {
            try {
                Main.wm.removeKeybinding('open-ai-popup');
            } catch (e) {
                console.warn(`D1-Shell: could not remove AI shortcut — ${e}`);
            }
            this._aiKeyBound = false;
        }
        try {
            this._ai?.destroy();
        } catch (e) {
            console.warn(`D1-Shell: could not destroy AI popup — ${e}`);
        }
        this._ai = null;

        this._wantShortcuts = false;
        if (this._shortcutsKeyBound) {
            try {
                Main.wm.removeKeybinding('open-shortcuts');
            } catch (e) {
                console.warn(`D1-Shell: could not remove shortcuts key — ${e}`);
            }
            this._shortcutsKeyBound = false;
        }
        try {
            this._shortcuts?.destroy();
        } catch (e) {
            console.warn(`D1-Shell: could not destroy shortcuts panel — ${e}`);
        }
        this._shortcuts = null;

        Main.panel.remove_style_class_name(PANEL_CLASS);

        for (const box of this._styled ?? []) {
            /* Guard: a box could have been destroyed while we were enabled. */
            if (box && !box.is_finalized?.())
                box.remove_style_class_name(ISLAND_CLASS);
        }
        this._styled = null;

        if (this._captureId && this._captureTarget && !this._captureTarget.is_finalized?.())
            this._captureTarget.disconnect(this._captureId);
        this._captureId = 0;
        this._captureTarget = null;

        if (this._dotsButton && !this._dotsButton.is_finalized?.()) {
            for (const id of this._dotsIds ?? [])
                this._dotsButton.disconnect(id);
        }
        this._dotsIds = null;
        this._dotsButton = null;

        for (const action of this._mutedGestures ?? []) {
            try {
                action.enabled = true;
            } catch (e) {
                console.warn(`D1-Shell: could not restore a click gesture — ${e}`);
            }
        }
        this._mutedGestures = null;
    }

    /* Take over the left panel group, in three layers (all verified on the
     * real desktop on 2026-10-10, after the stub harness had passed versions
     * that did not work):
     *
     *  1. The dots button's click gestures are switched off. GNOME 50's
     *     ActivitiesButton opens the overview from a Clutter.ClickGesture,
     *     which nothing else here can stop. Found by type, not by the private
     *     `_clickGesture` name; switched back on in disable(). Until feature
     *     #7 this was hidden because we cleared `reactive`, which silences
     *     gestures too; the button now stays reactive so hover works.
     *  2. The button's own input signals (below) do the real work: a left
     *     press or touch toggles the shortcuts panel. The press, not the
     *     release: while the panel is open GNOME's menu manager grabs input
     *     and closes it on any outside press, so acting on the release would
     *     reopen it straight away (50.4 source).
     *  3. A capture-phase handler on the whole group swallows pointer, scroll
     *     and touch input. Debug logging showed it never sees presses on the
     *     dots in GNOME 50, so it is only a guard for anything else in the
     *     group; it survives GNOME rebuilding the dots. */
    _takeOverLeftCorner() {
        const left = this._leftGroup();
        if (!left) {
            console.warn('D1-Shell: left panel group not found — dots left alone');
            return;
        }

        this._captureTarget = left;
        this._captureId = left.connect('captured-event', (_actor, event) => {
            const type = event.type();
            /* Swallow only — never toggle here, or a press that some future
             * GNOME delivers to both routes would open and close the panel. */
            return INERT_EVENTS.includes(type) ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        });

        /* The route that actually works. Debug logging on the real desktop
         * (2026-10-10) showed every press on the dots arriving through the
         * dots button's own `button-press-event` signal and NONE through the
         * capture handler above, so the button's signals are where input is
         * taken over: a left press or touch toggles the panel, and release
         * and scroll are swallowed (the button's own scroll handler would
         * otherwise switch workspaces). A connected handler runs before the
         * button's class handler, so returning STOP stops it. */
        const dots = Main.panel.statusArea?.activities;
        if (dots && left.contains?.(dots)) {
            this._dotsButton = dots;
            const take = (signal, type) => dots.connect(signal, (_actor, event) => {
                this._onDotsInput(type ?? event.type(), event);
                return Clutter.EVENT_STOP;
            });
            this._dotsIds = [
                take('button-press-event', Clutter.EventType.BUTTON_PRESS),
                take('button-release-event', Clutter.EventType.BUTTON_RELEASE),
                take('scroll-event', Clutter.EventType.SCROLL),
                take('touch-event'),
            ];
        }

        const GestureType = Clutter.ClickGesture ?? Clutter.Gesture;
        const walk = actor => {
            for (const action of actor.get_actions?.() ?? []) {
                if (GestureType && action instanceof GestureType && action.enabled) {
                    action.enabled = false;
                    this._mutedGestures.push(action);
                }
            }
            actor.get_children?.().forEach(walk);
        };
        walk(left);
        if (!this._mutedGestures.length)
            console.warn('D1-Shell: no click gesture found on the left corner — dots may open the overview');

        console.log(`D1-Shell: left corner taken over (${this._mutedGestures.length} click gesture(s) muted, ` +
            `${this._dotsIds?.length ?? 0} button signals taken)`);
    }

    /* A left press or a touch on the dots toggles the shortcuts panel; every
     * other input there is swallowed by the callers. */
    _onDotsInput(type, event) {
        const opens = type === Clutter.EventType.TOUCH_BEGIN ||
            (type === Clutter.EventType.BUTTON_PRESS && event.get_button() === Clutter.BUTTON_PRIMARY);
        if (!opens)
            return;
        try {
            this._shortcuts?.toggle();
        } catch (e) {
            console.warn(`D1-Shell: shortcuts from dots — ${e}`);
        }
    }

    /* Returns the panel's group containers — the named ones if they're still
     * there, otherwise any direct child of the panel we can style. An empty
     * group is fine to tag: with no children it has zero width, so its
     * background paints nothing. */
    _findBoxes() {
        const panel = Main.panel;
        const styleable = a => a && typeof a.add_style_class_name === 'function';

        const named = BOX_NAMES.map(name => panel[name]).filter(styleable);
        if (named.length > 0)
            return named;

        return panel.get_children().filter(styleable);
    }

    /* The leftmost panel group, by name if possible, else the panel's first
     * child (left-to-right order matches the panel's layout). */
    _leftGroup() {
        return Main.panel._leftBox ?? Main.panel.get_children()[0] ?? null;
    }
}
