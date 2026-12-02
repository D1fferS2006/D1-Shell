import GLib from 'gi://GLib';
import {ShortcutsPanel, buildTopics, suggestedSheetName} from './panel.js';
import {tracker, fakeApp, manager, activities, uiGroup, sessionMode} from './stubs.js';

const EXT = GLib.canonicalize_filename('../d1-shell@d1ffers', GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]));
let pass = 0, fail = 0;
const eq = (name, got, want) => {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) pass++; else { fail++; print(`FAIL ${name}\n  got  ${g}\n  want ${w}`); }
};
const tick = () => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => { r(); return false; }));

/* What the panel is showing, read back from the fake widgets. */
const titles = p => p._side.children.map(b => b.children[0].children.map(l => l.text).join('|'));
const checked = p => p._side.children.filter(b => b.pseudo.has('checked')).map(b => b.children[0].children[0].text);
const rows = p => p._rows.children.map(r => r.children.length === 2
    ? `${r.children[0].text} = ${r.children[1].children.map(c => c.text).join(' ')}` : r.text);
const button = (p, title) => p._side.children.find(b => b.children[0].children[0].text === title);

// pure helpers
eq('suggest ptyxis', suggestedSheetName('org.gnome.Ptyxis.desktop'), 'ptyxis.md');
eq('suggest plain', suggestedSheetName('firefox.desktop'), 'firefox.md');
eq('suggest null', suggestedSheetName(null), 'app.md');
const sheets = [{file: 'a.md', title: 'A', app: 'x.desktop', items: []}, {file: 'b.md', title: 'B', app: null, items: []}];
eq('topics with app sheet', buildTopics([], sheets, {id: 'x.desktop', name: 'X'}).map(t => t.id), ['mine', 'a.md', 'b.md']);
eq('topics missing sheet', buildTopics([], sheets, {id: 'y.desktop', name: 'Y'}).map(t => [t.id, t.missing ?? null]),
    [['mine', null], ['app:y.desktop', 'y.md'], ['a.md', null], ['b.md', null]]);
eq('topics no focus', buildTopics([], sheets, null).map(t => t.id), ['mine', 'a.md', 'b.md']);

const loop = new GLib.MainLoop(null, false);
(async () => {
    // construction
    const p = new ShortcutsPanel(EXT);
    eq('source is the dots button', p.menu.sourceActor === activities, true);
    eq('arrow at left edge, top side', [p.menu.align, p.menu.side], [0, 'top']);
    eq('aims at the dots left edge', [p.menu.actor.posSource === activities, p.menu.actor.arrowAlign, p.menu.actor.sourceAlign], [true, 0, 0]);
    eq('registered with panel manager', manager.menus.includes(p.menu), true);
    eq('layout straight in menu box, no menu items', [p.menu.box.children.length, p.menu.items.length, p.menu.box.children[0].classes.has('d1sc-root')], [1, 0, true]);
    eq('no footer', p._foot ?? null, null);
    eq('actor in uiGroup, hidden', [uiGroup.children.includes(p.menu.actor), p.menu.actor.visible], [true, false]);

    // open with VS Code focused
    tracker.focus_app = fakeApp('com.microsoft.VSCode.desktop', 'Visual Studio Code');
    p.open();
    eq('animation flag', p.menu.anim.at(-1), 3);
    eq('before sheets load: mine only', titles(p), ['My shortcuts']);
    eq('mine rows at once', rows(p).length, 6);
    await tick();
    eq('topics with vscode', titles(p), ['My shortcuts', 'VS Code|focused now', 'bash', 'git']);
    eq('opens on vscode', checked(p), ['VS Code']);
    eq('vscode rows', rows(p).length, 16);
    eq('first vscode row', rows(p)[0], 'Open file by name = Ctrl P');
    eq('scroll reset', p._scroll.vadjustment.value, 0);
    eq('fixed widths from code', [p.menu.box.children[0].width, p._side.width, p._side.x_expand], [600, 150, false]);
    eq('height capped at 420', p._scroll.height, 420);

    // click topics
    button(p, 'git').click();
    eq('git checked only', checked(p), ['git']);
    eq('height follows content', p._scroll.height, 360);
    eq('topic text left-aligned', p._side.children[0].children[0].x_align, 'start');
    eq('git row is code', rows(p)[0], 'Short status = git status -s');
    button(p, 'My shortcuts').click();
    eq('mine rows', rows(p), ['Terminal = Super T', 'Settings = Super I', 'Claude Code in the hub = Super K',
        'D1-AI = Super Z', 'Close window = Super Q', 'Hide all normal windows = Super D']);
    p.close();

    // terminal focused: empty state
    tracker.focus_app = fakeApp('org.gnome.Ptyxis.desktop', 'Terminal');
    p.open(); await tick();
    eq('topics with terminal', titles(p), ['My shortcuts', 'Terminal|focused now', 'bash', 'git', 'VS Code']);
    eq('opens on mine when no sheet', checked(p), ['My shortcuts']);
    button(p, 'Terminal').click();
    eq('empty state', rows(p), ['No sheet for this app yet.\nAdd cheat-sheets/ptyxis.md to fill this in.']);
    p.close();

    // nothing focused
    tracker.focus_app = null;
    p.open(); await tick();
    eq('topics no focus', titles(p), ['My shortcuts', 'bash', 'git', 'VS Code']);
    eq('opens on mine', checked(p), ['My shortcuts']);

    // several bindings for one action render with "or"
    eq('or between combos', p._row({label: 'X', keys: [['Super', 'Tab'], ['Alt', 'Tab']]})
        .children[1].children.map(c => c.text), ['Super', 'Tab', 'or', 'Alt', 'Tab']);

    // lock closes it
    sessionMode.currentMode = 'unlock-dialog';
    sessionMode.emit('updated');
    eq('lock closes', p.isOpen, false);
    sessionMode.currentMode = 'user';

    // a stale read after a newer opening is ignored
    tracker.focus_app = fakeApp('com.microsoft.VSCode.desktop', 'VS Code');
    p.open();
    tracker.focus_app = null;
    p.close(); p.open();
    await tick();
    eq('newest opening wins', titles(p), ['My shortcuts', 'bash', 'git', 'VS Code']);

    // destroy mid-read: no throw, everything released
    p.open();
    const menu = p.menu;
    p.destroy();
    await tick();
    eq('menu destroyed', [menu.destroyed, menu.actor.destroyed], [true, true]);
    eq('removed from manager', manager.menus.includes(menu), false);
    eq('session handler gone', sessionMode.handlerCount, 0);
    eq('open handler gone', menu.handlerCount, 0);
    eq('menu cleared', p.menu, null);
    p.destroy(); // twice must be safe
    pass++;
})().catch(e => { fail++; print(`THROW ${e}\n${e.stack}`); }).finally(() => loop.quit());
loop.run();
print(`${pass} passed, ${fail} failed`);
