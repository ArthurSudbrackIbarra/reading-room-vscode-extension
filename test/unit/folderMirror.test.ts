// The folder copy of the annotations (`<root>/.reading-room/`) with real stores on temp folders:
// what is exported, what is imported, how two machines meet in one folder, deletions and the
// safety net, renames and deletions inside VS Code, and the gate every workspace write goes through.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalJson, headerLine, parseSidecar, projectHighlight } from '../../src/portable/format';
import { isInside, sidecarPathOf } from '../../src/portable/paths';
import type { Drawing } from '../../src/shared/drawings';
import type { GlossaryTerm } from '../../src/shared/glossary';
import type { Highlight } from '../../src/shared/types';
import { FolderMirror, type FolderChoice } from '../../src/store/FolderMirror';
import { GlossaryStore } from '../../src/store/GlossaryStore';
import { HighlightStore, type DocumentRef } from '../../src/store/HighlightStore';
import { makeDrawing, makeHighlight, makeText } from './helpers';

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'reading-room-mirror-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const AT = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-02T10:00:00.000Z';
const term = (id: string, text: string, definition = `what ${text} means`, updatedAt = AT): GlossaryTerm => ({ id, term: text, definition, createdAt: AT, updatedAt });
const ref = (path: string): DocumentRef => ({ uri: pathToFileURL(path).href, scheme: 'file', fsPath: path });

/** A folder with documents, as a clone or a zip would have it. */
function makeRoot(name: string, docs: string[] = ['docs/a.md', 'b.md']): string {
  const root = join(tmp, name);
  for (const doc of docs) {
    mkdirSync(join(root, doc, '..'), { recursive: true });
    writeFileSync(join(root, doc), `# ${doc}\n`);
  }
  return root;
}

/** One reader on one computer: their stores, their choices, and the mirror code. */
function machine(name: string, root: string, options: { dir?: string; enabled?: () => boolean; settleMs?: number } = {}) {
  const storage = options.dir ?? join(tmp, `storage-${name}`);
  const dir = join(storage, 'highlights');
  const changes: string[] = [];
  const store = new HighlightStore({ dir, coalesceMs: 5, onFilesChanged: (k) => changes.push(k) });
  const glossary = new GlossaryStore({ dir, keyOf: (r) => store.keyOf(r), coalesceMs: 5, onFilesChanged: (k) => changes.push(k) });
  const choices = new Map<string, FolderChoice>();
  const mirror = new FolderMirror({
    store,
    glossary,
    stateDir: join(storage, 'portable'),
    choices: { get: (k) => choices.get(k), set: (k, v) => void (v ? choices.set(k, v) : choices.delete(k)) },
    rootOf: (p) => (isInside(root, p) ? root : undefined),
    enabled: options.enabled,
    // No waiting for a sidecar to settle, except in the tests of exactly that.
    settleMs: options.settleMs ?? 0,
  });
  const doc = (rel: string) => ref(join(root, rel));
  return {
    root,
    store,
    glossary,
    mirror,
    choices,
    changes,
    storage,
    doc,
    sidecar: (rel: string) => sidecarPathOf(root, rel),
    async share(): Promise<void> {
      if (!existsSync(join(root, '.reading-room', 'config.json'))) await mirror.createMirror(root);
      await mirror.setChoice(root, 'shared');
    },
    async add(rel: string, items: { highlights?: Highlight[]; drawings?: Drawing[]; terms?: GlossaryTerm[] }): Promise<void> {
      if (items.highlights || items.drawings) {
        await store.update(doc(rel), (r) => {
          r.highlights.push(...structuredClone(items.highlights ?? []));
          r.drawings.push(...structuredClone(items.drawings ?? []));
        });
      }
      if (items.terms) await glossary.applyFolder(doc(rel), items.terms, []);
    },
    async ids(rel: string): Promise<string[]> {
      const record = await store.get(doc(rel));
      const terms = await glossary.get(doc(rel));
      return [...record.highlights.map((h) => h.id), ...record.drawings.map((d) => d.id), ...terms.map((t) => t.id)].sort();
    },
    async settle(): Promise<void> {
      await store.flush();
      await glossary.flush();
      await mirror.flush();
    },
  };
}

const read = (path: string) => readFileSync(path, 'utf8');
const mtime = (path: string) => statSync(path).mtimeMs;
const old = (path: string) => utimesSync(path, new Date(2020, 0, 1), new Date(2020, 0, 1));

function hl(id: string, exact: string, extra: Partial<Highlight> = {}): Highlight {
  return { ...makeHighlight(exact, 'before ', ' after'), id, createdAt: AT, updatedAt: AT, ...extra };
}

