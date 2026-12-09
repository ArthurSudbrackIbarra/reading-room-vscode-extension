// The VS Code side of the folder copy of the annotations (src/preview/FolderSync.ts) against a
// stand-in for the `vscode` module, with real stores and real folders: when the reader is asked,
// what each answer does, and that nothing is written into a folder before they said so.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Shown {
  kind: 'info' | 'warning' | 'error';
  message: string;
  modal: boolean;
  detail?: string;
  items: string[];
}

const fake = vi.hoisted(() => ({
  folders: [] as string[],
  trusted: true,
  config: {} as Record<string, unknown>,
  shown: [] as Shown[],
  /** Answers to messages and quick picks: the first whose text is part of the message (or title) is used once. */
  answers: [] as [string, string][],
  picks: [] as { title: string; items: { label: string }[] }[],
  watchers: [] as { base: string; fire(path: string): void }[],
}));

vi.mock('vscode', async () => {
  const { resolve, join: joinPath, sep } = await import('node:path');
  const { pathToFileURL, fileURLToPath } = await import('node:url');
  class Uri {
    private constructor(
      readonly scheme: string,
      readonly fsPath: string,
      readonly path: string,
    ) {}
    static file(path: string): Uri {
      const fsPath = resolve(path);
      return new Uri('file', fsPath, `/${fsPath.split(sep).join('/')}`);
    }
    static parse(text: string): Uri {
      return text.startsWith('file:') ? Uri.file(fileURLToPath(text)) : new Uri(text.split(':')[0], '', text);
    }
    static joinPath(base: Uri, ...parts: string[]): Uri {
      return Uri.file(joinPath(base.fsPath, ...parts));
    }
    toString(): string {
      return this.scheme === 'file' ? pathToFileURL(this.fsPath).href : this.path;
    }
  }
  const inside = (dir: string, path: string) =>
    resolve(path)
      .toLowerCase()
      .startsWith(`${resolve(dir).toLowerCase()}${sep}`);
  const event = () => () => ({ dispose: () => undefined });
  const answer = (text: string): string | undefined => {
    const at = fake.answers.findIndex(([part]) => text.includes(part));
    return at < 0 ? undefined : fake.answers.splice(at, 1)[0][1];
  };
  const show =
    (kind: Shown['kind']) =>
    (message: string, ...rest: unknown[]) => {
      const options = typeof rest[0] === 'object' && rest[0] !== null ? (rest.shift() as { modal?: boolean; detail?: string }) : {};
      const items = rest as string[];
      fake.shown.push({ kind, message, modal: options.modal === true, detail: options.detail, items });
      const reply = answer(message);
      return Promise.resolve(reply !== undefined && items.includes(reply) ? reply : undefined);
    };
  return {
    Uri,
    RelativePattern: class {
      constructor(
        readonly baseUri: Uri,
        readonly pattern: string,
      ) {}
    },
    ProgressLocation: { Notification: 15 },
    workspace: {
      get isTrusted() {
        return fake.trusted;
      },
      get workspaceFolders() {
        return fake.folders.map((f, index) => ({ uri: Uri.file(f), name: f, index }));
      },
      getWorkspaceFolder: (uri: Uri) => {
        const roots = fake.folders.filter((f) => inside(f, uri.fsPath)).sort((a, b) => b.length - a.length);
        return roots.length > 0 ? { uri: Uri.file(roots[0]), name: roots[0], index: 0 } : undefined;
      },
      getConfiguration: () => ({ get: (name: string) => fake.config[name] }),
      onDidGrantWorkspaceTrust: event(),
      onDidChangeWorkspaceFolders: event(),
      onDidChangeConfiguration: event(),
      onDidDeleteFiles: event(),
      createFileSystemWatcher: (pattern: { baseUri: Uri }) => {
        const listeners: ((uri: Uri) => void)[] = [];
        const on = (listener: (uri: Uri) => void) => {
          listeners.push(listener);
          return { dispose: () => undefined };
        };
        fake.watchers.push({ base: pattern.baseUri.fsPath, fire: (path) => listeners.slice(0, 1).forEach((l) => l(Uri.file(path))) });
        return { onDidCreate: on, onDidChange: on, onDidDelete: on, dispose: () => undefined };
      },
    },
    window: {
      showInformationMessage: show('info'),
      showWarningMessage: show('warning'),
      showErrorMessage: show('error'),
      showQuickPick: (items: { label: string }[], options: { title?: string; canPickMany?: boolean }) => {
        fake.picks.push({ title: options.title ?? '', items });
        const reply = answer(options.title ?? '');
        if (reply === undefined) return Promise.resolve(undefined);
        if (options.canPickMany) return Promise.resolve(reply === '*' ? items : items.filter((i) => i.label.includes(reply)));
        return Promise.resolve(items.find((i) => i.label.startsWith(reply)));
      },
      showTextDocument: () => Promise.resolve(undefined),
      withProgress: (_options: unknown, task: (progress: { report(): void }, token: { onCancellationRequested(): void }) => Promise<void>) =>
        task({ report: () => undefined }, { onCancellationRequested: () => undefined }),
    },
  };
});

