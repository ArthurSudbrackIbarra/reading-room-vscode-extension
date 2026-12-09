// The three-way merge of a document's portable annotations: every row of the table, ties, one
// meaning per term, and that it settles (merging again changes nothing; two machines converge).
import { describe, expect, it } from 'vitest';
import { canonicalJson, lineKey, newer, sidecarText, sortLines, type PortableLine, type PortableSet } from '../../src/portable/format';
import { mergePortable } from '../../src/portable/merge';
import { termKey } from '../../src/shared/glossary';

/** A line of a test annotation: an id, a version (its content) and when it was changed. */
function line(id: string, version: string, updatedAt = '2026-01-01T00:00:00.000Z', type: PortableLine['type'] = 'highlight'): PortableLine {
  const value = { type, id, updatedAt, v: version };
  return { type, id, updatedAt, text: canonicalJson(value), value };
}

function term(id: string, text: string, updatedAt: string, definition = 'd'): PortableLine {
  const value = { type: 'term', id, term: text, definition, createdAt: updatedAt, updatedAt };
  return { type: 'term', id, updatedAt, text: canonicalJson(value), value, key: termKey(text) };
}

const set = (...lines: (PortableLine | undefined)[]): PortableSet => ({ lines: lines.filter((l): l is PortableLine => !!l), unknown: [] });
const ids = (s: PortableSet) => s.lines.map((l) => `${l.id}:${String(l.value.v ?? l.value.term)}`);

describe('the merge table, row by row', () => {
  const B = line('x', 'base');
  const O = line('x', 'ours', '2026-02-01T00:00:00.000Z');
  const T = line('x', 'theirs', '2026-03-01T00:00:00.000Z');
  type Row = [string, PortableLine | undefined | 'nobase', PortableLine | undefined, PortableLine | undefined, string[], boolean?];
  const rows: Row[] = [
    ['same on both sides (with a base)', B, O, O, ['x:ours']],
    ['same on both sides (no base)', 'nobase', O, O, ['x:ours']],
    ['added here', 'nobase', O, undefined, ['x:ours']],
    ['added there', 'nobase', undefined, T, ['x:theirs']],
    ['added on both sides differently: the newer', 'nobase', O, T, ['x:theirs']],
    ['deleted there', B, B, undefined, [], true],
    ['changed there only', B, B, T, ['x:theirs']],
    ['deleted here', B, undefined, B, []],
    ['changed here only', B, O, B, ['x:ours']],
    ['deleted on both sides', B, undefined, undefined, []],
    ['deleted here, changed there: the edit wins', B, undefined, T, ['x:theirs']],
    ['changed here, deleted there: the edit wins', B, O, undefined, ['x:ours']],
    ['changed on both sides: the newer', B, O, T, ['x:theirs']],
  ];
  for (const [name, base, ours, theirs, expected, removed] of rows) {
    it(name, () => {
      const result = mergePortable(base === 'nobase' ? undefined : set(base), set(ours), set(theirs));
      expect(ids(result.set)).toEqual(expected);
      expect(result.removedThere.map((l) => l.id)).toEqual(removed ? ['x'] : []);
    });
  }

  it('changed on both sides: ours when ours is newer', () => {
    const newerOurs = line('x', 'ours', '2026-04-01T00:00:00.000Z');
    expect(ids(mergePortable(set(B), set(newerOurs), set(T)).set)).toEqual(['x:ours']);
  });

  it('with a base, time stamps do not decide the other rows (a wrong clock does not matter)', () => {
    const oldTheirs = line('x', 'theirs', '2000-01-01T00:00:00.000Z');
    expect(ids(mergePortable(set(B), set(B), set(oldTheirs)).set)).toEqual(['x:theirs']);
    const oldOurs = line('x', 'ours', '2000-01-01T00:00:00.000Z');
    expect(ids(mergePortable(set(B), set(oldOurs), set(undefined)).set)).toEqual(['x:ours']);
  });

  it('a tie of time stamps: the greater line, the same on both machines', () => {
    const a = line('x', 'a', '2026-05-01T00:00:00.000Z');
    const b = line('x', 'b', '2026-05-01T00:00:00.000Z');
    const one = mergePortable(set(B), set(a), set(b)).set;
    const two = mergePortable(set(B), set(b), set(a)).set;
    expect(one).toEqual(two);
    expect(ids(one)).toEqual(['x:b']);
  });

  it('unknown lines come from theirs', () => {
    const theirs: PortableSet = { lines: [], unknown: ['{"type":"sticker"}'] };
    expect(mergePortable(undefined, set(line('a', '1')), theirs).set.unknown).toEqual(['{"type":"sticker"}']);
  });
});