describe('exporting', () => {
  it('(1) puts no path, uri, marker, view state or derived state in the folder', async () => {
    const root = makeRoot('notes');
    const a = machine('a', root);
    await a.share();
    const h = hl('h1', 'quick brown fox', { note: 'a note', state: { status: 'anchored', kind: 'exact', found: { hash: 'abc', v: 3, length: 9, start: 1, end: 2 } } });
    h.anchor = { exact: 'quick brown fox', prefix: 'before ', suffix: ' after' };
    const d = makeDrawing({ id: 'd1', anchorStates: [{ status: 'anchored' }] });
    await a.store.update(a.doc('docs/a.md'), (r) => {
      r.highlights.push(h);
      r.drawings.push(d);
      r.view.zoom = 1.5;
      r.marker = { pageIndex: 3, y: 0.5, createdAt: AT };
      r.pages = ['p1'];
    });
    await a.mirror.sync(a.doc('docs/a.md'));
    const text = read(a.sidecar('docs/a.md'));
    expect(text).toContain('"h1"');
    expect(text).toContain('"d1"');
    for (const needle of [
      tmp,
      tmp.replace(/\\/g, '/'),
      tmp.replace(/\\/g, '\\\\'),
      '"uri"',
      '"fsPath"',
      '"marker"',
      '"view"',
      '"zoom"',
      '"state"',
      '"anchorStates"',
      '"status"',
      '"pages"',
      'file:',
    ]) {
      expect(text, needle).not.toContain(needle);
    }
    expect(read(join(root, '.reading-room', 'config.json'))).toBe('{\n  "app": "reading-room",\n  "format": 1\n}\n');
    expect(read(join(root, '.reading-room', '.gitattributes'))).toContain('annotations/**/*.jsonl text eol=lf merge=union');
    expect(existsSync(join(root, '.reading-room', 'README.md'))).toBe(true);
    await a.settle();
  });

  it('(2) another machine with another path gets the same highlights, drawings, text boxes and terms', async () => {
    const a = machine('a', makeRoot('here'));
    await a.share();
    const h = hl('h1', 'quick brown fox', { note: 'Compare with 2019.', color: 'green' });
    h.anchor = { exact: 'quick brown fox', prefix: 'before ', suffix: ' after', fingerprint: { before: [1], after: [2] } };
    const ink = makeDrawing({
      id: 'ink',
      tool: 'pen',
      points: [
        [1, 2],
        [3, 4],
      ],
    });
    const box = makeText({
      id: 'box',
      text: 'Red and black',
      spans: [{ start: 0, end: 3, color: 'red' }],
      binding: { mode: 'text-pin', anchors: [{ exact: 'brown', prefix: '', suffix: '' }], ref: [[1, 2, 3, 4]], page: 0, pageSize: [595, 842], frame: [1, 0, 0, 1, 0, 0], for: AT },
    });
    await a.add('docs/a.md', { highlights: [h], drawings: [ink, box], terms: [term('t1', 'MLP', 'Multi-Layer Perceptron')] });
    await a.mirror.sync(a.doc('docs/a.md'));
    await a.settle();

    const thereRoot = makeRoot('elsewhere');
    cpSync(join(a.root, '.reading-room'), join(thereRoot, '.reading-room'), { recursive: true });
    const b = machine('b', thereRoot);
    const outcome = await b.mirror.sync(b.doc('docs/a.md'));
    expect(outcome.mode).toBe('undecided');
    expect(outcome.changedLocal).toBe(true);
    const record = await b.store.get(b.doc('docs/a.md'));
    expect(record.highlights).toHaveLength(1);
    expect(record.highlights[0].note).toBe('Compare with 2019.');
    expect(record.highlights[0].color).toBe('green');
    expect(record.highlights[0].anchor).toEqual(h.anchor);
    expect(record.highlights[0].state).toBeUndefined();
    expect(record.drawings.find((d) => d.id === 'ink')).toEqual(ink);
    expect(record.drawings.find((d) => d.id === 'box')).toEqual(box);
    expect(await b.glossary.get(b.doc('docs/a.md'))).toEqual([term('t1', 'MLP', 'Multi-Layer Perceptron')]);
    await b.settle();
  });
});

