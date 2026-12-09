// The three-way merge of one document's portable annotations: what this machine has (ours), what
// the folder has (theirs), and what the folder had when this machine last synced it (base).
//
// | base    | ours     | theirs             | result                                |
// | ------- | -------- | ------------------ | ------------------------------------- |
// | any     | = theirs | = ours             | that line                             |
// | absent  | present  | absent             | ours (added here)                     |
// | absent  | absent   | present            | theirs (added there)                  |
// | absent  | present  | present, different | the newer one                         |
// | present | = base   | absent             | deleted (deleted there: safety net)   |
// | present | = base   | changed            | theirs                                |
// | present | absent   | = base             | deleted (deleted here)                |
// | present | changed  | = base             | ours                                  |
// | present | absent   | absent             | deleted                               |
// | present | absent   | changed            | theirs (an edit beats a deletion)     |
// | present | changed  | absent             | ours (an edit beats a deletion)       |
// | present | changed  | changed, different | the newer one                         |
//
// "Newer" is the later `updatedAt`, on a tie the greater canonical line; with a base, time stamps
// decide only the last row. Then one meaning per term: of two terms with the same key the newer
// one stays. Lines of unknown types come from theirs as they are. Pure: no disk, no `vscode`.
import { lineKey, newer, sortLines, type PortableLine, type PortableSet } from './format';

export interface MergeResult {
  /** The merged set: what the folder and this machine both hold after the sync. */
  set: PortableSet;
  /** Lines of ours that are gone because the folder's copy lost them (they go to the safety net). */
  removedThere: PortableLine[];
}

function byKey(lines: readonly PortableLine[]): Map<string, PortableLine> {
  return new Map(lines.map((line) => [lineKey(line), line]));
}

/** One annotation: the line it ends with, or undefined when it is deleted (`there`: the folder deleted it). */
function mergeOne(b: PortableLine | undefined, o: PortableLine | undefined, t: PortableLine | undefined): { line?: PortableLine; there?: boolean } {
  if (o && t && o.text === t.text) return { line: o };
  if (!b) {
    if (o && t) return { line: newer(o, t) };
    return { line: o ?? t };
  }
  const oursChanged = o !== undefined && o.text !== b.text;
  const theirsChanged = t !== undefined && t.text !== b.text;
  if (o && !oursChanged) {
    // Ours is the base: what the folder did wins.
    if (!t) return { there: true };
    return { line: t };
  }
  if (!o) {
    // Deleted here: kept only if the folder changed it meanwhile.
    return theirsChanged ? { line: t } : {};
  }
  // Ours changed.
  if (!t || !theirsChanged) return { line: o };
  return { line: newer(o, t) };
}

/** One meaning per term: of two terms with the same key the newer one stays. */
function oneMeaningPerTerm(lines: PortableLine[]): PortableLine[] {
  const winners = new Map<string, PortableLine>();
  for (const line of lines) {
    if (line.type !== 'term' || line.key === undefined) continue;
    const other = winners.get(line.key);
    winners.set(line.key, other ? newer(other, line) : line);
  }
  return lines.filter((line) => line.type !== 'term' || line.key === undefined || winners.get(line.key) === line);
}

export function mergePortable(base: PortableSet | undefined, ours: PortableSet, theirs: PortableSet): MergeResult {
  const b = byKey(base?.lines ?? []);
  const o = byKey(ours.lines);
  const t = byKey(theirs.lines);
  const keys = new Set([...b.keys(), ...o.keys(), ...t.keys()]);
  const merged: PortableLine[] = [];
  const removedThere: PortableLine[] = [];
  for (const key of keys) {
    const ours = o.get(key);
    const result = mergeOne(b.get(key), ours, t.get(key));
    if (result.line) merged.push(result.line);
    else if (result.there && ours) removedThere.push(ours);
  }
  return { set: { lines: sortLines(oneMeaningPerTerm(merged)), unknown: [...theirs.unknown] }, removedThere: sortLines(removedThere) };
}
