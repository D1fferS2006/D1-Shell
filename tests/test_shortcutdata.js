import GLib from 'gi://GLib';
import {accelToKeys, parseSheet, readMyShortcuts, readSheets, sheetForApp}
    from '../d1-shell@d1ffers/shortcutdata.js';

const EXT = GLib.canonicalize_filename('../d1-shell@d1ffers', GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));
let pass = 0, fail = 0;
const eq = (name, got, want) => {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) pass++; else { fail++; print(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};

// accelerators
eq('super q', accelToKeys('<Super>q'), ['Super', 'Q']);
eq('slash', accelToKeys('<Super>slash'), ['Super', '/']);
eq('pgup', accelToKeys('<Super><Shift>Page_Up'), ['Super', 'Shift', 'PgUp']);
eq('primary', accelToKeys('<Primary><Alt>Delete'), ['Ctrl', 'Alt', 'Del']);
eq('keypad dropped', accelToKeys('<Super>KP_Prior'), null);
eq('bare key', accelToKeys('Print'), ['Print']);
eq('disabled', accelToKeys(''), []);

// parser
const s = parseSheet('# T\napp: x.desktop\n\nCtrl+P — Open\ngit add -p — Stage\ncd - — Back\n' +
    '!! - Repeat\nAlt+↑/↓ — Move\n`ls -la` — List\nnonsense line\nF2 — Rename\n+ — Plus', 'fb');
eq('title', s.title, 'T');
eq('app', s.app, 'x.desktop');
eq('items', s.items, [
    {label: 'Open', keys: [['Ctrl', 'P']]},
    {label: 'Stage', code: 'git add -p'},
    {label: 'Back', code: 'cd -'},
    {label: 'Repeat', code: '!!'},
    {label: 'Move', keys: [['Alt', '↑/↓']]},
    {label: 'List', code: 'ls -la'},
    {label: 'Rename', keys: [['F2']]},
    {label: 'Plus', keys: [['+']]},
]);
eq('problems', s.problems, ['line 10: no " — " separator']);
eq('fallback title', parseSheet('Ctrl+A — x', 'fb').title, 'fb');

// real settings
const mine = readMyShortcuts();
const byLabel = Object.fromEntries(mine.map(m => [m.label, m.keys]));
eq('terminal', byLabel['Terminal'], [['Super', 'T']]);
eq('claude', byLabel['Claude Code in the hub'], [['Super', 'K']]);
eq('d1-ai', byLabel['D1-AI'], [['Super', 'Z']]);
eq('settings', byLabel['Settings'], [['Super', 'I']]);
eq('close', byLabel['Close window'], [['Super', 'Q']]);
eq('show desktop', byLabel['Hide all normal windows'], [['Super', 'D']]);
eq('nothing default', mine.length, 6);
print('MY SHORTCUTS:'); mine.forEach(m => print(`  ${m.label}: ${m.keys.map(k => k.join('+')).join(', ')}`));

// real sheets
const loop = new GLib.MainLoop(null, false);
(async () => {
    const sheets = await readSheets(`${EXT}/cheat-sheets`);
    eq('titles', sheets.map(x => x.title), ['bash', 'git', 'VS Code']);
    eq('no problems', sheets.flatMap(x => x.problems), []);
    eq('vscode app', sheetForApp(sheets, 'com.microsoft.VSCode.desktop')?.file, 'vscode.md');
    eq('no sheet', sheetForApp(sheets, 'org.gnome.Ptyxis.desktop'), null);
    eq('no app', sheetForApp(sheets, null), null);
    eq('missing dir', await readSheets(`${EXT}/no-such-dir`), []);
    for (const x of sheets)
        print(`${x.file}: ${x.items.length} items, ${x.items.filter(i => i.keys).length} as keys, ` +
              `${x.items.filter(i => i.code).length} as code`);
})().catch(e => { fail++; print(`THROW ${e}\n${e.stack}`); }).finally(() => loop.quit());
loop.run();
print(`${pass} passed, ${fail} failed`);