describe('two machines, one folder', () => {
  /** Two clones of one repository, both keeping their annotations in the folder. */
  async function twoClones() {
    const a = machine('a', makeRoot('clone-a'));
    const b = machine('b', makeRoot('clone-b'));
    await a.share();
    await b.share();
    return { a, b };
  }

  /** What git does to a pushed and pulled sidecar: the other side's file. */
  function pull(from: ReturnType<typeof machine>, to: ReturnType<typeof machine>, rel: string): void {
    if (existsSync(from.sidecar(rel))) {
      mkdirSync(join(to.sidecar(rel), '..'), { recursive: true });
      writeFileSync(to.sidecar(rel), read(from.sidecar(rel)));
    } else {
      rmSync(to.sidecar(rel), { force: true });
    }
  }

  it('(3) each adds one; a union of the two files (duplicates, two headers) brings both to the same set and the same file', async () => {
    const { a, b } = await twoClones();
    const shared = hl('s', 'shared text');
    await a.add('b.md', { highlights: [shared] });
    await a.mirror.sync(a.doc('b.md'));
    pull(a, b, 'b.md');
    await b.mirror.sync(b.doc('b.md'));
    // Apart: each adds one.
    await a.add('b.md', { highlights: [hl('ha', 'from a')] });
    await b.add('b.md', { highlights: [hl('hb', 'from b')] });
    await a.mirror.sync(a.doc('b.md'));
    await b.mirror.sync(b.doc('b.md'));
    // git's union merge: every line of both.
    const union = read(a.sidecar('b.md')) + read(b.sidecar('b.md'));
    writeFileSync(a.sidecar('b.md'), union);
    writeFileSync(b.sidecar('b.md'), union);
    await a.mirror.sync(a.doc('b.md'));
    await b.mirror.sync(b.doc('b.md'));
    expect(await a.ids('b.md')).toEqual(['ha', 'hb', 's']);
    expect(await b.ids('b.md')).toEqual(['ha', 'hb', 's']);
    expect(read(a.sidecar('b.md'))).toBe(read(b.sidecar('b.md')));
    expect(
      read(a.sidecar('b.md'))
        .split('\n')
        .filter((l) => l.includes('"reading-room"')),
    ).toHaveLength(1);
    await a.settle();
    await b.settle();
  });

  it('(4) one deletes, the other follows into the safety net; restoring brings it back and exports it again', async () => {
    const { a, b } = await twoClones();
    await a.add('b.md', { highlights: [hl('keep', 'keep me'), hl('gone', 'delete me', { note: 'my note' })] });
    await a.mirror.sync(a.doc('b.md'));
    pull(a, b, 'b.md');
    await b.mirror.sync(b.doc('b.md'));
    await a.store.update(a.doc('b.md'), (r) => {
      r.highlights = r.highlights.filter((h) => h.id !== 'gone');
    });
    await a.mirror.sync(a.doc('b.md'));
    pull(a, b, 'b.md');
    const outcome = await b.mirror.sync(b.doc('b.md'));
    expect(outcome.removed).toBe(1);
    expect(await b.ids('b.md')).toEqual(['keep']);
    const removed = await b.mirror.removedItems(b.doc('b.md'));
    expect(removed).toHaveLength(1);
    expect(removed[0].type).toBe('highlight');
    expect(removed[0].item.note).toBe('my note');
    expect(await b.mirror.restore(b.doc('b.md'), removed)).toBe(1);
    expect(await b.mirror.removedItems(b.doc('b.md'))).toEqual([]);
    await b.mirror.sync(b.doc('b.md'), 'local');
    expect(await b.ids('b.md')).toEqual(['gone', 'keep']);
    expect(read(b.sidecar('b.md'))).toContain('"gone"');
    pull(b, a, 'b.md');
    await a.mirror.sync(a.doc('b.md'));
    expect(await a.ids('b.md')).toEqual(['gone', 'keep']);
    await a.settle();
    await b.settle();
  });

  it('(5) one deletes, the other edits the same annotation: the edit survives on both', async () => {
    const { a, b } = await twoClones();
    await a.add('b.md', { highlights: [hl('x', 'contested')] });
    await a.mirror.sync(a.doc('b.md'));
    pull(a, b, 'b.md');
    await b.mirror.sync(b.doc('b.md'));
    await a.store.update(a.doc('b.md'), (r) => {
      r.highlights = [];
    });
    await b.store.update(b.doc('b.md'), (r) => {
      r.highlights[0] = { ...r.highlights[0], note: 'edited', updatedAt: LATER };
    });
    await a.mirror.sync(a.doc('b.md'));
    // B pulls A's deletion before its edit reached the folder: its edit stays and goes back up.
    pull(a, b, 'b.md');
    await b.mirror.sync(b.doc('b.md'));
    expect((await b.store.get(b.doc('b.md'))).highlights[0]?.note).toBe('edited');
    pull(b, a, 'b.md');
    await a.mirror.sync(a.doc('b.md'));
    expect((await a.store.get(a.doc('b.md'))).highlights[0]?.note).toBe('edited');
    await a.settle();
    await b.settle();
  });

  it('(6) both edit the same annotation: the newer wins on both; with equal stamps the same one wins on both', async () => {
    for (const [stampA, stampB] of [
      ['2026-12-05T00:00:00.000Z', '2026-12-06T00:00:00.000Z'],
      ['2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'],
    ]) {
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(tmp, { recursive: true });
      const { a, b } = await twoClones();
      await a.add('b.md', { highlights: [hl('x', 'both')] });
      await a.mirror.sync(a.doc('b.md'));
      pull(a, b, 'b.md');
      await b.mirror.sync(b.doc('b.md'));
      await a.store.update(a.doc('b.md'), (r) => {
        r.highlights[0] = { ...r.highlights[0], color: 'pink', updatedAt: stampA };
      });
      await b.store.update(b.doc('b.md'), (r) => {
        r.highlights[0] = { ...r.highlights[0], color: 'blue', updatedAt: stampB };
      });
      // Each writes its own version on its branch; then both read the other's (a union of both files).
      await a.mirror.sync(a.doc('b.md'));
      await b.mirror.sync(b.doc('b.md'));
      const union = read(a.sidecar('b.md')) + read(b.sidecar('b.md'));
      writeFileSync(a.sidecar('b.md'), union);
      writeFileSync(b.sidecar('b.md'), union);
      await a.mirror.sync(a.doc('b.md'));
      await b.mirror.sync(b.doc('b.md'));
      const colorA = (await a.store.get(a.doc('b.md'))).highlights[0].color;
      const colorB = (await b.store.get(b.doc('b.md'))).highlights[0].color;
      expect(colorA).toBe(colorB);
      if (stampA !== stampB) expect(colorA).toBe('blue');
      expect(read(a.sidecar('b.md'))).toBe(read(b.sidecar('b.md')));
      await a.settle();
      await b.settle();
    }
  });

  it('(7) the same term defined by two people with different ids: one remains, the same on both', async () => {
    const { a, b } = await twoClones();
    await a.add('b.md', { terms: [term('ta', 'Perceptron', 'one', '2026-12-03T00:00:00.000Z')] });
    await b.add('b.md', { terms: [term('tb', 'perceptron', 'two', '2026-12-04T00:00:00.000Z')] });
    await a.mirror.sync(a.doc('b.md'));
    await b.mirror.sync(b.doc('b.md'));
    const union = read(a.sidecar('b.md')) + read(b.sidecar('b.md'));
    writeFileSync(a.sidecar('b.md'), union);
    writeFileSync(b.sidecar('b.md'), union);
    await a.mirror.sync(a.doc('b.md'));
    await b.mirror.sync(b.doc('b.md'));
    expect(await a.glossary.get(a.doc('b.md'))).toEqual(await b.glossary.get(b.doc('b.md')));
    expect((await a.glossary.get(a.doc('b.md'))).map((t) => t.id)).toEqual(['tb']);
    await a.settle();
    await b.settle();
  });

  it('two windows on one folder (one storage): the second write is a no-op, no ping-pong', async () => {
    const root = makeRoot('one');
    const storage = join(tmp, 'storage-shared');
    const w1 = machine('w1', root, { dir: storage });
    const w2 = machine('w2', root, { dir: storage });
    await w1.share();
    await w2.mirror.setChoice(root, 'shared');
    await w1.add('b.md', { highlights: [hl('x', 'one window')] });
    await w1.store.flush();
    await w1.mirror.sync(w1.doc('b.md'));
    const before = mtime(w1.sidecar('b.md'));
    const text = read(w1.sidecar('b.md'));
    for (let i = 0; i < 3; i++) {
      const one = await w2.mirror.sync(w2.doc('b.md'), 'local');
      const two = await w1.mirror.sync(w1.doc('b.md'), 'local');
      expect(one.wrote || two.wrote).toBe(false);
    }
    expect(mtime(w1.sidecar('b.md'))).toBe(before);
    expect(read(w1.sidecar('b.md'))).toBe(text);
    await w1.settle();
    await w2.settle();
  });
});

