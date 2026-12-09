// The folder copy of the annotations: `<root>/.reading-room/`, kept in step with the stores.
//
//   <root>/.reading-room/config.json                    {"app":"reading-room","format":1}
//   <root>/.reading-room/README.md, .gitattributes
//   <root>/.reading-room/annotations/<path>.jsonl       one document's portable annotations
//   <globalStorage>/portable/<key>.base.jsonl           what the sidecar held at this machine's last sync
//   <globalStorage>/portable/<key>.removed.json         what the folder took away (kept 30 days)
//
// VS Code's storage (HighlightStore, GlossaryStore) stays the primary copy. A sync of one document
// reads ours (the stores), theirs (the sidecar) and the base, merges them (portable/merge.ts),
// changes the stores through their own methods, and writes the sidecar when this reader keeps
// their annotations in the folder (`shared`). A folder that has a mirror but whose reader did not
// decide (`undecided`) or keeps theirs private (`private`) is only read.
//
// Every write, move and removal in a workspace goes through one gate (`inMirror`): the mode is
// `shared` (or the mirror is being made or deleted on the reader's word), the place is inside the
// mirror once resolved, and nothing on the way is a symbolic link out of it. No `vscode` import,
// so it is unit-testable.
import { promises as fs } from 'node:fs';
import { posix, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  EMPTY_SET,
  MAX_SIDECAR_BYTES,
  PORTABLE_FORMAT,
  drawingFromValue,
  highlightFromValue,
  lineKey,
  normalizeNewlines,
  parseSidecar,
  portableOf,
  setText,
  sidecarText,
  termFromValue,
  type LineType,
  type PortableLine,
  type PortableSet,
} from '../portable/format';
import { mergePortable } from '../portable/merge';
import { CONFIG_FILE, TEMP_NAME, annotationsDirOf, docPathOf, docRelOfSidecar, foldsCase, isInside, mirrorDirOf, relativeDocPath, sidecarPathOf } from '../portable/paths';
import { MAX_DRAWINGS, sanitizeDrawing, type Drawing } from '../shared/drawings';
import { sanitizeTerm, type GlossaryTerm } from '../shared/glossary';
import type { Highlight } from '../shared/types';
import { ensureDir, moveFile, removeEmptyFolder, removeFile, removeFolder, writeFileAtomic } from './atomicWrite';
import type { GlossaryStore } from './GlossaryStore';
import { normalizeKeyPath, sanitizeHighlight, type DocumentRef, type HighlightStore, type StoreLogger } from './HighlightStore';

export type FolderMode = 'none' | 'undecided' | 'private' | 'shared';
export type FolderChoice = 'shared' | 'private';

/** The reader's choice per root (VS Code's global state in the extension; a map in tests). */
export interface FolderChoices {
  get(rootKey: string): FolderChoice | undefined;
  set(rootKey: string, choice: FolderChoice | undefined): Promise<void> | void;
}

export interface FolderMirrorOptions {
  store: HighlightStore;
  glossary: GlossaryStore;
  /** `<globalStorage>/portable`: bases and safety nets, next to `highlights`, never inside it. */
  stateDir: string;
  choices: FolderChoices;
  /** The innermost root (a workspace folder on disk) a path is in, if any. */
  rootOf(fsPath: string): string | undefined;
  /** The reference the stores know a document by, from its path. */
  refOf?(fsPath: string): DocumentRef;
  /** False when the feature is off or the workspace is not trusted: every root is `none`. */
  enabled?: () => boolean;
  /**
   * How long a sidecar that lost annotations, or cannot be read, is given before that is believed
   * (a checkout or a pull writes files one after the other, and one may be read half-way).
   */
  settleMs?: number;
  platform?: NodeJS.Platform;
  log?: StoreLogger;
  now?: () => Date;
}

/** What `<root>/.reading-room` is to us. */
export interface MirrorInfo {
  exists: boolean;
  format?: number;
  /** Why it does not count as a mirror (logged once). */
  problem?: string;
}

/** What one sync did, for the host to tell the reader and refresh the viewer. */
export interface SyncOutcome {
  mode: FolderMode;
  /** The stores of the document were changed (its viewer must show the new annotations). */
  changedLocal: boolean;
  /** Theirs gave annotations to this document. */
  imported: boolean;
  /** Annotations moved to the safety net because the folder's copy lost them. */
  removed: number;
  /** The sidecar was written or removed. */
  wrote: boolean;
  /** The reader changed the portable annotations since the last sync in this session. */
  localChange: boolean;
  /** The sidecar cannot be read: nothing was imported, written or deleted. */
  damaged?: { sidecar: string; reason: string };
  /** The mirror or the sidecar was written by a newer version: read only. */
  newer?: boolean;
  /** Writing the folder failed: everything stays here; the base was left as it was. */
  writeError?: string;
  /** Items that could not be taken in (a limit of the stores). */
  refused: number;
  /** Something failed (logged). */
  error?: string;
}

export interface RemovedEntry {
  removedAt: string;
  type: LineType;
  /** The whole local object, derived data included, so a restore is exact. */
  item: Record<string, unknown>;
}

/** A sidecar whose document does not exist (moved or renamed outside VS Code). */
export interface OrphanSidecar {
  /** The sidecar's path relative to `annotations/`, with `/`. */
  rel: string;
  /** The document's path relative to the root it was made for. */
  docRel: string;
  sidecar: string;
  /** How many annotations and terms it holds (undefined: it cannot be read). */
  count?: number;
}

export const SAFETY_NET_DAYS = 30;
export const MAX_REMOVED_ENTRIES = 500;
export const MAX_LISTED_SIDECARS = 5000;
const STALE_TEMP_MS = 60 * 60 * 1000;
export const SETTLE_MS = 600;
const SETTLE_TRIES = 3;
const silentLog: StoreLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

export const MIRROR_CONFIG_TEXT = `${JSON.stringify({ app: 'reading-room', format: PORTABLE_FORMAT }, null, 2)}\n`;
export const MIRROR_GITATTRIBUTES_TEXT = `# Reading Room keeps one annotation per line in these files.
# "union" lets git keep both sides when two people annotate the same document.
* text eol=lf
annotations/**/*.jsonl text eol=lf merge=union
`;
export const MIRROR_README_TEXT = `# .reading-room

This folder was made by Reading Room, an extension for VS Code that shows documents as pages to read and annotate (https://github.com/ArthurSudbrackIbarra/reading-room-vscode-extension).

It holds the portable annotations of this folder: the highlights, notes, drawings, text boxes and glossaries of its documents, one file per document, under \`annotations/\`. Reading Room shows them when one of these documents is opened.

It is safe to commit. Deleting it only removes this shared copy: every reader keeps their own annotations in VS Code.

Anyone who has this folder (a clone, a zip file) can read these notes.
`;