import * as vscode from 'vscode';
import { FolderSync } from '../../src/preview/FolderSync';
import type { PreviewPanel } from '../../src/preview/PreviewPanel';
import { sidecarPathOf } from '../../src/portable/paths';
import { GlossaryStore } from '../../src/store/GlossaryStore';
import { HighlightStore, type DocumentRef } from '../../src/store/HighlightStore';
import type { Highlight } from '../../src/shared/types';
import { makeHighlight } from './helpers';

let tmp: string;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const AT = '2026-12-01T10:00:00.000Z';
const hl = (id: string, exact: string): Highlight => ({ ...makeHighlight(exact, 'before ', ' after'), id, createdAt: AT, updatedAt: AT });

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'reading-room-sync-'));
  fake.folders = [];
  fake.trusted = true;
  fake.config = {};
  fake.shown = [];
  fake.answers = [];
  fake.picks = [];
  fake.watchers = [];
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function makeRoot(name: string): string {
  const root = join(tmp, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'notes.md'), '# notes\n');
  return root;
}

/** One reader's VS Code: stores, global state, the folder sync, and viewers that only count what they are told. */
function reader(name: string) {
  const storage = join(tmp, `storage-${name}`);
  const dir = join(storage, 'highlights');
  const state = new Map<string, unknown>();
  const panels = new Map<string, { uri: vscode.Uri; isDisposed: boolean; menus: { available: boolean; kept: boolean }[]; reloads: number }>();
  const made: { sync?: FolderSync } = {};
  const store = new HighlightStore({ dir, coalesceMs: 5, onFilesChanged: (k) => made.sync?.changed(k) });
  const glossary = new GlossaryStore({ dir, keyOf: (r) => store.keyOf(r), coalesceMs: 5, onFilesChanged: (k) => made.sync?.changed(k) });
  const context = {
    globalStorageUri: vscode.Uri.file(storage),
    globalState: { get: (key: string) => state.get(key), update: (key: string, value: unknown) => Promise.resolve(void state.set(key, value)) },
  } as unknown as vscode.ExtensionContext;
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as unknown as vscode.LogOutputChannel;
  const viewers = {
    panelFor: (uri: vscode.Uri) => panels.get(uri.toString()) as unknown as PreviewPanel | undefined,
    openPanels: () => [...panels.values()] as unknown as PreviewPanel[],
    current: () => [...panels.values()][0] as unknown as PreviewPanel | undefined,
  };
  const folders = new FolderSync(context, log, store, glossary, () => viewers);
  made.sync = folders;
  const ref = (path: string): DocumentRef => {
    const uri = vscode.Uri.file(path);
    return { uri: uri.toString(), scheme: 'file', fsPath: uri.fsPath };
  };
  return {
    folders,
    store,
    glossary,
    state,
    ref,
    /** Opens a viewer on a document, as PreviewPanel.onReady does. */
    async open(path: string) {
      const uri = vscode.Uri.file(path);
      const panel = {
        uri,
        isDisposed: false,
        menus: [] as { available: boolean; kept: boolean }[],
        reloads: 0,
        setFolderMenu(menu: { available: boolean; kept: boolean }) {
          this.menus.push(menu);
        },
        reloadHighlights() {
          this.reloads++;
          return Promise.resolve();
        },
      };
      panels.set(uri.toString(), panel);
      await folders.beforeOpen(panel as unknown as PreviewPanel);
      return panel;
    },
    async ids(path: string): Promise<string[]> {
      return (await store.get(ref(path))).highlights.map((h) => h.id).sort();
    },
    async addHighlight(path: string, h: Highlight) {
      await store.update(ref(path), (r) => void r.highlights.push(structuredClone(h)));
      await store.flush();
    },
    async settle(ms = 700) {
      await sleep(ms);
      await store.flush();
      await glossary.flush();
      await folders.flush();
    },
    dispose() {
      folders.dispose();
    },
  };
}