describe('what the folder holds', () => {
  it('(8) a missing sidecar with a base: the annotations go to the safety net; a missing mirror: nothing is removed', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    await a.add('b.md', { highlights: [hl('x', 'one')] });
    await a.mirror.sync(a.doc('b.md'));
    rmSync(a.sidecar('b.md'));
    const outcome = await a.mirror.sync(a.doc('b.md'));
    expect(outcome.removed).toBe(1);
    expect(await a.ids('b.md')).toEqual([]);
    expect((await a.mirror.removedItems(a.doc('b.md'))).map((e) => e.item.id)).toEqual(['x']);

    await a.add('docs/a.md', { highlights: [hl('y', 'two')] });
    await a.mirror.sync(a.doc('docs/a.md'));
    rmSync(join(a.root, '.reading-room'), { recursive: true, force: true });
    const gone = await a.mirror.sync(a.doc('docs/a.md'));
    expect(gone.mode).toBe('none');
    expect(gone.removed).toBe(0);
    expect(await a.ids('docs/a.md')).toEqual(['y']);
    expect(a.choices.size).toBe(1);
    await a.settle();
  });

  it('a sidecar caught missing or half written in a checkout is read again, and nothing is removed', async () => {
    const a = machine('a', makeRoot('notes'), { settleMs: 120 });
    await a.share();
    await a.add('b.md', { highlights: [hl('x', 'one'), hl('y', 'two')] });
    await a.mirror.sync(a.doc('b.md'));
    const whole = read(a.sidecar('b.md'));

    // Missing for a moment, then back as it was.
    rmSync(a.sidecar('b.md'));
    setTimeout(() => writeFileSync(a.sidecar('b.md'), whole), 30);
    const missing = await a.mirror.sync(a.doc('b.md'), 'disk');
    expect(missing.removed).toBe(0);
    expect(await a.ids('b.md')).toEqual(['x', 'y']);

    // Half written (cut at the end of a line, so it reads as a file with fewer annotations), then whole.
    writeFileSync(a.sidecar('b.md'), `${whole.split('\n').slice(0, 2).join('\n')}\n`);
    setTimeout(() => writeFileSync(a.sidecar('b.md'), whole), 30);
    const half = await a.mirror.sync(a.doc('b.md'), 'disk');
    expect(half.removed).toBe(0);
    expect(await a.ids('b.md')).toEqual(['x', 'y']);

    // Cut in the middle of a line: not reported as damaged once it is whole again.
    writeFileSync(a.sidecar('b.md'), whole.slice(0, whole.length - 20));
    setTimeout(() => writeFileSync(a.sidecar('b.md'), whole), 30);
    const cut = await a.mirror.sync(a.doc('b.md'), 'disk');
    expect(cut.damaged).toBeUndefined();
    expect(await a.ids('b.md')).toEqual(['x', 'y']);
    expect((await a.mirror.removedItems(a.doc('b.md'))).length).toBe(0);

    // A deletion that stays is still followed.
    rmSync(a.sidecar('b.md'));
    const gone = await a.mirror.sync(a.doc('b.md'), 'disk');
    expect(gone.removed).toBe(2);
    expect(await a.ids('b.md')).toEqual([]);
    await a.settle();
  });

  it('(9) conflict markers: read as the union; in shared mode written back clean', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    const line = (h: Highlight) => canonicalJson(projectHighlight(h));
    mkdirSync(join(a.sidecar('b.md'), '..'), { recursive: true });
    writeFileSync(a.sidecar('b.md'), [headerLine(), '<<<<<<< HEAD', line(hl('m', 'mine')), '=======', line(hl('t', 'theirs')), '>>>>>>> other', ''].join('\n'));
    await a.mirror.sync(a.doc('b.md'));
    expect(await a.ids('b.md')).toEqual(['m', 't']);
    const text = read(a.sidecar('b.md'));
    expect(text).not.toContain('<<<<<<<');
    expect(text.split('\n')).toHaveLength(4);
    await a.settle();
  });

  it('(10) a line that is not JSON: nothing imported, nothing written, nothing deleted', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    await a.add('b.md', { highlights: [hl('mine', 'mine')] });
    await a.mirror.sync(a.doc('b.md'));
    const broken = `${read(a.sidecar('b.md'))}${canonicalJson(projectHighlight(hl('new', 'new')))}\nthis is not json\n`;
    writeFileSync(a.sidecar('b.md'), broken);
    old(a.sidecar('b.md'));
    const before = mtime(a.sidecar('b.md'));
    const outcome = await a.mirror.sync(a.doc('b.md'));
    expect(outcome.damaged?.reason).toContain('not JSON');
    expect(outcome.changedLocal).toBe(false);
    expect(await a.ids('b.md')).toEqual(['mine']);
    expect(read(a.sidecar('b.md'))).toBe(broken);
    expect(mtime(a.sidecar('b.md'))).toBe(before);
    // A local deletion meanwhile is not written either.
    await a.store.update(a.doc('b.md'), (r) => {
      r.highlights = [];
    });
    await a.mirror.sync(a.doc('b.md'), 'local');
    expect(read(a.sidecar('b.md'))).toBe(broken);
    await a.settle();
  });

  it('(11) CRLF and a BOM: read fine, not written again when the content is the same', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    await a.add('b.md', { highlights: [hl('x', 'one')] });
    await a.mirror.sync(a.doc('b.md'));
    const crlf = `${String.fromCharCode(0xfeff)}${read(a.sidecar('b.md')).split('\n').join('\r\n')}`;
    writeFileSync(a.sidecar('b.md'), crlf);
    old(a.sidecar('b.md'));
    const before = mtime(a.sidecar('b.md'));
    const outcome = await a.mirror.sync(a.doc('b.md'));
    expect(outcome.wrote).toBe(false);
    expect(outcome.changedLocal).toBe(false);
    expect(mtime(a.sidecar('b.md'))).toBe(before);
    expect(read(a.sidecar('b.md'))).toBe(crlf);
    await a.settle();
  });

  it('(12) lines of unknown types survive a rewrite; a header of format 2 is read only', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    const odd = '{"type":"sticker","id":"s1","emoji":"star"}';
    mkdirSync(join(a.sidecar('b.md'), '..'), { recursive: true });
    writeFileSync(a.sidecar('b.md'), `${headerLine()}\n${canonicalJson(projectHighlight(hl('x', 'one')))}\n${odd}\n`);
    await a.add('b.md', { highlights: [hl('y', 'two')] });
    await a.mirror.sync(a.doc('b.md'));
    const text = read(a.sidecar('b.md'));
    expect(text).toContain('"y"');
    expect(text.trimEnd().split('\n').pop()).toBe(odd);

    const newer = `{"type":"reading-room","format":2}\n${canonicalJson(projectHighlight(hl('z', 'three')))}\n`;
    mkdirSync(join(a.sidecar('docs/a.md'), '..'), { recursive: true });
    writeFileSync(a.sidecar('docs/a.md'), newer);
    await a.add('docs/a.md', { highlights: [hl('local', 'local')] });
    const outcome = await a.mirror.sync(a.doc('docs/a.md'));
    expect(outcome.newer).toBe(true);
    expect(await a.ids('docs/a.md')).toEqual(['local', 'z']);
    expect(read(a.sidecar('docs/a.md'))).toBe(newer);
    await a.settle();
  });

  it('(13) undecided and private: theirs is imported, ours never written; local deletions stay; shared then exports', async () => {
    for (const choice of [undefined, 'private'] as const) {
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(tmp, { recursive: true });
      const a = machine('a', makeRoot('origin'));
      await a.share();
      await a.add('b.md', { highlights: [hl('x', 'theirs one'), hl('y', 'theirs two')] });
      await a.mirror.sync(a.doc('b.md'));
      const cloneRoot = makeRoot('clone');
      cpSync(join(a.root, '.reading-room'), join(cloneRoot, '.reading-room'), { recursive: true });
      const b = machine('b', cloneRoot);
      if (choice) await b.mirror.setChoice(cloneRoot, choice);
      old(b.sidecar('b.md'));
      const before = mtime(b.sidecar('b.md'));
      const text = read(b.sidecar('b.md'));
      const first = await b.mirror.sync(b.doc('b.md'));
      expect(first.mode).toBe(choice ?? 'undecided');
      expect(await b.ids('b.md')).toEqual(['x', 'y']);
      await b.add('b.md', { highlights: [hl('mine', 'mine')] });
      await b.store.update(b.doc('b.md'), (r) => {
        r.highlights = r.highlights.filter((h) => h.id !== 'x');
      });
      const second = await b.mirror.sync(b.doc('b.md'), 'local');
      expect(second.localChange).toBe(true);
      await b.mirror.sync(b.doc('b.md'));
      expect(await b.ids('b.md')).toEqual(['mine', 'y']);
      expect(read(b.sidecar('b.md'))).toBe(text);
      expect(mtime(b.sidecar('b.md'))).toBe(before);
      expect(existsSync(b.sidecar('docs/a.md'))).toBe(false);
      await b.add('docs/a.md', { highlights: [hl('other', 'other')] });
      await b.mirror.sync(b.doc('docs/a.md'));
      expect(existsSync(b.sidecar('docs/a.md'))).toBe(false);
      // Now the reader keeps theirs in the folder: the local state goes there.
      await b.mirror.setChoice(cloneRoot, 'shared');
      expect(await b.mirror.exportRoot(cloneRoot)).toBe(2);
      const ids = parseSidecar(read(b.sidecar('b.md')));
      expect(ids.ok && ids.set.lines.map((l) => l.id)).toEqual(['mine', 'y']);
      expect(existsSync(b.sidecar('docs/a.md'))).toBe(true);
      await a.settle();
      await b.settle();
    }
  });

  it('(14) a second sync right after one changes nothing and writes nothing', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    const theirs = [canonicalJson(projectHighlight(hl('t', 'from the folder'))), canonicalJson({ ...makeDrawing({ id: 'd' }), type: 'drawing' })];
    mkdirSync(join(a.sidecar('b.md'), '..'), { recursive: true });
    writeFileSync(a.sidecar('b.md'), `${headerLine()}\n${theirs.join('\n')}\n`);
    await a.add('b.md', { highlights: [hl('o', 'ours')], terms: [term('g', 'MLP')] });
    const first = await a.mirror.sync(a.doc('b.md'));
    expect(first.changedLocal).toBe(true);
    expect(first.wrote).toBe(true);
    await a.settle();
    a.changes.length = 0;
    old(a.sidecar('b.md'));
    const before = mtime(a.sidecar('b.md'));
    const second = await a.mirror.sync(a.doc('b.md'), 'local');
    await a.settle();
    expect(second.changedLocal).toBe(false);
    expect(second.wrote).toBe(false);
    expect(second.localChange).toBe(false);
    expect(a.changes).toEqual([]);
    expect(mtime(a.sidecar('b.md'))).toBe(before);
  });

  it('(15) a document with nothing left: its sidecar and the folders it left empty go, annotations/ stays', async () => {
    const a = machine('a', makeRoot('notes', ['deep/er/doc.md']));
    await a.share();
    await a.add('deep/er/doc.md', { highlights: [hl('x', 'one')] });
    await a.mirror.sync(a.doc('deep/er/doc.md'));
    expect(existsSync(a.sidecar('deep/er/doc.md'))).toBe(true);
    await a.store.update(a.doc('deep/er/doc.md'), (r) => {
      r.highlights = [];
    });
    await a.mirror.sync(a.doc('deep/er/doc.md'), 'local');
    const annotations = join(a.root, '.reading-room', 'annotations');
    expect(existsSync(annotations)).toBe(true);
    expect(readdirSync(annotations)).toEqual([]);
    await a.settle();
  });
});