type Allow = 'shared' | 'create' | 'remove';

interface Place {
  root: string;
  rel: string;
  sidecar: string;
  key: string;
}

type SidecarRead = { state: 'missing' } | { state: 'damaged'; reason: string } | { state: 'ok'; text: string; set: PortableSet; newer: boolean };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export class FolderMirror {
  private readonly platform: NodeJS.Platform;
  private readonly path: typeof posix;
  private readonly log: StoreLogger;
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Documents this session synced or has open, by their store key (the stores' hooks give keys). */
  private readonly known = new Map<string, DocumentRef>();
  /** The portable text of ours after the last sync of a document in this session. */
  private readonly lastOurs = new Map<string, string>();
  private readonly loggedProblems = new Set<string>();
  /** Sidecars of a root, until the watcher reports a change. */
  private readonly listed = new Map<string, string[]>();

  constructor(private readonly options: FolderMirrorOptions) {
    this.platform = options.platform ?? process.platform;
    this.path = this.platform === 'win32' ? win32 : posix;
    this.log = options.log ?? silentLog;
  }

  /** A fallback for a failure that is logged (never silent) and does not stop what is under way. */
  private warned<T>(fallback: T, what: string): (err: unknown) => T {
    return (err) => {
      this.log.warn(`${what}: ${errorText(err)}`);
      return fallback;
    };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private enabled(): boolean {
    return this.options.enabled?.() ?? true;
  }

  refOf(fsPath: string): DocumentRef {
    return this.options.refOf?.(fsPath) ?? { uri: pathToFileURL(fsPath).href, scheme: 'file', fsPath };
  }

  /** The key a root's choice is stored under (lower case on Windows and macOS). */
  rootKey(root: string): string {
    return normalizeKeyPath({ uri: '', scheme: 'file', fsPath: root }, this.platform);
  }

  keyOf(ref: DocumentRef): string {
    return this.options.store.keyOf(ref);
  }

  /** Keeps the reference of a document the host has open, so the stores' hooks (which give keys) can be followed. */
  remember(ref: DocumentRef): void {
    this.known.set(this.keyOf(ref), ref);
  }

  knownRef(key: string): DocumentRef | undefined {
    return this.known.get(key);
  }

  /** Where a document's sidecar is, or undefined when the document is not mirrored at all. */
  placeOf(ref: DocumentRef): Place | undefined {
    if (ref.scheme !== 'file' || !ref.fsPath) return undefined;
    const root = this.options.rootOf(ref.fsPath);
    if (!root) return undefined;
    const rel = relativeDocPath(root, ref.fsPath, this.platform);
    if (!rel) return undefined;
    return { root, rel, sidecar: sidecarPathOf(root, rel, this.platform), key: this.keyOf(ref) };
  }

  // ---------- The mirror and the modes ----------

  private logProblemOnce(root: string, problem: string): void {
    const key = `${this.rootKey(root)}\n${problem}`;
    if (this.loggedProblems.has(key)) return;
    this.loggedProblems.add(key);
    this.log.warn(`${mirrorDirOf(root, this.platform)} is not used: ${problem}`);
  }

  /** Whether a root has a mirror: a real folder (not a link) whose config.json says so. Read afresh every time. */
  async info(root: string): Promise<MirrorInfo> {
    const mirror = mirrorDirOf(root, this.platform);
    let stat;
    try {
      stat = await fs.lstat(mirror);
    } catch (err) {
      if (isMissing(err)) return { exists: false };
      return this.problem(root, `it cannot be read (${errorText(err)})`);
    }
    if (stat.isSymbolicLink()) return this.problem(root, 'it is a symbolic link');
    if (!stat.isDirectory()) return this.problem(root, 'it is not a folder');
    const config = this.path.join(mirror, CONFIG_FILE);
    let text: string;
    try {
      const configStat = await fs.lstat(config);
      if (!configStat.isFile()) return this.problem(root, `${CONFIG_FILE} is not a file`);
      text = await fs.readFile(config, 'utf8');
    } catch (err) {
      return this.problem(root, isMissing(err) ? `it has no ${CONFIG_FILE}` : `${CONFIG_FILE} cannot be read (${errorText(err)})`);
    }
    let json: unknown;
    try {
      json = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch {
      return this.problem(root, `${CONFIG_FILE} is not valid JSON`);
    }
    const config_ = json as { app?: unknown; format?: unknown } | null;
    if (!config_ || typeof config_ !== 'object' || config_.app !== 'reading-room' || !Number.isInteger(config_.format)) {
      return this.problem(root, `${CONFIG_FILE} is not Reading Room's`);
    }
    return { exists: true, format: config_.format as number };
  }

  private problem(root: string, problem: string): MirrorInfo {
    this.logProblemOnce(root, problem);
    return { exists: false, problem };
  }

  /** The mode of a root for this reader (see the table in docs/DEVELOPMENT.md). */
  async modeOf(root: string): Promise<FolderMode> {
    if (!this.enabled()) return 'none';
    if (!(await this.info(root)).exists) return 'none';
    return this.options.choices.get(this.rootKey(root)) ?? 'undecided';
  }

  async setChoice(root: string, choice: FolderChoice | undefined): Promise<void> {
    await this.options.choices.set(this.rootKey(root), choice);
  }

  // ---------- The gate ----------

  /** The nearest part of `target` that exists (the target itself, or a folder above it, at most up to `stop`). */
  private async nearestExisting(target: string, stop: string): Promise<string | undefined> {
    let current = this.path.resolve(target);
    for (;;) {
      try {
        await fs.lstat(current);
        return current;
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
      const parent = this.path.dirname(current);
      if (parent === current || !isInside(stop, parent, this.platform, true)) return undefined;
      current = parent;
    }
  }

  /**
   * The only way into a workspace: checks, then runs `change`. `shared`: the reader keeps their
   * annotations in this folder; `create` / `remove`: the reader just confirmed making or deleting
   * the mirror. Every target must be inside the mirror (the mirror itself only for `remove`), the
   * mirror must not be a link, and nothing that exists on the way may lead out of it. If a check
   * fails nothing is changed: the refusal is logged and thrown.
   */
  private async inMirror<T>(root: string, targets: string[], allow: Allow, change: () => Promise<T>): Promise<T> {
    const mirror = mirrorDirOf(root, this.platform);
    const refuse = (why: string): never => {
      const message = `Reading Room refused to change ${targets.join(', ')}: ${why}`;
      this.log.error(message);
      throw new Error(message);
    };
    if (allow === 'shared') {
      if ((await this.modeOf(root)) !== 'shared') refuse('portable annotations are not turned on for this folder');
      if (((await this.info(root)).format ?? PORTABLE_FORMAT) > PORTABLE_FORMAT) refuse('the folder was made by a newer version of Reading Room');
    }
    for (const target of targets) {
      if (!isInside(mirror, target, this.platform, allow === 'remove')) refuse(`${target} is not inside ${mirror}`);
    }
    let stat;
    try {
      stat = await fs.lstat(mirror);
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    if (stat?.isSymbolicLink()) refuse(`${mirror} is a symbolic link`);
    if (stat && !stat.isDirectory()) refuse(`${mirror} is not a folder`);
    if (!stat && allow !== 'create') refuse(`there is no ${mirror}`);
    if (stat) {
      const real = await fs.realpath(mirror);
      for (const target of targets) {
        const existing = await this.nearestExisting(target, mirror);
        if (existing === undefined) continue;
        const resolved = await fs.realpath(existing);
        if (!isInside(real, resolved, this.platform, true)) refuse(`${target} leads out of ${mirror}`);
      }
    }
    return change();
  }

  /** Removes the folders above a removed sidecar that it left empty, up to (not including) `annotations/`. */
  private async pruneEmptyFolders(root: string, from: string): Promise<void> {
    const top = annotationsDirOf(root, this.platform);
    let dir = this.path.dirname(from);
    while (isInside(top, dir, this.platform) && dir !== top) {
      const removed = await this.inMirror(root, [dir], 'shared', () => removeEmptyFolder(dir));
      if (!removed) return;
      dir = this.path.dirname(dir);
    }
  }

  private async removeSidecarFile(root: string, sidecar: string): Promise<void> {
    await this.inMirror(root, [sidecar], 'shared', () => removeFile(sidecar));
    await this.pruneEmptyFolders(root, sidecar);
    this.listed.delete(this.rootKey(root));
  }

  // ---------- Creating and deleting the mirror ----------

  /** Makes the mirror of a root (the reader confirmed it). Files that exist are left as they are. */
  async createMirror(root: string): Promise<void> {
    const mirror = mirrorDirOf(root, this.platform);
    const files: [string, string][] = [
      [this.path.join(mirror, CONFIG_FILE), MIRROR_CONFIG_TEXT],
      [this.path.join(mirror, 'README.md'), MIRROR_README_TEXT],
      [this.path.join(mirror, '.gitattributes'), MIRROR_GITATTRIBUTES_TEXT],
    ];
    const annotations = annotationsDirOf(root, this.platform);
    await this.inMirror(root, [...files.map(([file]) => file), annotations], 'create', async () => {
      await ensureDir(annotations);
      for (const [file, text] of files) {
        const there = await fs.lstat(file).catch((err: unknown) => {
          if (isMissing(err)) return undefined;
          throw err;
        });
        if (!there) await writeFileAtomic(file, text);
      }
    });
    this.log.info(`Made ${mirror}`);
  }

  /** Deletes the mirror of a root (the reader confirmed it) and forgets this machine's bases of its documents. */
  async deleteMirror(root: string): Promise<void> {
    const keys = new Set<string>();
    for (const rel of await this.listSidecars(root, true).catch(this.warned([] as string[], `Could not list the portable annotations of ${root}`))) {
      const docRel = docRelOfSidecar(rel);
      if (docRel) keys.add(this.keyOf(this.refOf(docPathOf(root, docRel, this.platform))));
    }
    for (const [key, ref] of this.known) if (this.placeOf(ref)?.root === root) keys.add(key);
    const mirror = mirrorDirOf(root, this.platform);
    await this.inMirror(root, [mirror], 'remove', () => removeFolder(mirror));
    for (const key of keys) {
      await this.dropBase(key);
      this.lastOurs.delete(key);
    }
    this.listed.delete(this.rootKey(root));
    this.log.info(`Deleted ${mirror}`);
  }

  // ---------- Reading ----------

  private async readSidecar(path: string): Promise<SidecarRead> {
    let stat;
    try {
      stat = await fs.lstat(path);
    } catch (err) {
      if (isMissing(err)) return { state: 'missing' };
      throw err;
    }
    if (!stat.isFile()) return { state: 'damaged', reason: 'it is not a regular file' };
    if (stat.size > MAX_SIDECAR_BYTES) return { state: 'damaged', reason: 'it is larger than 8 MB' };
    const raw = await fs.readFile(path, 'utf8');
    const parsed = parseSidecar(raw);
    if (!parsed.ok) return { state: 'damaged', reason: parsed.reason };
    if (parsed.dropped > 0) this.log.warn(`${parsed.dropped} line(s) of ${path} are not valid annotations and were left out`);
    if (parsed.adjusted > 0) this.log.warn(`${parsed.adjusted} drawing(s) of ${path} were larger than allowed and were simplified or shortened`);
    // Compared with what would be written after a BOM and CRLF are taken away: those alone are no reason to write.
    return { state: 'ok', text: normalizeNewlines(raw), set: parsed.set, newer: parsed.newer };
  }

  /** Whether what was read of a sidecar would take something away: it cannot be read, or it lacks annotations the base has. */
  private loses(read: SidecarRead, base: PortableSet | undefined): boolean {
    if (read.state === 'damaged') return true;
    if (!base || base.lines.length === 0) return false;
    const held = new Set(read.state === 'ok' ? read.set.lines.map(lineKey) : []);
    return base.lines.some((line) => !held.has(lineKey(line)));
  }

  /**
   * Reads a sidecar; when that would take annotations away (see `loses`), waits a moment and
   * reads it again until two reads in a row agree. Git replaces the files of a checkout one
   * after the other: a sidecar caught missing or half written must not count as a deletion.
   */
  private async readSettled(path: string, base: PortableSet | undefined): Promise<SidecarRead> {
    let read = await this.readSidecar(path);
    const wait = this.options.settleMs ?? SETTLE_MS;
    if (wait <= 0) return read;
    for (let tries = 0; tries < SETTLE_TRIES && this.loses(read, base); tries++) {
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
      const again = await this.readSidecar(path);
      const same = again.state === read.state && (again.state !== 'ok' || read.state !== 'ok' || again.text === read.text);
      read = again;
      if (same) break;
    }
    return read;
  }

  private basePathOf(key: string): string {
    return this.path.join(this.options.stateDir, `${key}.base.jsonl`);
  }

  private safetyNetPathOf(key: string): string {
    return this.path.join(this.options.stateDir, `${key}.removed.json`);
  }

  private async readBase(key: string): Promise<{ set: PortableSet; text: string } | undefined> {
    let text: string;
    try {
      text = await fs.readFile(this.basePathOf(key), 'utf8');
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
    const parsed = parseSidecar(text);
    if (!parsed.ok) {
      this.log.warn(`The last synced state of a document (${this.basePathOf(key)}) is unreadable (${parsed.reason}): it is synced as if for the first time`);
      return undefined;
    }
    return { set: parsed.set, text };
  }

  private async keepBase(key: string, set: PortableSet, current?: string): Promise<void> {
    const text = setText(set);
    if (text === '') {
      if (current !== undefined) await removeFile(this.basePathOf(key));
      return;
    }
    if (text !== current) await writeFileAtomic(this.basePathOf(key), text);
  }

  private async dropBase(key: string): Promise<void> {
    await removeFile(this.basePathOf(key));
  }

  /** Whether this machine has synced a document before. */
  async hasBase(ref: DocumentRef): Promise<boolean> {
    return (await this.readBase(this.keyOf(ref)).catch(this.warned(undefined, `Could not read the last synced state of ${ref.uri}`))) !== undefined;
  }

  // ---------- Syncing ----------

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tail = next.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return next;
  }

  /**
   * Syncs one document with its folder copy. Serialized per document; never throws (failures
   * are logged and reported in the outcome). `local`: after a change in the stores, which is when
   * a change of the reader is told apart from an import.
   */
  async sync(ref: DocumentRef, reason: 'open' | 'local' | 'disk' | 'export' = 'open'): Promise<SyncOutcome> {
    const key = this.keyOf(ref);
    this.known.set(key, ref);
    return this.enqueue(key, () => this.syncNow(ref, key, reason)).catch((err: unknown) => {
      this.log.error(`Syncing the portable annotations of ${ref.uri} failed: ${errorText(err)}`);
      return { ...nothing('none'), error: errorText(err) };
    });
  }

  private async syncNow(ref: DocumentRef, key: string, reason: string): Promise<SyncOutcome> {
    const place = this.placeOf(ref);
    if (!place) return nothing('none');
    const mode = await this.modeOf(place.root);
    if (mode === 'none') return nothing('none');
    const { store, glossary } = this.options;
    // Written by a newer version here: neither imported into nor exported.
    if ((await store.isReadOnly(ref)) || (await glossary.isReadOnly(ref))) return nothing(mode);
    const base = await this.readBase(key);
    const sidecar = await this.readSettled(place.sidecar, base?.set);
    if (sidecar.state === 'damaged') {
      this.log.warn(`The portable annotations ${place.sidecar} cannot be read (${sidecar.reason}): nothing of them is used, and nothing is changed`);
      return { ...nothing(mode), damaged: { sidecar: place.sidecar, reason: sidecar.reason } };
    }
    // The whole mirror may have gone while this ran (a branch without it): then nothing is deleted.
    const info = await this.info(place.root);
    if (!info.exists) return nothing('none');
    const theirs = sidecar.state === 'ok' ? sidecar.set : EMPTY_SET;
    const record = await store.get(ref);
    const terms = await glossary.get(ref);
    const ours = portableOf(record, terms);
    const oursText = setText(ours);
    const localChange = reason === 'local' && this.lastOurs.has(key) && this.lastOurs.get(key) !== oursText;
    const merged = mergePortable(base?.set, ours, theirs);

    const applied = await this.apply(ref, key, ours, merged.set, merged.removedThere);
    const newer = sidecar.state === 'ok' && sidecar.newer ? true : (info.format ?? PORTABLE_FORMAT) > PORTABLE_FORMAT;
    const outcome: SyncOutcome = {
      mode,
      changedLocal: applied.changed,
      imported: applied.changed && theirs.lines.length > 0,
      removed: applied.removed,
      wrote: false,
      localChange,
      refused: applied.refused.size,
      ...(newer ? { newer } : {}),
    };
    const after = portableOf(await store.get(ref), await glossary.get(ref));
    this.lastOurs.set(key, setText(after));

    let held = theirs;
    if (mode === 'shared' && !newer) {
      const text = sidecarText(merged.set);
      const onDisk = sidecar.state === 'ok' ? sidecar.text : undefined;
      try {
        if (text === undefined) {
          if (sidecar.state === 'ok') {
            await this.removeSidecarFile(place.root, place.sidecar);
            outcome.wrote = true;
          }
        } else if (onDisk !== text) {
          await this.inMirror(place.root, [place.sidecar], 'shared', () => writeFileAtomic(place.sidecar, text));
          if (sidecar.state === 'missing') this.listed.delete(this.rootKey(place.root));
          outcome.wrote = true;
        }
      } catch (err) {
        // Everything stays here; the base stays too, so the next sync does this again.
        outcome.writeError = errorText(err);
        this.log.error(`Could not save the annotations of ${ref.uri} in ${place.sidecar}: ${outcome.writeError}`);
        return outcome;
      }
      held = merged.set;
    }
    // What could not be taken in is not in the base: otherwise the next sync would take it for
    // something deleted here, and take it out of the folder.
    const baseSet: PortableSet = { lines: held.lines.filter((l) => !applied.refused.has(lineKey(l))), unknown: held.unknown };
    await this.keepBase(key, baseSet, base?.text);
    return outcome;
  }

  /**
   * Makes the stores hold `result`: what differs from ours is added, replaced or deleted through
   * the stores' own methods. Unchanged annotations keep their derived data. Annotations the folder
   * lost go to the safety net first.
   */
  private async apply(
    ref: DocumentRef,
    key: string,
    ours: PortableSet,
    result: PortableSet,
    removedThere: PortableLine[],
  ): Promise<{ changed: boolean; removed: number; refused: Set<string> }> {
    const { store, glossary } = this.options;
    const want = new Map(result.lines.map((l) => [lineKey(l), l]));
    const have = new Map(ours.lines.map((l) => [lineKey(l), l]));
    const put: Record<LineType, PortableLine[]> = { highlight: [], drawing: [], term: [] };
    const drop: Record<LineType, Set<string>> = { highlight: new Set(), drawing: new Set(), term: new Set() };
    for (const [k, line] of want) if (have.get(k)?.text !== line.text) put[line.type].push(line);
    for (const [k, line] of have) if (!want.has(k)) drop[line.type].add(line.id);
    const refused = new Set<string>();
    const count = put.highlight.length + put.drawing.length + put.term.length + drop.highlight.size + drop.drawing.size + drop.term.size;
    if (count === 0) return { changed: false, removed: 0, refused };

    // The safety net first: what the folder took away, exactly as it was here.
    const there = new Set(removedThere.map(lineKey));
    const record = await store.get(ref);
    const terms = await glossary.get(ref);
    const removedAt = this.now().toISOString();
    const entries: RemovedEntry[] = [
      ...record.highlights.filter((h) => there.has(lineKey({ type: 'highlight', id: h.id }))).map((h) => entry(removedAt, 'highlight', h)),
      ...record.drawings.filter((d) => there.has(lineKey({ type: 'drawing', id: d.id }))).map((d) => entry(removedAt, 'drawing', d)),
      ...terms.filter((t) => there.has(lineKey({ type: 'term', id: t.id }))).map((t) => entry(removedAt, 'term', t)),
    ];
    if (entries.length > 0) await this.addToSafetyNet(key, entries);

    let changed = false;
    if (put.highlight.length + put.drawing.length + drop.highlight.size + drop.drawing.size > 0) {
      await store.update(ref, (r) => {
        let touched = false;
        const incoming = new Map(put.highlight.map((l) => [l.id, l]));
        const highlights: Highlight[] = [];
        for (const h of r.highlights) {
          if (drop.highlight.has(h.id)) {
            touched = true;
            continue;
          }
          const line = incoming.get(h.id);
          if (!line) {
            highlights.push(h);
            continue;
          }
          incoming.delete(h.id);
          const fresh = highlightFromValue(line.value);
          if (!fresh) {
            refused.add(lineKey(line));
            highlights.push(h);
            continue;
          }
          highlights.push(keepHighlightState(h, fresh));
          touched = true;
        }
        for (const line of byCreation([...incoming.values()])) {
          const fresh = highlightFromValue(line.value);
          if (!fresh) {
            refused.add(lineKey(line));
            continue;
          }
          highlights.push(fresh);
          touched = true;
        }
        r.highlights = highlights;

        const incomingDrawings = new Map(put.drawing.map((l) => [l.id, l]));
        const drawings: Drawing[] = [];
        for (const d of r.drawings) {
          if (drop.drawing.has(d.id)) {
            touched = true;
            continue;
          }
          const line = incomingDrawings.get(d.id);
          if (!line) {
            drawings.push(d);
            continue;
          }
          incomingDrawings.delete(d.id);
          const fresh = drawingFromValue(line.value);
          if (!fresh) {
            refused.add(lineKey(line));
            drawings.push(d);
            continue;
          }
          drawings.push(keepDrawingStates(d, fresh));
          touched = true;
        }
        for (const line of byCreation([...incomingDrawings.values()])) {
          const fresh = drawingFromValue(line.value);
          if (!fresh || drawings.length >= MAX_DRAWINGS) {
            refused.add(lineKey(line));
            continue;
          }
          drawings.push(fresh);
          touched = true;
        }
        r.drawings = drawings;
        changed ||= touched;
        return touched;
      });
    }
    if (put.term.length + drop.term.size > 0) {
      const incoming = put.term.map((l) => termFromValue(l.value)).filter((t): t is GlossaryTerm => t !== undefined);
      const before = JSON.stringify(await glossary.get(ref));
      const notTaken = await glossary.applyFolder(ref, incoming, [...drop.term]);
      for (const id of notTaken) refused.add(lineKey({ type: 'term', id }));
      for (const line of put.term) if (!incoming.some((t) => t.id === line.id)) refused.add(lineKey(line));
      if (JSON.stringify(await glossary.get(ref)) !== before) changed = true;
    }
    if (refused.size > 0) this.log.warn(`${refused.size} annotation(s) or term(s) of the folder copy of ${ref.uri} could not be taken in (a limit of this document was reached)`);
    return { changed, removed: entries.length, refused };
  }

  // ---------- The safety net ----------

  private async readSafetyNet(key: string): Promise<RemovedEntry[]> {
    let text: string;
    try {
      text = await fs.readFile(this.safetyNetPathOf(key), 'utf8');
    } catch (err) {
      if (isMissing(err)) return [];
      throw err;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.log.warn(`${this.safetyNetPathOf(key)} is not valid JSON: it is started again`);
      return [];
    }
    const raw = (json as { entries?: unknown } | null)?.entries;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (e): e is RemovedEntry =>
        !!e &&
        typeof e === 'object' &&
        typeof (e as RemovedEntry).removedAt === 'string' &&
        ['highlight', 'drawing', 'term'].includes((e as RemovedEntry).type) &&
        !!(e as RemovedEntry).item &&
        typeof (e as RemovedEntry).item === 'object' &&
        typeof (e as RemovedEntry).item.id === 'string',
    );
  }

  /** Keeps at most 500 entries, none older than 30 days. */
  private pruned(entries: RemovedEntry[]): RemovedEntry[] {
    const oldest = this.now().getTime() - SAFETY_NET_DAYS * 24 * 60 * 60 * 1000;
    return entries
      .filter((e) => {
        const at = Date.parse(e.removedAt);
        return Number.isFinite(at) && at >= oldest;
      })
      .sort((a, b) => (a.removedAt < b.removedAt ? -1 : a.removedAt > b.removedAt ? 1 : 0))
      .slice(-MAX_REMOVED_ENTRIES);
  }

  private async keepSafetyNet(key: string, entries: RemovedEntry[]): Promise<void> {
    if (entries.length === 0) await removeFile(this.safetyNetPathOf(key));
    else await writeFileAtomic(this.safetyNetPathOf(key), `${JSON.stringify({ schemaVersion: 1, entries })}\n`);
  }

  private async addToSafetyNet(key: string, added: RemovedEntry[]): Promise<void> {
    await this.keepSafetyNet(key, this.pruned([...(await this.readSafetyNet(key)), ...added]));
  }

  /** What the folder took away from a document, newest first. */
  async removedItems(ref: DocumentRef): Promise<RemovedEntry[]> {
    return this.pruned(await this.readSafetyNet(this.keyOf(ref))).reverse();
  }

  /**
   * Puts back what the folder took away, changed now, so it wins the next merge (and returns to
   * the folder in `shared` mode). A normal local change: it goes through the stores. Returns how
   * many came back.
   */
  async restore(ref: DocumentRef, picked: RemovedEntry[]): Promise<number> {
    const key = this.keyOf(ref);
    return this.enqueue(key, async () => {
      const { store, glossary } = this.options;
      const now = this.now().toISOString();
      const highlights: Highlight[] = [];
      const drawings: Drawing[] = [];
      const terms: GlossaryTerm[] = [];
      for (const { type, item } of picked) {
        const copy = structuredClone(item);
        if (type === 'highlight') {
          const h = sanitizeHighlight(copy);
          if (h) highlights.push({ ...h, updatedAt: now });
        } else if (type === 'drawing') {
          const d = sanitizeDrawing(copy);
          if (d) {
            if (d.binding) d.binding.for = now;
            drawings.push({ ...d, updatedAt: now });
          }
        } else {
          const t = sanitizeTerm(copy);
          if (t) terms.push({ ...t, updatedAt: now });
        }
      }
      let restored = 0;
      if (highlights.length + drawings.length > 0) {
        await store.update(ref, (r) => {
          for (const h of highlights) {
            const i = r.highlights.findIndex((x) => x.id === h.id);
            if (i >= 0) r.highlights[i] = h;
            else r.highlights.push(h);
            restored++;
          }
          for (const d of drawings) {
            const i = r.drawings.findIndex((x) => x.id === d.id);
            if (i >= 0) r.drawings[i] = d;
            else if (r.drawings.length < MAX_DRAWINGS) r.drawings.push(d);
            else continue;
            restored++;
          }
        });
      }
      if (terms.length > 0) restored += terms.length - (await glossary.save(ref, terms));
      const taken = new Set(picked.map((e) => `${e.removedAt}\n${e.type}\n${String(e.item.id)}`));
      const left = (await this.readSafetyNet(key)).filter((e) => !taken.has(`${e.removedAt}\n${e.type}\n${String(e.item.id)}`));
      await this.keepSafetyNet(key, this.pruned(left));
      return restored;
    });
  }

  /** Drops safety-net entries older than 30 days (at activation). */
  async pruneSafetyNets(): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(this.options.stateDir);
    } catch (err) {
      if (isMissing(err)) return;
      throw err;
    }
    for (const name of names) {
      const key = /^([0-9a-f]{64})\.removed\.json$/.exec(name)?.[1];
      if (!key) continue;
      const entries = await this.readSafetyNet(key);
      const kept = this.pruned(entries);
      if (kept.length !== entries.length) await this.keepSafetyNet(key, kept);
    }
  }

  // ---------- Renames and deletions inside VS Code ----------

  private async moveState(fromKey: string, toKey: string, base: boolean): Promise<void> {
    if (fromKey === toKey) return;
    const pairs: [string, string][] = [[this.safetyNetPathOf(fromKey), this.safetyNetPathOf(toKey)]];
    if (base) pairs.push([this.basePathOf(fromKey), this.basePathOf(toKey)]);
    for (const [from, to] of pairs) {
      const exists = await fs.stat(from).then(
        () => true,
        (err: unknown) => {
          if (isMissing(err)) return false;
          throw err;
        },
      );
      if (exists) await moveFile(from, to);
    }
    if (!base) await this.dropBase(fromKey);
  }

  /**
   * A document was renamed or moved inside VS Code (after the stores moved its annotations). Its
   * base and safety net follow; in `shared` mode so does its sidecar. In other modes the mirror is
   * left alone, so the base is dropped (the sidecar stays at the old path: with the base moved, the
   * missing sidecar at the new path would look like a deletion there).
   */
  async renamed(from: DocumentRef, to: DocumentRef): Promise<void> {
    const fromKey = this.keyOf(from);
    const toKey = this.keyOf(to);
    await this.enqueue(fromKey, async () => {
      const a = this.placeOf(from);
      const b = this.placeOf(to);
      if (a && b && a.root === b.root) {
        let moved = false;
        if ((await this.modeOf(a.root)) === 'shared' && a.sidecar !== b.sidecar) {
          try {
            const read = await this.readSidecar(a.sidecar);
            if (read.state !== 'missing') {
              const target = await this.readSidecar(b.sidecar);
              if (target.state === 'missing') await this.inMirror(a.root, [a.sidecar, b.sidecar], 'shared', () => moveFile(a.sidecar, b.sidecar));
              else await this.inMirror(a.root, [a.sidecar], 'shared', () => removeFile(a.sidecar));
              await this.pruneEmptyFolders(a.root, a.sidecar);
              this.listed.delete(this.rootKey(a.root));
              moved = target.state === 'missing';
            }
          } catch (err) {
            this.log.error(`Could not move ${a.sidecar} to ${b.sidecar}: ${errorText(err)}`);
          }
        }
        await this.moveState(fromKey, toKey, moved);
      } else {
        if (a) await this.forgetPlace(a, fromKey);
        await this.moveState(fromKey, toKey, false);
        await this.dropBase(toKey);
      }
      this.known.delete(fromKey);
      this.lastOurs.delete(fromKey);
    });
    if (this.placeOf(to)) await this.sync(to);
  }

  /** A folder was renamed or moved inside VS Code (after the stores moved): every document under it follows. */
  async renamedFolder(fromDir: string, toDir: string): Promise<void> {
    const docs = new Set<string>();
    const fold = (p: string) => (foldsCase(this.platform) ? p.toLowerCase() : p);
    const under = (dir: string, p: string) => isInside(dir, p, this.platform);
    const root = this.options.rootOf(fromDir);
    const rel = root ? relativeDocPath(root, fromDir, this.platform) : undefined;
    if (root && rel) {
      for (const sidecarRel of await this.listSidecars(root, true).catch(this.warned([] as string[], `Could not list the portable annotations of ${root}`))) {
        const docRel = docRelOfSidecar(sidecarRel);
        if (docRel && fold(docRel).startsWith(`${fold(rel)}/`)) docs.add(docPathOf(root, docRel, this.platform));
      }
    }
    for (const ref of this.known.values()) if (ref.fsPath && under(fromDir, ref.fsPath)) docs.add(ref.fsPath);
    // Documents the stores moved (they are under the new folder now): their old place.
    const { store, glossary } = this.options;
    const moved = [...(await store.list()).map((l) => l.record.fsPath), ...(await glossary.list()).map((l) => l.fsPath)];
    for (const path of moved) if (path && under(toDir, path)) docs.add(this.path.join(fromDir, this.path.relative(toDir, path)));
    for (const oldPath of docs) {
      const newPath = this.path.join(toDir, this.path.relative(fromDir, oldPath));
      await this.renamed(this.refOf(oldPath), this.refOf(newPath));
    }
  }

  private async forgetPlace(place: Place, key: string): Promise<void> {
    if ((await this.modeOf(place.root)) === 'shared') {
      try {
        if ((await this.readSidecar(place.sidecar)).state !== 'missing') await this.removeSidecarFile(place.root, place.sidecar);
      } catch (err) {
        this.log.error(`Could not remove ${place.sidecar}: ${errorText(err)}`);
      }
    }
    // Always: a base left behind would make a document that comes back (the recycle bin) look
    // deleted in the folder, and lose its annotations.
    await this.dropBase(key);
    this.lastOurs.delete(key);
  }

  /** A file or folder was deleted inside VS Code: in `shared` mode its sidecars go too; its bases go in every mode. */
  async deleted(fsPath: string): Promise<void> {
    const docs = new Set<string>([fsPath]);
    const root = this.options.rootOf(fsPath);
    const rel = root ? relativeDocPath(root, fsPath, this.platform) : undefined;
    const fold = (p: string) => (foldsCase(this.platform) ? p.toLowerCase() : p);
    if (root && rel) {
      for (const sidecarRel of await this.listSidecars(root, true).catch(this.warned([] as string[], `Could not list the portable annotations of ${root}`))) {
        const docRel = docRelOfSidecar(sidecarRel);
        if (docRel && fold(docRel).startsWith(`${fold(rel)}/`)) docs.add(docPathOf(root, docRel, this.platform));
      }
    }
    for (const ref of this.known.values()) if (ref.fsPath && isInside(fsPath, ref.fsPath, this.platform)) docs.add(ref.fsPath);
    for (const path of docs) {
      const ref = this.refOf(path);
      const key = this.keyOf(ref);
      await this.enqueue(key, async () => {
        const place = this.placeOf(ref);
        if (place) await this.forgetPlace(place, key);
        else await this.dropBase(key);
      });
    }
  }

  // ---------- Sidecars of a root ----------

  /** The sidecars of a root (paths relative to `annotations/`), at most 5,000; cached until `invalidate`. */
  async listSidecars(root: string, fresh = false): Promise<string[]> {
    const cacheKey = this.rootKey(root);
    const cached = this.listed.get(cacheKey);
    if (cached && !fresh) return cached;
    const top = annotationsDirOf(root, this.platform);
    const out: string[] = [];
    const walk = async (dir: string, prefix: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (isMissing(err)) return;
        throw err;
      }
      for (const e of entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))) {
        if (out.length >= MAX_LISTED_SIDECARS) return;
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(this.path.join(dir, e.name), rel);
        else if (e.isFile() && docRelOfSidecar(rel)) out.push(rel);
      }
    };
    if ((await this.info(root)).exists) await walk(top, '');
    this.listed.set(cacheKey, out);
    return out;
  }

  /** Forgets what was listed of a root (the watcher saw a change). */
  invalidate(root?: string): void {
    if (root === undefined) this.listed.clear();
    else this.listed.delete(this.rootKey(root));
  }

  private async exists(path: string): Promise<boolean> {
    try {
      await fs.stat(path);
      return true;
    } catch (err) {
      if (isMissing(err)) return false;
      throw err;
    }
  }

  /** Sidecars of a root whose document does not exist. */
  async orphans(root: string, withCounts = false): Promise<OrphanSidecar[]> {
    const out: OrphanSidecar[] = [];
    for (const rel of await this.listSidecars(root)) {
      const docRel = docRelOfSidecar(rel);
      if (!docRel || (await this.exists(docPathOf(root, docRel, this.platform)))) continue;
      const sidecar = this.path.join(annotationsDirOf(root, this.platform), ...rel.split('/'));
      const orphan: OrphanSidecar = { rel, docRel, sidecar };
      if (withCounts) {
        const read = await this.readSidecar(sidecar).catch(this.warned(undefined, `Could not read ${sidecar}`));
        if (read?.state === 'ok') orphan.count = read.set.lines.length;
      }
      out.push(orphan);
    }
    return out;
  }

  /**
   * For a document with no sidecar, no base and nothing of its own: the one sidecar of its root
   * whose document is gone and had the same file name (a rename outside VS Code). Undefined when
   * there is none, or more than one.
   */
  async findOrphanFor(ref: DocumentRef): Promise<OrphanSidecar | undefined> {
    const place = this.placeOf(ref);
    if (!place || (await this.modeOf(place.root)) === 'none') return undefined;
    if ((await this.readSidecar(place.sidecar)).state !== 'missing' || (await this.hasBase(ref))) return undefined;
    const record = await this.options.store.get(ref);
    if (record.highlights.length > 0 || record.drawings.length > 0 || (await this.options.glossary.get(ref)).length > 0) return undefined;
    const fold = (p: string) => (foldsCase(this.platform) ? p.toLowerCase() : p);
    const name = fold(place.rel.split('/').pop() ?? '');
    const candidates = (await this.orphans(place.root, true)).filter((o) => fold(o.docRel.split('/').pop() ?? '') === name);
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  /**
   * Takes an orphan sidecar for a document: in `shared` mode it is moved to the document's path
   * and synced; otherwise its content is imported as the document's own annotations and the
   * mirror is left alone.
   */
  async adoptOrphan(ref: DocumentRef, orphan: OrphanSidecar): Promise<SyncOutcome> {
    const place = this.placeOf(ref);
    if (!place) return nothing('none');
    const mode = await this.modeOf(place.root);
    if (mode === 'shared') {
      await this.enqueue(place.key, async () => {
        await this.inMirror(place.root, [orphan.sidecar, place.sidecar], 'shared', () => moveFile(orphan.sidecar, place.sidecar));
        await this.pruneEmptyFolders(place.root, orphan.sidecar);
        this.listed.delete(this.rootKey(place.root));
      });
      return this.sync(ref);
    }
    return this.enqueue(place.key, async () => {
      const read = await this.readSidecar(orphan.sidecar);
      if (read.state !== 'ok') return nothing(mode);
      const ours = portableOf(await this.options.store.get(ref), await this.options.glossary.get(ref));
      const merged = mergePortable(undefined, ours, read.set);
      const applied = await this.apply(ref, place.key, ours, merged.set, []);
      return { ...nothing(mode), changedLocal: applied.changed, imported: applied.changed, refused: applied.refused.size };
    });
  }

  /** Removes sidecars of a root (the clean-up command; `shared` mode only). */
  async removeSidecars(root: string, rels: string[]): Promise<number> {
    let removed = 0;
    for (const rel of rels) {
      const sidecar = this.path.join(annotationsDirOf(root, this.platform), ...rel.split('/'));
      await this.removeSidecarFile(root, sidecar);
      removed++;
    }
    return removed;
  }

  /** The glossaries in the sidecars of a root, for documents the stores do not know (never opened here). */
  async folderGlossaries(root: string, localKeys: Set<string>): Promise<{ key: string; uri: string; fsPath: string; terms: GlossaryTerm[] }[]> {
    const out: { key: string; uri: string; fsPath: string; terms: GlossaryTerm[] }[] = [];
    for (const rel of await this.listSidecars(root)) {
      const docRel = docRelOfSidecar(rel);
      if (!docRel) continue;
      const ref = this.refOf(docPathOf(root, docRel, this.platform));
      const key = this.keyOf(ref);
      if (localKeys.has(key)) continue;
      const read = await this.readSidecar(this.path.join(annotationsDirOf(root, this.platform), ...rel.split('/'))).catch(
        this.warned(undefined, `Could not read the portable annotations ${rel} of ${root}`),
      );
      if (read?.state !== 'ok') continue;
      const terms = read.set.lines.filter((l) => l.type === 'term').flatMap((l) => termFromValue(l.value) ?? []);
      if (terms.length > 0) out.push({ key, uri: ref.uri, fsPath: ref.fsPath ?? '', terms });
    }
    return out;
  }

  // ---------- A root becomes shared ----------

  /**
   * Exports every document of a root that has annotations here (and still exists), one after the
   * other. `cancelled` stops after the current document. Returns how many were synced.
   */
  async exportRoot(root: string, progress?: { total?(count: number): void; step?(done: number): void; cancelled?(): boolean }): Promise<number> {
    const { store, glossary } = this.options;
    const refs = new Map<string, DocumentRef>();
    const consider = (fsPath: string | undefined) => {
      if (!fsPath) return;
      const ref = this.refOf(fsPath);
      if (this.placeOf(ref)?.root === root) refs.set(this.keyOf(ref), ref);
    };
    for (const { record } of await store.list()) if (record.highlights.length > 0 || record.drawings.length > 0) consider(record.fsPath);
    for (const listed of await glossary.list()) if (listed.terms.length > 0) consider(listed.fsPath);
    const existing: DocumentRef[] = [];
    for (const ref of refs.values()) if (ref.fsPath && (await this.exists(ref.fsPath))) existing.push(ref);
    progress?.total?.(existing.length);
    let done = 0;
    for (const ref of existing) {
      if (progress?.cancelled?.()) break;
      await this.sync(ref, 'export');
      done++;
      progress?.step?.(done);
      await yieldToLoop();
    }
    return done;
  }

  /** Removes temporary files of atomic writes older than an hour under `annotations/` (in `shared` mode). */
  async cleanStaleTemps(root: string): Promise<number> {
    if ((await this.modeOf(root)) !== 'shared') return 0;
    const top = annotationsDirOf(root, this.platform);
    const stale: string[] = [];
    const oldest = this.now().getTime() - STALE_TEMP_MS;
    let seen = 0;
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (isMissing(err)) return;
        throw err;
      }
      for (const e of entries) {
        if (++seen > MAX_LISTED_SIDECARS * 2) return;
        const full = this.path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else if (e.isFile() && TEMP_NAME.test(e.name)) {
          const stat = await fs.lstat(full).catch(this.warned(undefined, `Could not read ${full}`));
          if (stat && stat.mtimeMs < oldest) stale.push(full);
        }
      }
    };
    await walk(top);
    for (const file of stale) await this.inMirror(root, [file], 'shared', () => removeFile(file));
    if (stale.length > 0) this.log.info(`Removed ${stale.length} unfinished temporary file(s) from ${top}`);
    return stale.length;
  }

  /** Waits for every sync under way. */
  async flush(): Promise<void> {
    await Promise.all([...this.queues.values()]);
  }
}