const messages = (part: string) => fake.shown.filter((s) => s.message.includes(part));
const sidecarOf = (root: string) => sidecarPathOf(root, 'notes.md');
const sidecarIds = (root: string) =>
  readFileSync(sidecarOf(root), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string; id?: string })
    .filter((l) => l.type === 'highlight')
    .map((l) => l.id)
    .sort();

describe('a folder without .reading-room', () => {
  it('is never written to until the reader confirms; then it gets the annotations', async () => {
    const root = makeRoot('notes');
    fake.folders = [root];
    const a = reader('a');
    const doc = join(root, 'notes.md');
    const panel = await a.open(doc);
    expect(await a.folders.menuFor(panel.uri)).toEqual({ available: true, kept: false });
    await a.addHighlight(doc, hl('one', 'first'));
    await a.settle();
    expect(existsSync(join(root, '.reading-room'))).toBe(false);
    expect(fake.shown).toEqual([]);

    // The reader closes the question: nothing is made.
    await a.folders.keepInFolder();
    const asked = messages('Keep Reading Room annotations in "notes"?');
    expect(asked).toHaveLength(1);
    expect(asked[0].modal).toBe(true);
    expect(asked[0].detail).toContain('Anyone who gets the folder (a clone, a zip file) can read and change them.');
    expect(asked[0].items).toEqual(['Keep in This Folder']);
    expect(existsSync(join(root, '.reading-room'))).toBe(false);

    fake.answers.push(['Keep Reading Room annotations in', 'Keep in This Folder']);
    await a.folders.keepInFolder();
    await a.settle();
    expect(existsSync(join(root, '.reading-room', 'config.json'))).toBe(true);
    expect(sidecarIds(root)).toEqual(['one']);
    expect(readFileSync(sidecarOf(root), 'utf8')).not.toContain(tmp);
    expect(await a.folders.menuFor(panel.uri)).toEqual({ available: true, kept: true });
    expect(panel.menus.at(-1)).toEqual({ available: true, kept: true });

    // From then on a change follows by itself.
    await a.addHighlight(doc, hl('two', 'second'));
    await a.settle();
    expect(sidecarIds(root)).toEqual(['one', 'two']);

    // Asked again: only told that it is already so.
    await a.folders.keepInFolder();
    expect(messages('already keeps your annotations')).toHaveLength(1);
    a.dispose();
  });

  it('does nothing when the feature is off or the folder is not trusted', async () => {
    const root = makeRoot('notes');
    fake.folders = [root];
    const a = reader('a');
    const doc = join(root, 'notes.md');
    fake.config['folderAnnotations.enabled'] = false;
    const panel = await a.open(doc);
    expect(await a.folders.menuFor(panel.uri)).toEqual({ available: false, kept: false });
    fake.answers.push(['Keep Reading Room annotations in', 'Keep in This Folder']);
    await a.folders.keepInFolder();
    expect(messages('turned off')).toHaveLength(1);
    expect(existsSync(join(root, '.reading-room'))).toBe(false);

    fake.config = {};
    fake.trusted = false;
    expect(await a.folders.menuFor(panel.uri)).toEqual({ available: false, kept: false });
    await a.folders.keepInFolder();
    expect(messages('only when the folder is trusted')).toHaveLength(1);
    expect(existsSync(join(root, '.reading-room'))).toBe(false);
    a.dispose();
  });
});