describe('renames and deletions inside VS Code', () => {
  it('(16) a document deleted and brought back: its annotations are still here and go to the folder again', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    await a.add('b.md', { highlights: [hl('x', 'one')] });
    await a.mirror.sync(a.doc('b.md'));
    rmSync(join(a.root, 'b.md'));
    await a.mirror.deleted(join(a.root, 'b.md'));
    expect(existsSync(a.sidecar('b.md'))).toBe(false);
    expect(await a.mirror.hasBase(a.doc('b.md'))).toBe(false);
    writeFileSync(join(a.root, 'b.md'), '# back\n');
    const outcome = await a.mirror.sync(a.doc('b.md'));
    expect(outcome.removed).toBe(0);
    expect(await a.ids('b.md')).toEqual(['x']);
    expect(read(a.sidecar('b.md'))).toContain('"x"');
    await a.settle();
  });

  it('(16) also for a deleted folder, in every mode the bases go', async () => {
    const a = machine('a', makeRoot('notes', ['docs/a.md', 'docs/sub/c.md']));
    await a.share();
    await a.add('docs/a.md', { highlights: [hl('x', 'one')] });
    await a.add('docs/sub/c.md', { highlights: [hl('y', 'two')] });
    await a.mirror.sync(a.doc('docs/a.md'));
    await a.mirror.sync(a.doc('docs/sub/c.md'));
    await a.mirror.deleted(join(a.root, 'docs'));
    expect(existsSync(a.sidecar('docs/a.md'))).toBe(false);
    expect(existsSync(a.sidecar('docs/sub/c.md'))).toBe(false);
    expect(existsSync(join(a.root, '.reading-room', 'annotations', 'docs'))).toBe(false);
    expect(await a.mirror.hasBase(a.doc('docs/a.md'))).toBe(false);
    expect(await a.mirror.hasBase(a.doc('docs/sub/c.md'))).toBe(false);
    await a.settle();
  });

  it('(17) a rename in shared mode: the sidecar and the base follow, nothing is lost, nothing stays at the old path', async () => {
    const a = machine('a', makeRoot('notes', ['docs/a.md']));
    await a.share();
    await a.add('docs/a.md', { highlights: [hl('x', 'one')], terms: [term('t', 'MLP')] });
    await a.mirror.sync(a.doc('docs/a.md'));
    await a.settle();
    // What VS Code and the stores do first.
    mkdirSync(join(a.root, 'moved'), { recursive: true });
    cpSync(join(a.root, 'docs', 'a.md'), join(a.root, 'moved', 'renamed.md'));
    rmSync(join(a.root, 'docs'), { recursive: true });
    await a.store.migrate(a.doc('docs/a.md'), a.doc('moved/renamed.md'));
    await a.glossary.migrate(a.doc('docs/a.md'), a.doc('moved/renamed.md'));
    await a.mirror.renamed(a.doc('docs/a.md'), a.doc('moved/renamed.md'));
    expect(existsSync(a.sidecar('docs/a.md'))).toBe(false);
    expect(existsSync(join(a.root, '.reading-room', 'annotations', 'docs'))).toBe(false);
    expect(read(a.sidecar('moved/renamed.md'))).toContain('"x"');
    expect(await a.mirror.hasBase(a.doc('moved/renamed.md'))).toBe(true);
    expect(await a.mirror.hasBase(a.doc('docs/a.md'))).toBe(false);
    expect(await a.ids('moved/renamed.md')).toEqual(['t', 'x']);
    const again = await a.mirror.sync(a.doc('moved/renamed.md'));
    expect(again.removed).toBe(0);
    expect(again.wrote).toBe(false);
    await a.settle();
  });

  it('a rename while the folder is only read: the mirror is left alone and nothing is lost', async () => {
    const origin = machine('o', makeRoot('origin', ['a.md']));
    await origin.share();
    await origin.add('a.md', { highlights: [hl('x', 'one')] });
    await origin.mirror.sync(origin.doc('a.md'));
    const clone = makeRoot('clone', ['a.md']);
    cpSync(join(origin.root, '.reading-room'), join(clone, '.reading-room'), { recursive: true });
    const b = machine('b', clone);
    await b.mirror.sync(b.doc('a.md'));
    cpSync(join(clone, 'a.md'), join(clone, 'z.md'));
    rmSync(join(clone, 'a.md'));
    await b.store.migrate(b.doc('a.md'), b.doc('z.md'));
    await b.mirror.renamed(b.doc('a.md'), b.doc('z.md'));
    expect(existsSync(b.sidecar('a.md'))).toBe(true);
    expect(existsSync(b.sidecar('z.md'))).toBe(false);
    const outcome = await b.mirror.sync(b.doc('z.md'));
    expect(outcome.removed).toBe(0);
    expect(await b.ids('z.md')).toEqual(['x']);
    await origin.settle();
    await b.settle();
  });
});

