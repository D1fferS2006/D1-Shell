/* D1-Shell — feature #7's data: the shortcuts the panel shows. Kept free of
 * any GNOME Shell imports so it can be tested standalone with plain `gjs`
 * against the real settings and the real cheat-sheet folder.
 *
 * Two sources, both read fresh every time the panel opens:
 *
 *  1. "My shortcuts" from GSettings — every custom keybinding, plus every
 *     built-in binding the user has changed from GNOME's default
 *     (`get_user_value()` non-null). Names come from the binding itself or
 *     from the schema key's summary, tidied.
 *  2. Cheat-sheets — `cheat-sheets/*.md`. Format:
 *
 *         # VS Code
 *         app: com.microsoft.VSCode.desktop     (optional)
 *
 *         Ctrl+P — Open file by name
 *         git add -p — Stage in pieces
 *
 *     Each line is `left — what it does`. The separator is " — " if the line
 *     has one, otherwise the first " - ". A left side made only of known keys
 *     joined by "+" renders as key caps; anything else renders as code.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');

const CUSTOM_LIST_SCHEMA = 'org.gnome.settings-daemon.plugins.media-keys';
const CUSTOM_SCHEMA = 'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding';

/* Built-in schemas whose changed bindings count as "mine". A schema missing
 * on this machine is skipped, not an error. */
const BUILTIN_SCHEMAS = [
    'org.gnome.desktop.wm.keybindings',
    'org.gnome.shell.keybindings',
    'org.gnome.mutter.keybindings',
    'org.gnome.mutter.wayland.keybindings',
    CUSTOM_LIST_SCHEMA,
];

/* Accelerator names → what is printed on the key cap. */
const MODIFIERS = {
    super: 'Super', control: 'Ctrl', ctrl: 'Ctrl', primary: 'Ctrl',
    shift: 'Shift', alt: 'Alt', meta: 'Meta', hyper: 'Hyper',
};
const KEY_NAMES = {
    slash: '/', backslash: '\\', grave: '`', above_tab: '`', minus: '-', equal: '=',
    plus: '+', comma: ',', period: '.', semicolon: ';', apostrophe: "'",
    bracketleft: '[', bracketright: ']', space: 'Space', return: 'Enter',
    escape: 'Esc', backspace: 'Backspace', delete: 'Del', tab: 'Tab',
    up: '↑', down: '↓', left: '←', right: '→', page_up: 'PgUp', page_down: 'PgDn',
    prior: 'PgUp', next: 'PgDn', home: 'Home', end: 'End', print: 'Print',
};

/* Words a cheat-sheet key cap may be, beyond single characters and F-keys. */
const CAP_WORDS = new Set(['super', 'ctrl', 'shift', 'alt', 'meta', 'tab', 'esc',
    'enter', 'space', 'backspace', 'del', 'delete', 'home', 'end', 'pgup', 'pgdn',
    'insert', 'print', 'up', 'down', 'left', 'right']);

/* '<Super><Shift>Page_Up' → ['Super', 'Shift', 'PgUp'] */
export function accelToKeys(accel) {
    const keys = [];
    const rest = accel.replace(/<([^>]+)>/g, (_m, mod) => {
        keys.push(MODIFIERS[mod.toLowerCase()] ?? mod);
        return '';
    });
    if (rest) {
        const low = rest.toLowerCase();
        if (low.startsWith('kp_'))
            return null; // keypad duplicates add nothing to a look-up list
        keys.push(KEY_NAMES[low] ?? (rest.length === 1 ? rest.toUpperCase() : rest));
    }
    return keys;
}

/* 'Keybinding to toggle the quick settings menu' → 'Toggle the quick settings menu' */
function tidySummary(summary, fallback) {
    let s = (summary || fallback).replace(/^(Keybinding|Shortcut) to /i, '').trim();
    return s.charAt(0).toUpperCase() + s.slice(1);
}

function lookupSchema(id) {
    return Gio.SettingsSchemaSource.get_default()?.lookup(id, true) ?? null;
}

/* Every entry: { label, keys: [[cap, …], …] } — one inner list per binding,
 * since GNOME allows several accelerators for one action. */