describe('a folder that comes with .reading-room (a clone, a zip file)', () => {
  /** A folder whose author kept one highlight in it, copied to another place for another reader. */
  async function cloned(): Promise<string> {
    const origin = makeRoot('origin');
    fake.folders = [origin];
    const author = reader('author');
    await author.addHighlight(join(origin, 'notes.md'), hl('theirs', 'from the author'));
    fake.answers.push(['Keep Reading Room annotations in', 'Keep in This Folder']);
    await author.folders.keepInFolder();
    await author.settle();
    author.dispose();
    const clone = join(tmp, 'clone');
    cpSync(origin, clone, { recursive: true });
    fake.shown = [];
    fake.folders = [clone];
    return clone;
  }

  it('shows its annotations at once, says so once, and asks before saving the reader`s own', async () => {
    const clone = await cloned();
    const before = readFileSync(sidecarOf(clone), 'utf8');
    const b = reader('b');
    const doc = join(clone, 'notes.md');
    const panel = await b.open(doc);
    expect(await b.ids(doc)).toEqual(['theirs']);
    expect(await b.folders.menuFor(panel.uri)).toEqual({ available: true, kept: false });
    expect(messages('Reading Room shows the annotations kept in this folder (.reading-room).')).toHaveLength(1);
    expect(messages('Save yours there too?')).toHaveLength(0);

    // The reader annotates: asked once, and nothing is written while the question is open or after "private".
    fake.answers.push(['Save yours there too?', 'Keep Mine Private']);
    await b.addHighlight(doc, hl('mine', 'my own note'));
    await b.settle();
    const question = messages('Save yours there too?');
    expect(question).toHaveLength(1);
    expect(question[0].modal).toBe(false);
    expect(question[0].items).toEqual(['Save in This Folder', 'Keep Mine Private']);
    expect(readFileSync(sidecarOf(clone), 'utf8')).toBe(before);
    await b.addHighlight(doc, hl('mine2', 'another note'));
    await b.settle();
    expect(messages('Save yours there too?')).toHaveLength(1);
    expect(readFileSync(sidecarOf(clone), 'utf8')).toBe(before);
    expect(await b.ids(doc)).toEqual(['mine', 'mine2', 'theirs']);

    // Later the reader turns it on from the menu: a second confirmation, then theirs are saved too.
    fake.answers.push(['Save your Reading Room annotations in', 'Save Mine in This Folder']);
    await b.folders.toggle(panel as unknown as PreviewPanel);
    await b.settle();
    expect(sidecarIds(clone)).toEqual(['mine', 'mine2', 'theirs']);
    expect(panel.menus.at(-1)).toEqual({ available: true, kept: true });
    b.dispose();
  });

  it('saves the reader`s own when they answer "Save in This Folder"; an unanswered question is not asked twice in a session', async () => {
    const clone = await cloned();
    const before = readFileSync(sidecarOf(clone), 'utf8');
    const b = reader('b');
    const doc = join(clone, 'notes.md');
    await b.open(doc);
    await b.addHighlight(doc, hl('mine', 'my own note'));
    await b.settle();
    await b.addHighlight(doc, hl('mine2', 'another note'));
    await b.settle();
    expect(messages('Save yours there too?')).toHaveLength(1);
    expect(readFileSync(sidecarOf(clone), 'utf8')).toBe(before);
    b.dispose();

    // The next session asks again.
    fake.shown = [];
    const again = reader('b');
    await again.open(doc);
    fake.answers.push(['Save yours there too?', 'Save in This Folder']);
    await again.addHighlight(doc, hl('mine3', 'a third note'));
    await again.settle(1200);
    expect(messages('Save yours there too?')).toHaveLength(1);
    expect(sidecarIds(clone)).toEqual(['mine', 'mine2', 'mine3', 'theirs']);
    again.dispose();
  });
});