describe('renames outside VS Code', () => {
  it('(18) an orphan with the same file name is found; with two of that name there is no question', async () => {
    const a = machine('a', makeRoot('notes', ['old/intro.md', 'b.md']));
    await a.share();
    await a.add('old/intro.md', { highlights: [hl('x', 'one')] });
    await a.mirror.sync(a.doc('old/intro.md'));
    // Renamed by someone without the extension: the sidecar stays under the old path.
    mkdirSync(join(a.root, 'new'), { recursive: true });
    cpSync(join(a.root, 'old', 'intro.md'), join(a.root, 'new', 'intro.md'));
    rmSync(join(a.root, 'old'), { recursive: true });
    const b = machine('b', a.root);
    await b.mirror.setChoice(a.root, 'shared');
    const orphan = await b.mirror.findOrphanFor(b.doc('new/intro.md'));
    expect(orphan?.docRel).toBe('old/intro.md');
    expect(orphan?.count).toBe(1);
    await b.mirror.adoptOrphan(b.doc('new/intro.md'), orphan!);
    expect(await b.ids('new/intro.md')).toEqual(['x']);
    expect(existsSync(b.sidecar('old/intro.md'))).toBe(false);
    expect(existsSync(b.sidecar('new/intro.md'))).toBe(true);

    // Two sidecars named like it, both without their document: no guess.
    for (const rel of ['x/notes.md', 'y/notes.md']) {
      mkdirSync(join(b.sidecar(rel), '..'), { recursive: true });
      writeFileSync(b.sidecar(rel), `${headerLine()}\n${canonicalJson(projectHighlight(hl(rel, 'one')))}\n`);
    }
    b.mirror.invalidate();
    mkdirSync(join(a.root, 'z'), { recursive: true });
    writeFileSync(join(a.root, 'z', 'notes.md'), '# notes\n');
    expect(await b.mirror.findOrphanFor(b.doc('z/notes.md'))).toBeUndefined();
    expect((await b.mirror.orphans(a.root)).map((o) => o.rel).sort()).toEqual(['x/notes.md.jsonl', 'y/notes.md.jsonl']);
    expect(await b.mirror.removeSidecars(a.root, ['x/notes.md.jsonl'])).toBe(1);
    expect(existsSync(join(a.root, '.reading-room', 'annotations', 'x'))).toBe(false);
    await a.settle();
    await b.settle();
  });

  it('in a folder that is only read, an orphan is imported as local annotations and the mirror is left alone', async () => {
    const a = machine('a', makeRoot('notes', ['old.md']));
    await a.share();
    await a.add('old.md', { highlights: [hl('x', 'one')] });
    await a.mirror.sync(a.doc('old.md'));
    const clone = makeRoot('clone', ['sub/old.md']);
    cpSync(join(a.root, '.reading-room'), join(clone, '.reading-room'), { recursive: true });
    const b = machine('b', clone);
    const orphan = await b.mirror.findOrphanFor(b.doc('sub/old.md'));
    expect(orphan?.docRel).toBe('old.md');
    const outcome = await b.mirror.adoptOrphan(b.doc('sub/old.md'), orphan!);
    expect(outcome.changedLocal).toBe(true);
    expect(await b.ids('sub/old.md')).toEqual(['x']);
    expect(existsSync(b.sidecar('old.md'))).toBe(true);
    expect(existsSync(b.sidecar('sub/old.md'))).toBe(false);
    await a.settle();
    await b.settle();
  });
});