export function readMyShortcuts() {
    const out = [];

    if (lookupSchema(CUSTOM_LIST_SCHEMA) && lookupSchema(CUSTOM_SCHEMA)) {
        const paths = new Gio.Settings({schema_id: CUSTOM_LIST_SCHEMA})
            .get_strv('custom-keybindings');
        for (const path of paths) {
            const s = Gio.Settings.new_with_path(CUSTOM_SCHEMA, path);
            const keys = accelToKeys(s.get_string('binding'));
            if (keys?.length)
                out.push({label: s.get_string('name') || s.get_string('command'), keys: [keys]});
        }
    }

    for (const id of BUILTIN_SCHEMAS) {
        const schema = lookupSchema(id);
        if (!schema)
            continue;
        const settings = new Gio.Settings({settings_schema: schema});
        for (const name of schema.list_keys()) {
            const key = schema.get_key(name);
            if (key.get_value_type().dup_string() !== 'as')
                continue; // bindings are string lists; skip flags, volumes etc.
            if (id === CUSTOM_LIST_SCHEMA && name === 'custom-keybindings')
                continue; // a list of paths, read above
            if (!settings.get_user_value(name))
                continue;
            const keys = settings.get_strv(name).map(accelToKeys).filter(k => k?.length);
            if (keys.length)
                out.push({label: tidySummary(key.get_summary(), name), keys});
        }
    }
    return out;
}

const SEPARATORS = [' — ', ' – ', ' - '];

/* Is `left` a key combo ('Ctrl+Shift+P', 'F2', 'Alt+↑/↓') rather than a command? */
function asKeyCaps(left) {
    if (/\s/.test(left))
        return null;
    const caps = left === '+' ? ['+'] : left.split('+');
    const ok = caps.every(c => c.length === 1 || /^F\d{1,2}$/i.test(c) ||
        CAP_WORDS.has(c.toLowerCase()) || /^[↑↓←→](\/[↑↓←→])?$/.test(c));
    return ok ? caps : null;
}

/* Parse one sheet's text. Returns { title, app, items, problems }, where each
 * item is { label, keys: [[cap, …]] } or { label, code: '…' }. */
export function parseSheet(text, fallbackTitle) {
    const sheet = {title: fallbackTitle, app: null, items: [], problems: []};
    text.split('\n').forEach((raw, i) => {
        const line = raw.trim();
        if (!line)
            return;
        if (line.startsWith('# ')) {
            sheet.title = line.slice(2).trim();
            return;
        }
        const app = line.match(/^app:\s*(\S+)$/i);
        if (app) {
            sheet.app = app[1];
            return;
        }
        const sep = SEPARATORS.find(s => line.includes(s));
        if (!sep) {
            sheet.problems.push(`line ${i + 1}: no " — " separator`);
            return;
        }
        const at = line.indexOf(sep);
        const left = line.slice(0, at).trim().replace(/^`(.*)`$/, '$1');
        const label = line.slice(at + sep.length).trim();
        if (!left || !label) {
            sheet.problems.push(`line ${i + 1}: empty side`);
            return;
        }
        const caps = asKeyCaps(left);
        sheet.items.push(caps ? {label, keys: [caps]} : {label, code: left});
    });
    return sheet;
}

/* Read every `*.md` in `dirPath`, sorted by title. A missing folder is an
 * empty list; an unreadable file becomes a sheet with only a problem. */
export async function readSheets(dirPath) {
    const dir = Gio.File.new_for_path(dirPath);
    let names = [];
    try {
        const en = await dir.enumerate_children_async('standard::name',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null);
        for (;;) {
            const infos = await en.next_files_async(50, GLib.PRIORITY_DEFAULT, null);
            if (!infos.length)
                break;
            names.push(...infos.map(i => i.get_name()).filter(n => n.endsWith('.md')));
        }
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            return [];
        throw e;
    }

    const sheets = await Promise.all(names.map(async name => {
        const fallback = name.replace(/\.md$/, '');
        try {
            const [bytes] = await dir.get_child(name).load_contents_async(null);
            const sheet = parseSheet(new TextDecoder().decode(bytes), fallback);
            return {...sheet, file: name};
        } catch (e) {
            return {title: fallback, app: null, items: [], problems: [`${e.message}`], file: name};
        }
    }));
    return sheets.sort((a, b) => a.title.localeCompare(b.title));
}

/* The sheet for the focused app, or null. */
export function sheetForApp(sheets, appId) {
    return appId ? sheets.find(s => s.app === appId) ?? null : null;
}