describe('the folder changes under an open viewer (a pull, a checkout)', () => {
  it('brings new annotations in, takes lost ones away with one message, and puts them back on Restore', async () => {
    const root = makeRoot('notes');
    fake.folders = [root];
    const a = reader('a');
    const doc = join(root, 'notes.md');
    await a.addHighlight(doc, hl('one', 'first'));
    await a.addHighlight(doc, hl('two', 'second'));
    fake.answers.push(['Keep Reading Room annotations in', 'Keep in This Folder']);
    await a.folders.keepInFolder();
    const panel = await a.open(doc);
    a.folders.start();
    await a.settle();
    const whole = readFileSync(sidecarOf(root), 'utf8');
    const watcher = fake.watchers.find((w) => w.base === vscode.Uri.file(root).fsPath);
    expect(watcher).toBeDefined();

    // Someone else's annotation arrives.
    const extra = whole.split('\n')[1].replace('"id":"one"', '"id":"zzz"');
    writeFileSync(sidecarOf(root), `${whole}${extra}\n`);
    watcher?.fire(sidecarOf(root));
    await a.settle(900);
    expect(await a.ids(doc)).toEqual(['one', 'two', 'zzz']);
    expect(panel.reloads).toBe(1);

    // A pull where "two" was deleted.
    const lines = readFileSync(sidecarOf(root), 'utf8').split('\n');
    writeFileSync(sidecarOf(root), lines.filter((l) => !l.includes('"id":"two"')).join('\n'));
    fake.answers.push(["because the folder's copy no longer has them", 'Restore']);
    watcher?.fire(sidecarOf(root));
    await a.settle(1300);
    expect(await a.ids(doc)).toEqual(['one', 'zzz']);
    await sleep(1800);
    const told = messages("because the folder's copy no longer has them");
    expect(told).toHaveLength(1);
    expect(told[0].message).toBe("Reading Room removed 1 annotation of notes.md because the folder's copy no longer has them.");
    expect(told[0].items).toEqual(['Restore']);
    await a.settle(900);
    expect(await a.ids(doc)).toEqual(['one', 'two', 'zzz']);
    expect(sidecarIds(root)).toEqual(['one', 'two', 'zzz']);
    expect(panel.reloads).toBeGreaterThanOrEqual(3);
    a.dispose();
  });

  it('a .reading-room that goes away deletes nothing, and coming back it is followed again', async () => {
    const root = makeRoot('notes');
    fake.folders = [root];
    const a = reader('a');
    const doc = join(root, 'notes.md');
    await a.addHighlight(doc, hl('one', 'first'));
    fake.answers.push(['Keep Reading Room annotations in', 'Keep in This Folder']);
    await a.folders.keepInFolder();
    const panel = await a.open(doc);
    a.folders.start();
    await a.settle();
    const kept = join(tmp, 'kept');
    cpSync(join(root, '.reading-room'), kept, { recursive: true });
    const watcher = fake.watchers.find((w) => w.base === vscode.Uri.file(root).fsPath);

    rmSync(join(root, '.reading-room'), { recursive: true, force: true });
    watcher?.fire(sidecarOf(root));
    watcher?.fire(join(root, '.reading-room'));
    await a.settle(1500);
    expect(await a.ids(doc)).toEqual(['one']);
    expect(messages('removed')).toHaveLength(0);
    expect(panel.menus.at(-1)).toEqual({ available: true, kept: false });

    cpSync(kept, join(root, '.reading-room'), { recursive: true });
    watcher?.fire(join(root, '.reading-room'));
    await a.settle(900);
    expect(panel.menus.at(-1)).toEqual({ available: true, kept: true });
    await a.addHighlight(doc, hl('two', 'second'));
    await a.settle();
    expect(sidecarIds(root)).toEqual(['one', 'two']);
    a.dispose();
  });
});

describe('stopping', () => {
  it('"private" leaves the folder as it is; deleting it asks first and keeps the annotations here', async () => {
    const root = makeRoot('notes');
    fake.folders = [root];
    const a = reader('a');
    const doc = join(root, 'notes.md');
    await a.addHighlight(doc, hl('one', 'first'));
    fake.answers.push(['Keep Reading Room annotations in', 'Keep in This Folder']);
    await a.folders.keepInFolder();
    const panel = await a.open(doc);
    await a.settle();
    const before = readFileSync(sidecarOf(root), 'utf8');

    fake.answers.push(['Stop keeping your annotations in', 'Keep mine private']);
    await a.folders.toggle(panel as unknown as PreviewPanel);
    expect(fake.picks.at(-1)?.items.map((i) => i.label)).toEqual(['Keep mine private from now on', 'Delete the .reading-room folder…']);
    expect(panel.menus.at(-1)).toEqual({ available: true, kept: false });
    await a.addHighlight(doc, hl('two', 'second'));
    await a.settle();
    expect(readFileSync(sidecarOf(root), 'utf8')).toBe(before);

    // Deleting: closing the confirmation keeps the folder.
    fake.answers.push(['Stop keeping your annotations in', 'Delete the .reading-room folder']);
    await a.folders.stopKeepingInFolder();
    const confirm = messages('Delete the .reading-room folder of "notes"?');
    expect(confirm).toHaveLength(1);
    expect(confirm[0].modal).toBe(true);
    expect(existsSync(join(root, '.reading-room'))).toBe(true);

    fake.answers.push(['Stop keeping your annotations in', 'Delete the .reading-room folder'], ['Delete the .reading-room folder of', 'Delete']);
    await a.folders.stopKeepingInFolder();
    await a.settle();
    expect(existsSync(join(root, '.reading-room'))).toBe(false);
    expect(existsSync(doc)).toBe(true);
    expect(await a.ids(doc)).toEqual(['one', 'two']);
    expect(await a.folders.menuFor(panel.uri)).toEqual({ available: true, kept: false });
    a.dispose();
  });
});
