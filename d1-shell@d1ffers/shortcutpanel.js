/* D1-Shell — feature #7: the shortcuts panel that drops from the workspace
 * dots. Layout "C1" (chosen from rendered mock-ups 2026-10-10): topics down the
 * left, the chosen topic's shortcuts on the right. Restyled to "N1" after the
 * first real look the same day: no lines, no footer, space does the
 * separating. Search arrives in build step 4.
 *
 * The data side lives in shortcutdata.js, which has no shell imports and was
 * proven under plain gjs first. Everything is re-read each time the panel
 * opens, so a new rebind or an edited cheat-sheet shows without a logout.
 *
 * Verified against gnome-shell 50.4's source (GitLab, 2026-10-10), not
 * recalled: PopupMenu(sourceActor, arrowAlignment, arrowSide), menu.actor is
 * the BoxPointer, Main.panel.menuManager is the panel's PopupMenuManager with
 * addMenu/removeMenu, and the dots live inside statusArea.activities, a
 * PanelMenu.Button that sets no menu of its own and survives the dots being
 * rebuilt.
 */

import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';

import {readMyShortcuts, readSheets, sheetForApp} from './shortcutdata.js';

const MINE = 'mine';

/* Sizes are set from code, not CSS: on the first real look (2026-10-10) the
 * CSS widths were ignored and the panel came out 777 px wide with a 236 px
 * topic column. The D1-AI popup's progress bar hit the same thing. Pixels,
 * at scale factor 1 (checked on this machine). */
const PANEL_W = 600;
const SIDE_W = 150;
const MAX_ROWS_H = 420;

function guard(what, fn) {
    try {
        return fn();
    } catch (e) {
        console.warn(`D1-Shell shortcuts: ${what} — ${e}`);
        return null;
    }
}

function box(styleClass, vertical, props = {}) {
    return new St.BoxLayout({
        orientation: vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL,
        style_class: styleClass,
        ...props,
    });
}

/* 'org.gnome.Ptyxis.desktop' → 'ptyxis.md', the file name the empty state suggests. */
export function suggestedSheetName(appId) {
    const parts = (appId ?? '').replace(/\.desktop$/, '').split('.');
    return `${(parts.pop() || 'app').toLowerCase()}.md`;
}

/* The topic list for one opening: My shortcuts, then the focused app (with
 * or without a sheet), then every other sheet. Kept pure so the stub harness
 * can check the ordering and the empty state without any widgets. */
export function buildTopics(mine, sheets, focus) {
    const topics = [{id: MINE, title: 'My shortcuts', items: mine, file: null}];
    const appSheet = sheetForApp(sheets, focus?.id);
    if (appSheet)
        topics.push({id: appSheet.file, title: appSheet.title, items: appSheet.items,
            file: appSheet.file, focused: true});
    else if (focus)
        topics.push({id: `app:${focus.id}`, title: focus.name, items: [], file: null,
            focused: true, missing: suggestedSheetName(focus.id)});
    for (const s of sheets) {
        if (s !== appSheet)
            topics.push({id: s.file, title: s.title, items: s.items, file: s.file});
    }
    return topics;
}

export class ShortcutsPanel {
    constructor(extensionPath) {
        this._sheetsDir = `${extensionPath}/cheat-sheets`;
        this._topics = [];
        this._selected = null;
        this._generation = 0;

        const source = Main.panel.statusArea?.activities ?? Main.panel;
        /* Alignment 0 = the arrow sits at the source's left edge, so the panel
         * drops from the dots rather than centring on them. */
        this.menu = new PopupMenu.PopupMenu(source, 0.0, St.Side.TOP);
        this.menu.actor.add_style_class_name('d1sc-menu');
        /* Aim at the dots' LEFT edge, not their middle. BoxPointer defaults its
         * source alignment to 0.5, which put the panel ~40 px right of the
         * dots (user: "too far to the right", 2026-10-10). menu.actor is the
         * BoxPointer; setPosition() first, because setSourceAlignment()
         * reuses the arrow alignment and that is unset until setPosition()
         * (50.4 source). Both are public BoxPointer methods. */
        this.menu.actor.setPosition(source, 0.0);
        this.menu.actor.setSourceAlignment(0.0);
        Main.uiGroup.add_child(this.menu.actor);
        this.menu.actor.hide();
        Main.panel.menuManager.addMenu(this.menu);

        this._build();

        /* PopupMenu doesn't mark its source while open (PanelMenu.Button
         * does that itself), so we add GNOME's own `active` look by hand. */
        this._source = source;
        this._openId = this.menu.connect('open-state-changed', (_m, open) => {
            guard('active look', () => open
                ? source.add_style_pseudo_class('active')
                : source.remove_style_pseudo_class('active'));
            if (open)
                guard('open', () => this._onOpened());
        });
        this._sessionId = Main.sessionMode.connect('updated', () =>
            guard('session mode', () => {
                /* Same name-independent check as the D1-AI popup used. */
                const mode = Main.sessionMode;
                if (mode?.isLocked ?? ['unlock-dialog', 'lock-screen'].includes(mode?.currentMode))
                    this.close();
            }));
    }

    get isOpen() {
        return this.menu?.isOpen === true;
    }

    /* The animation argument is a BoxPointer.PopupAnimation flag, as in the
     * shell's own toggle(), not a boolean. */
    open() {
        this.menu?.open(BoxPointer.PopupAnimation.FULL);
    }

    close() {
        this.menu?.close(BoxPointer.PopupAnimation.FULL);
    }

    toggle() {
        this.menu?.toggle();
    }

    /* ---------------------------------------------------------------- UI --- */