describe('one meaning per term', () => {
  it('two people defined the same term with different ids: the newer stays, on both machines', () => {
    const mine = term('t-mine', 'Perceptron', '2026-01-02T00:00:00.000Z', 'A single-layer network');
    const yours = term('t-yours', 'perceptron', '2026-01-03T00:00:00.000Z', 'The first neural network');
    const onA = mergePortable(undefined, set(mine), set(yours)).set;
    const onB = mergePortable(undefined, set(yours), set(mine)).set;
    expect(onA).toEqual(onB);
    expect(onA.lines.map((l) => l.id)).toEqual(['t-yours']);
  });

  it('a tie: the greater line', () => {
    const a = term('a', 'ReLU', '2026-01-02T00:00:00.000Z', 'one');
    const b = term('b', 'relu', '2026-01-02T00:00:00.000Z', 'two');
    expect(mergePortable(undefined, set(a), set(b)).set).toEqual(mergePortable(undefined, set(b), set(a)).set);
  });

  it('terms in capitals are other terms', () => {
    const a = term('a', 'IT', '2026-01-02T00:00:00.000Z');
    const b = term('b', 'it', '2026-01-03T00:00:00.000Z');
    expect(mergePortable(undefined, set(a), set(b)).set.lines).toHaveLength(2);
  });
});

// ---------- Settling ----------

/** A small random generator with a seed, so a failure can be repeated. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomSet(next: () => number, from?: PortableSet): PortableSet {
  const lines = new Map<string, PortableLine>();
  for (const l of from?.lines ?? []) {
    const roll = next();
    if (roll < 0.2) continue;
    if (roll < 0.45)
      lines.set(l.id, l.type === 'term' ? term(l.id, String(l.value.term), stamp(next), `def${Math.floor(next() * 3)}`) : line(l.id, `v${Math.floor(next() * 3)}`, stamp(next)));
    else lines.set(l.id, l);
  }
  const adds = Math.floor(next() * 4);
  for (let i = 0; i < adds; i++) {
    const id = `i${Math.floor(next() * 8)}`;
    if (next() < 0.3) lines.set(`t${id}`, term(`t${id}`, ['MLP', 'mlp', 'IT', 'ReLU'][Math.floor(next() * 4)], stamp(next)));
    else lines.set(id, line(id, `v${Math.floor(next() * 3)}`, stamp(next)));
  }
  return set(...lines.values());
}

function unionOf(a: PortableSet, b: PortableSet): PortableSet {
  const lines = new Map<string, PortableLine>();
  for (const l of [...a.lines, ...b.lines]) {
    const key = lineKey(l);
    const other = lines.get(key);
    lines.set(key, other ? newer(other, l) : l);
  }
  return { lines: sortLines([...lines.values()]), unknown: [] };
}

function stamp(next: () => number): string {
  return `2026-01-0${1 + Math.floor(next() * 5)}T00:00:00.000Z`;
}

describe('the merge settles', () => {
  it('merging again with its own result changes nothing (merge(merge(x)) = merge(x))', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const next = random(seed);
      const base = next() < 0.2 ? undefined : randomSet(next);
      const ours = randomSet(next, base);
      const theirs = randomSet(next, base);
      const once = mergePortable(base, ours, theirs).set;
      // After a sync ours is the result. Shared: the folder and the base hold it too.
      expect(mergePortable(once, once, once).set, `seed ${seed}`).toEqual(once);
      expect(mergePortable(once, once, once).removedThere).toEqual([]);
      // Undecided or private: the folder was not written, and the base is what it holds.
      const again = mergePortable(theirs, once, theirs);
      expect(again.set, `seed ${seed}`).toEqual({ ...once, unknown: theirs.unknown });
      expect(again.removedThere).toEqual([]);
    }
  });

  it('two machines that exchange the file converge, also through a union of lines', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed * 7919);
      const start = randomSet(next);
      // Both start from the same synced state, then change it apart.
      let oursA = randomSet(next, start);
      let oursB = randomSet(next, start);
      let baseA: PortableSet | undefined = start;
      let baseB: PortableSet | undefined = start;
      // A syncs first and writes the file; B changed its own copy of the file meanwhile (a branch).
      const fileA = mergePortable(baseA, oursA, start).set;
      oursA = fileA;
      baseA = fileA;
      const fileB = mergePortable(baseB, oursB, start).set;
      oursB = fileB;
      baseB = fileB;
      // git's union merge: both versions' lines; reading keeps the newer of an id twice (as parseSidecar does).
      let file = unionOf(fileA, fileB);
      // Each syncs with the merged file, then once more with what the other wrote.
      for (let round = 0; round < 2; round++) {
        const a: PortableSet = mergePortable(baseA, oursA, file).set;
        oursA = a;
        baseA = a;
        file = a;
        const b: PortableSet = mergePortable(baseB, oursB, file).set;
        oursB = b;
        baseB = b;
        file = b;
      }
      expect(sidecarText(oursA), `seed ${seed}`).toBe(sidecarText(oursB));
      expect(sidecarText(file)).toBe(sidecarText(oursA));
      const keys = oursA.lines.filter((l) => l.type === 'term').map((l) => l.key);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });
});