describe('modes', () => {
  it('turned off, or no mirror: nothing is read or written', async () => {
    let on = false;
    const a = machine('a', makeRoot('notes'), { enabled: () => on });
    on = true;
    await a.share();
    await a.add('b.md', { highlights: [hl('x', 'one')] });
    on = false;
    expect(await a.mirror.modeOf(a.root)).toBe('none');
    const outcome = await a.mirror.sync(a.doc('b.md'));
    expect(outcome.mode).toBe('none');
    expect(existsSync(a.sidecar('b.md'))).toBe(false);
    await a.settle();
  });

  it('a .reading-room that is a file, or has a broken config.json, is no mirror', async () => {
    const root = makeRoot('notes');
    const a = machine('a', root);
    writeFileSync(join(root, '.reading-room'), 'not a folder');
    expect(await a.mirror.modeOf(root)).toBe('none');
    rmSync(join(root, '.reading-room'));
    mkdirSync(join(root, '.reading-room'));
    writeFileSync(join(root, '.reading-room', 'config.json'), '{"app":"something else","format":1}');
    expect(await a.mirror.modeOf(root)).toBe('none');
    writeFileSync(join(root, '.reading-room', 'config.json'), '{"app":"reading-room","format":1}');
    expect(await a.mirror.modeOf(root)).toBe('undecided');
  });

  it('documents outside the root or inside the mirror are not mirrored', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    expect(a.mirror.placeOf(ref(join(tmp, 'elsewhere.md')))).toBeUndefined();
    expect(a.mirror.placeOf(ref(join(a.root, '.reading-room', 'README.md')))).toBeUndefined();
    expect(a.mirror.placeOf({ uri: 'untitled:Untitled-1', scheme: 'untitled' })).toBeUndefined();
  });

  it('deleting the mirror forgets the bases of its documents', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    await a.add('b.md', { highlights: [hl('x', 'one')] });
    await a.mirror.sync(a.doc('b.md'));
    await a.mirror.deleteMirror(a.root);
    expect(existsSync(join(a.root, '.reading-room'))).toBe(false);
    expect(await a.mirror.hasBase(a.doc('b.md'))).toBe(false);
    expect(await a.ids('b.md')).toEqual(['x']);
  });

  it('stale temporary files under annotations/ are removed in shared mode', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    const annotations = join(a.root, '.reading-room', 'annotations');
    writeFileSync(join(annotations, 'b.md.jsonl.tmp-123-0a1b2c3d'), 'x');
    writeFileSync(join(annotations, 'c.md.jsonl.tmp-123-0a1b2c3e'), 'x');
    old(join(annotations, 'b.md.jsonl.tmp-123-0a1b2c3d'));
    expect(await a.mirror.cleanStaleTemps(a.root)).toBe(1);
    expect(readdirSync(annotations)).toEqual(['c.md.jsonl.tmp-123-0a1b2c3e']);
  });

  it('a limit of the stores on import: what fits is taken, nothing is thrown, and the rest stays in the folder', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    const many = Array.from({ length: 2001 }, (_, i) => canonicalJson({ type: 'term', ...term(`t${String(i).padStart(4, '0')}`, `term${i}`) }));
    mkdirSync(join(a.sidecar('b.md'), '..'), { recursive: true });
    writeFileSync(a.sidecar('b.md'), `${headerLine()}\n${many.join('\n')}\n`);
    const outcome = await a.mirror.sync(a.doc('b.md'));
    expect(outcome.refused).toBe(1);
    expect(await a.glossary.get(a.doc('b.md'))).toHaveLength(2000);
    expect(read(a.sidecar('b.md')).split('\n').filter(Boolean)).toHaveLength(2002);
    const again = await a.mirror.sync(a.doc('b.md'));
    expect(again.wrote).toBe(false);
    expect(read(a.sidecar('b.md')).split('\n').filter(Boolean)).toHaveLength(2002);
    await a.settle();
  });
});