    /* The layout goes straight into the menu's box, not into a
     * PopupBaseMenuItem: every menu item reserves a check-mark slot
     * (`popup-menu-ornament`) on its left plus its own padding, which was the
     * "too much space on the left" of the first real look (50.4 source). */
    _build() {
        const root = box('d1sc-root', true);
        root.set_width(PANEL_W);
        this.menu.box.add_child(root);

        const body = box('d1sc-body', false, {x_expand: true});
        root.add_child(body);

        /* x_expand false on purpose: a child's x_expand propagates up to its
         * parent, which is what made the column take half the free width. */
        this._side = box('d1sc-side', true, {x_expand: false});
        this._side.set_width(SIDE_W);
        body.add_child(this._side);

        this._rows = box('d1sc-rows', true, {x_expand: true});
        this._scroll = new St.ScrollView({style_class: 'd1sc-scroll', x_expand: true});
        this._scroll.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        this._scroll.set_child(this._rows);
        body.add_child(this._scroll);
    }

    /* ------------------------------------------------------------- open --- */

    _onOpened() {
        /* Generation counter: a slow sheet read from an earlier opening must
         * not overwrite a newer one. */
        const gen = ++this._generation;
        const app = Shell.WindowTracker.get_default()?.focus_app ?? null;
        const focus = app ? {id: app.get_id(), name: app.get_name()} : null;
        const mine = guard('read my shortcuts', () => readMyShortcuts()) ?? [];

        /* Draw My shortcuts at once, so the panel is never empty while the
         * sheets load. */
        this._setTopics(buildTopics(mine, [], null), MINE);

        readSheets(this._sheetsDir).then(sheets => {
            if (gen !== this._generation || !this.menu)
                return;
            const topics = buildTopics(mine, sheets, focus);
            const start = topics.find(t => t.focused && !t.missing)?.id ?? MINE;
            this._setTopics(topics, start);
            for (const s of sheets) {
                for (const p of s.problems)
                    console.warn(`D1-Shell shortcuts: ${s.file} ${p}`);
            }
        }).catch(e => console.warn(`D1-Shell shortcuts: read sheets — ${e}`));
    }

    _setTopics(topics, selectedId) {
        this._topics = topics;
        this._side.destroy_all_children();
        for (const t of topics) {
            const btn = new St.Button({style_class: 'd1sc-topic',
                can_focus: true, x_align: Clutter.ActorAlign.FILL});
            /* St.Button centres its child unless the child asks for START. */
            const inner = box('d1sc-topic-box', true, {x_align: Clutter.ActorAlign.START});
            inner.add_child(new St.Label({text: t.title, style_class: 'd1sc-topic-name'}));
            if (t.focused)
                inner.add_child(new St.Label({text: 'focused now', style_class: 'd1sc-topic-tag'}));
            btn.set_child(inner);
            btn.connect('clicked', () => guard('select', () => this._select(t.id)));
            t.button = btn;
            this._side.add_child(btn);
        }
        this._select(selectedId);
    }

    _select(id) {
        const topic = this._topics.find(t => t.id === id) ?? this._topics[0];
        if (!topic)
            return;
        this._selected = topic.id;
        for (const t of this._topics) {
            if (t === topic)
                t.button?.add_style_pseudo_class('checked');
            else
                t.button?.remove_style_pseudo_class('checked');
        }

        this._rows.destroy_all_children();
        if (topic.missing) {
            this._rows.add_child(new St.Label({
                text: `No sheet for this app yet.\nAdd cheat-sheets/${topic.missing} to fill this in.`,
                style_class: 'd1sc-empty',
            }));
        } else if (!topic.items.length) {
            this._rows.add_child(new St.Label({text: 'Nothing here yet.', style_class: 'd1sc-empty'}));
        }
        for (const it of topic.items)
            this._rows.add_child(this._row(it));

        this._fitHeight();
        this._scroll.vadjustment.value = 0;
    }

    /* Height follows the content up to MAX_ROWS_H, so a short topic doesn't
     * leave an empty block underneath. */
    _fitHeight() {
        const w = PANEL_W - SIDE_W;
        const [, natural] = this._rows.get_preferred_height(w);
        this._scroll.set_height(Math.min(Math.ceil(natural), MAX_ROWS_H));
    }

    _row(it) {
        const row = box('d1sc-row', false, {x_expand: true});
        row.add_child(new St.Label({text: it.label, style_class: 'd1sc-label',
            x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
        const right = box('d1sc-keys', false, {y_align: Clutter.ActorAlign.CENTER});
        if (it.code) {
            right.add_child(new St.Label({text: it.code, style_class: 'd1sc-code'}));
        } else {
            it.keys.forEach((combo, i) => {
                if (i > 0)
                    right.add_child(new St.Label({text: 'or', style_class: 'd1sc-or'}));
                for (const cap of combo)
                    right.add_child(new St.Label({text: cap, style_class: 'd1sc-cap'}));
            });
        }
        row.add_child(right);
        return row;
    }

    destroy() {
        this._generation++;
        if (this._sessionId)
            Main.sessionMode.disconnect(this._sessionId);
        this._sessionId = 0;
        if (this.menu) {
            if (this._openId)
                this.menu.disconnect(this._openId);
            guard('remove menu', () => Main.panel.menuManager.removeMenu(this.menu));
            /* PopupMenu.destroy() closes, empties and destroys its actor. */
            this.menu.destroy();
        }
        guard('active look', () => this._source?.remove_style_pseudo_class('active'));
        this._source = null;
        this._openId = 0;
        this.menu = null;
    }
}