function nothing(mode: FolderMode): SyncOutcome {
  return { mode, changedLocal: false, imported: false, removed: 0, wrote: false, localChange: false, refused: 0 };
}

function entry(removedAt: string, type: LineType, item: object): RemovedEntry {
  return { removedAt, type, item: structuredClone(item) as Record<string, unknown> };
}

/** New annotations from the folder in the order they were made. */
function byCreation(lines: PortableLine[]): PortableLine[] {
  const created = (l: PortableLine) => String(l.value.createdAt ?? '');
  return [...lines].sort((a, b) => (created(a) < created(b) ? -1 : created(a) > created(b) ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** A new version of a highlight keeps where it was found when it is still about the same text. */
function keepHighlightState(local: Highlight, fresh: Highlight): Highlight {
  const same = JSON.stringify(local.target.selector[0]) === JSON.stringify(fresh.target.selector[0]) && JSON.stringify(local.anchor) === JSON.stringify(fresh.anchor);
  if (!same) return fresh;
  const kept: Highlight = { ...fresh, status: local.status, target: { selector: [fresh.target.selector[0], local.target.selector[1]], hints: local.target.hints } };
  if (local.state) kept.state = local.state;
  return kept;
}

/** A new version of a drawing keeps the states found for its binding when the binding is the same. */
function keepDrawingStates(local: Drawing, fresh: Drawing): Drawing {
  if (local.anchorStates && JSON.stringify(local.binding) === JSON.stringify(fresh.binding)) return { ...fresh, anchorStates: local.anchorStates };
  return fresh;
}