describe('the write gate', () => {
  type Gate = { inMirror(root: string, targets: string[], allow: 'shared' | 'create' | 'remove', change: () => Promise<void>): Promise<void> };
  const gate = (m: FolderMirror) => m as unknown as Gate;

  it('refuses a place outside the mirror, a way out with .., and a folder named like it', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    let ran = 0;
    const change = async () => void ran++;
    const mirror = join(a.root, '.reading-room');
    for (const target of [
      join(a.root, 'b.md'),
      join(mirror, '..', 'b.md'),
      join(mirror, 'annotations', '..', '..', 'x.jsonl'),
      join(a.root, '.reading-room-evil', 'x.jsonl'),
      mirror,
    ]) {
      await expect(gate(a.mirror).inMirror(a.root, [target], 'shared', change), target).rejects.toThrow(/refused/);
    }
    expect(ran).toBe(0);
    await gate(a.mirror).inMirror(a.root, [join(mirror, 'annotations', 'x.jsonl')], 'shared', change);
    expect(ran).toBe(1);
  });

  it('refuses every write when the reader has not chosen to keep theirs in the folder', async () => {
    const a = machine('a', makeRoot('notes'));
    await a.share();
    const target = join(a.root, '.reading-room', 'annotations', 'x.jsonl');
    for (const choice of [undefined, 'private'] as const) {
      await a.mirror.setChoice(a.root, choice);
      await expect(gate(a.mirror).inMirror(a.root, [target], 'shared', async () => undefined)).rejects.toThrow(/refused/);
    }
  });

  it('refuses a mirror that is a symbolic link', async () => {
    const root = makeRoot('notes');
    const elsewhere = join(tmp, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'config.json'), '{"app":"reading-room","format":1}');
    try {
      symlinkSync(elsewhere, join(root, '.reading-room'), 'junction');
    } catch {
      // This system does not let the test make links.
      return;
    }
    const a = machine('a', root);
    await a.mirror.setChoice(root, 'shared');
    expect(await a.mirror.modeOf(root)).toBe('none');
    await expect(gate(a.mirror).inMirror(root, [join(root, '.reading-room', 'annotations', 'x.jsonl')], 'create', async () => undefined)).rejects.toThrow(/refused/);
    await expect(a.mirror.createMirror(root)).rejects.toThrow(/refused/);
    expect(readdirSync(elsewhere)).toEqual(['config.json']);
  });
});
