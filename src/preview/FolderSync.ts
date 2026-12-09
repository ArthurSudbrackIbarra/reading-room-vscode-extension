// What ties the folder copy of the annotations (store/FolderMirror.ts) to VS Code: the reader's
// choices per folder, the watchers of each folder's `.reading-room`, the syncs after a change in
// the stores (debounced), before a viewer gets its annotations and when a sidecar changes on disk,
// the questions and messages, and the commands.
import { relative, sep } from 'node:path';
import * as vscode from 'vscode';
import type { FolderMenuState } from '../shared/messages';
import { TEMP_NAME, docPathOf, docRelOfSidecar, isInside, mirrorDirOf } from '../portable/paths';
import { isTextDrawing, TOOL_NAMES, type Drawing } from '../shared/drawings';
import { FolderMirror, type FolderChoice, type FolderMode, type RemovedEntry, type SyncOutcome } from '../store/FolderMirror';
import type { GlossaryStore, ListedGlossary } from '../store/GlossaryStore';
import type { DocumentRef, HighlightStore } from '../store/HighlightStore';
import { SECTION, readSettings } from '../util/settings';
import type { PreviewPanel } from './PreviewPanel';

const CHOICES_KEY = 'readingRoom.folderChoices';
const NOTICE_KEY = 'readingRoom.folderNoticeShown';
/** A viewer waits this long for its folder's annotations, then opens with what is here (and is refreshed later). */
const OPEN_WAIT_MS = 2000;
const LOCAL_DELAY_MS = 400;
const DISK_DELAY_MS = 300;
const BURST_MS = 1500;
const PROGRESS_FROM = 200;

const PRIVACY = 'Anyone who gets the folder (a clone, a zip file) can read and change them. Your reading markers, zoom and undo history stay on this computer.';

export interface Viewers {
  panelFor(uri: vscode.Uri): PreviewPanel | undefined;
  openPanels(): PreviewPanel[];
  current(): PreviewPanel | undefined;
}

function plural(n: number, noun: string, many = `${noun}s`): string {
  return `${n} ${n === 1 ? noun : many}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function nameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

export class FolderSync implements vscode.Disposable {
  readonly mirror: FolderMirror;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly watchers = new Map<string, { root: string; watcher: vscode.FileSystemWatcher }>();
  private readonly localTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly diskTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly modes = new Map<string, FolderMode>();
  private readonly toldDamaged = new Set<string>();
  private readonly toldCannotWrite = new Set<string>();
  private toldNewer = false;
  private readonly asked = new Set<string>();
  private readonly orphanAsked = new Set<string>();
  private burst?: { since: string; docs: Map<string, { ref: DocumentRef; count: number }>; timer?: ReturnType<typeof setTimeout> };

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.LogOutputChannel,
    store: HighlightStore,
    glossary: GlossaryStore,
    private readonly viewers: () => Viewers | undefined,
  ) {
    this.mirror = new FolderMirror({
      store,
      glossary,
      stateDir: vscode.Uri.joinPath(context.globalStorageUri, 'portable').fsPath,
      log,
      choices: {
        get: (key) => this.choices()[key],
        set: (key, choice) => {
          const next = { ...this.choices() };
          if (choice) next[key] = choice;
          else delete next[key];
          return Promise.resolve(context.globalState.update(CHOICES_KEY, next));
        },
      },
      rootOf: (fsPath) => this.rootOf(fsPath),
      refOf: (fsPath) => {
        const uri = vscode.Uri.file(fsPath);
        return { uri: uri.toString(), scheme: 'file', fsPath: uri.fsPath };
      },
      enabled: () => this.enabled(),
    });
  }

  private choices(): Record<string, FolderChoice> {
    const saved = this.context.globalState.get<Record<string, unknown>>(CHOICES_KEY) ?? {};
    const out: Record<string, FolderChoice> = {};
    for (const [key, value] of Object.entries(saved)) if (value === 'shared' || value === 'private') out[key] = value;
    return out;
  }

  enabled(): boolean {
    return readSettings().portableAnnotations && vscode.workspace.isTrusted;
  }

  /** The innermost workspace folder on disk a path is in. */
  private rootOf(fsPath: string): string | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath));
    return folder && folder.uri.scheme === 'file' ? folder.uri.fsPath : undefined;
  }

  private refFor(uri: vscode.Uri): DocumentRef {
    return { uri: uri.toString(), scheme: uri.scheme, fsPath: uri.scheme === 'file' ? uri.fsPath : undefined };
  }

  private fileRoots(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  }

  // ---------- Start, roots and watchers ----------

  start(): void {
    this.disposables.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => void this.reevaluate()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.reevaluate()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(`${SECTION}.portableAnnotations.enabled`)) void this.reevaluate();
      }),
      vscode.workspace.onDidDeleteFiles((e) => void this.onDelete(e)),
    );
    void this.reevaluate().then(() => this.housekeeping());
  }

  /** At start: safety-net entries older than 30 days go, and so do unfinished temporary files in shared folders. */
  private async housekeeping(): Promise<void> {
    try {
      await this.mirror.pruneSafetyNets();
    } catch (err) {
      this.log.warn(`Could not clean the safety net of portable annotations: ${errorText(err)}`);
    }
    if (!this.enabled()) return;
    for (const root of this.fileRoots()) {
      await this.mirror.cleanStaleTemps(root).catch((err: unknown) => this.log.warn(`Could not remove temporary files from ${mirrorDirOf(root)}: ${errorText(err)}`));
    }
  }

  /** Trust, the setting or the folders changed: watchers, modes and open documents follow. */
  async reevaluate(): Promise<void> {
    const roots = this.enabled() ? this.fileRoots() : [];
    const wanted = new Set(roots.map((r) => this.mirror.rootKey(r)));
    for (const [key, { watcher }] of this.watchers) {
      if (wanted.has(key)) continue;
      watcher.dispose();
      this.watchers.delete(key);
    }
    for (const root of roots) {
      const key = this.mirror.rootKey(root);
      if (this.watchers.has(key)) continue;
      try {
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), '{.reading-room,.reading-room/**}'));
        const on = (uri: vscode.Uri) => this.onDisk(root, uri);
        watcher.onDidCreate(on);
        watcher.onDidChange(on);
        watcher.onDidDelete(on);
        this.watchers.set(key, { root, watcher });
      } catch (err) {
        this.log.warn(`Could not watch ${mirrorDirOf(root)}: ${errorText(err)}`);
      }
    }
    this.mirror.invalidate();
    await this.refreshModes(true);
  }

  /** Tells every viewer whether its folder keeps the annotations; with `syncAll`, or for folders whose mode changed, syncs their open documents. */
  private async refreshModes(syncAll = false): Promise<void> {
    const viewers = this.viewers();
    const changedRoots = new Set<string>();
    for (const root of this.fileRoots()) {
      const key = this.mirror.rootKey(root);
      const mode = await this.mirror.modeOf(root);
      if (this.modes.get(key) !== mode) changedRoots.add(key);
      this.modes.set(key, mode);
    }
    for (const panel of viewers?.openPanels() ?? []) {
      if (panel.isDisposed) continue;
      panel.setFolderMenu(await this.menuFor(panel.uri));
      const ref = this.refFor(panel.uri);
      const place = this.mirror.placeOf(ref);
      if (!place) continue;
      if (syncAll || changedRoots.has(this.mirror.rootKey(place.root))) void this.syncAndReport(ref, 'disk');
    }
  }

  /** A change under a folder's `.reading-room`. */
  private onDisk(root: string, uri: vscode.Uri): void {
    if (uri.scheme !== 'file') return;
    const mirror = mirrorDirOf(root);
    const rel = mirrorRelative(mirror, uri.fsPath);
    if (rel === undefined || TEMP_NAME.test(rel)) return;
    if (rel === '.' || rel === 'config.json') {
      this.mirror.invalidate(root);
      this.debounceDisk(`mode:${root}`, () => this.refreshModes());
      return;
    }
    if (!rel.startsWith('annotations/') && rel !== 'annotations') return;
    this.mirror.invalidate(root);
    const docRel = docRelOfSidecar(rel.slice('annotations/'.length));
    if (docRel) {
      const doc = vscode.Uri.file(docPathOf(root, docRel));
      const panel = this.viewers()?.panelFor(doc);
      // Not open: it syncs when it is opened.
      if (panel) this.debounceDisk(uri.fsPath, () => this.syncAndReport(this.refFor(panel.uri), 'disk'));
      return;
    }
    if (rel.endsWith('.jsonl')) return;
    // A folder of sidecars came or went (a checkout): every open document of the root.
    this.debounceDisk(`all:${root}`, async () => {
      for (const panel of this.viewers()?.openPanels() ?? []) {
        const ref = this.refFor(panel.uri);
        if (this.mirror.placeOf(ref)?.root === root) await this.syncAndReport(ref, 'disk');
      }
    });
  }

  private debounceDisk(key: string, run: () => Promise<unknown>): void {
    clearTimeout(this.diskTimers.get(key));
    this.diskTimers.set(
      key,
      setTimeout(() => {
        this.diskTimers.delete(key);
        void run().catch((err: unknown) => this.log.error(`Following ${key} failed: ${errorText(err)}`));
      }, DISK_DELAY_MS),
    );
  }

  // ---------- Syncs ----------

  /** The stores wrote files of a document (by key): a sync follows, for documents this session knows. */
  changed(key: string): void {
    const ref = this.mirror.knownRef(key);
    if (!ref || !this.enabled()) return;
    clearTimeout(this.localTimers.get(key));
    this.localTimers.set(
      key,
      setTimeout(() => {
        this.localTimers.delete(key);
        void this.syncAndReport(ref, 'local');
      }, LOCAL_DELAY_MS),
    );
  }

  /** Before a viewer gets its annotations: its folder's, merged. Never longer than two seconds; never an error. */
  async beforeOpen(panel: PreviewPanel): Promise<void> {
    const ref = this.refFor(panel.uri);
    if (ref.scheme !== 'file') return;
    this.mirror.remember(ref);
    if (!this.enabled() || !this.mirror.placeOf(ref)) return;
    const run = this.syncAndReport(ref, 'open', false);
    let late = false;
    const timer = new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), OPEN_WAIT_MS));
    const first = await Promise.race([run.then(() => 'done' as const), timer]);
    if (first === 'late') {
      late = true;
      this.log.info(`The portable annotations of ${ref.uri} take long: the viewer opens with what is on this computer`);
      void run.then((outcome) => {
        if (late && outcome.changedLocal && !panel.isDisposed) void panel.reloadHighlights();
      });
    }
    void run.then(() => this.offerOrphan(panel));
  }

  private async syncAndReport(ref: DocumentRef, reason: 'open' | 'local' | 'disk' | 'export', refresh = true): Promise<SyncOutcome> {
    const outcome = await this.mirror.sync(ref, reason);
    try {
      this.report(ref, outcome);
      if (refresh && outcome.changedLocal) {
        const panel = this.viewers()?.panelFor(vscode.Uri.parse(ref.uri));
        if (panel && !panel.isDisposed) await panel.reloadHighlights();
      }
    } catch (err) {
      this.log.error(`After syncing ${ref.uri}: ${errorText(err)}`);
    }
    return outcome;
  }

  private report(ref: DocumentRef, outcome: SyncOutcome): void {
    const place = this.mirror.placeOf(ref);
    if (!place) return;
    const file = nameOf(place.rel);
    const folder = nameOf(place.root);
    if (outcome.damaged && !this.toldDamaged.has(place.sidecar)) {
      this.toldDamaged.add(place.sidecar);
      const sidecar = outcome.damaged.sidecar;
      void vscode.window
        .showWarningMessage(`Reading Room could not read the portable annotations of ${file} in ${folder}/.reading-room. Your own annotations are not affected.`, 'Open the File')
        .then((choice) => {
          if (choice) void vscode.window.showTextDocument(vscode.Uri.file(sidecar), { preview: false });
        });
    }
    if (outcome.writeError && !this.toldCannotWrite.has(place.root)) {
      this.toldCannotWrite.add(place.root);
      void vscode.window.showWarningMessage(`Reading Room could not save portable annotations in ${folder}/.reading-room: ${outcome.writeError}. They are kept on this computer.`);
    }
    if (outcome.newer && !this.toldNewer) {
      this.toldNewer = true;
      void vscode.window.showInformationMessage(
        `The portable annotations of "${folder}" were saved by a newer version of Reading Room. They are shown, but yours are not saved there until you update the extension.`,
      );
    }
    if (outcome.removed > 0) this.addToBurst(ref, outcome.removed);
    if (outcome.mode === 'undecided' && outcome.imported) void this.noticeOnce(place.root);
    if (outcome.mode === 'undecided' && outcome.localChange) void this.askOnce(place.root);
  }

  /** The first time a folder with portable annotations gives some to a document: said once per folder, ever. */
  private async noticeOnce(root: string): Promise<void> {
    const key = this.mirror.rootKey(root);
    const shown = this.context.globalState.get<string[]>(NOTICE_KEY) ?? [];
    if (shown.includes(key)) return;
    await this.context.globalState.update(NOTICE_KEY, [...shown, key]);
    void vscode.window.showInformationMessage(
      `"${nameOf(root)}" has portable annotations (.reading-room), and Reading Room shows them. Yours stay on this computer unless you make them portable too.`,
    );
  }

  /** The reader annotated in a folder with portable annotations and did not decide: asked once per session. */
  private async askOnce(root: string): Promise<void> {
    const key = this.mirror.rootKey(root);
    if (this.asked.has(key)) return;
    this.asked.add(key);
    const choice = await vscode.window.showInformationMessage(
      `"${nameOf(root)}" has portable annotations (.reading-room), which anyone with the folder can read. Make yours portable too?`,
      'Make Mine Portable',
      'Keep Mine Private',
    );
    if ((await this.mirror.modeOf(root)) !== 'undecided') return;
    if (choice === 'Make Mine Portable') await this.becomeShared(root);
    else if (choice === 'Keep Mine Private') {
      await this.mirror.setChoice(root, 'private');
      await this.refreshModes();
    }
  }

  // ---------- Removals and the safety net ----------

  private addToBurst(ref: DocumentRef, count: number): void {
    this.burst ??= { since: new Date(Date.now() - 60_000).toISOString(), docs: new Map() };
    const key = this.mirror.keyOf(ref);
    const known = this.burst.docs.get(key);
    this.burst.docs.set(key, { ref, count: (known?.count ?? 0) + count });
    clearTimeout(this.burst.timer);
    this.burst.timer = setTimeout(() => void this.tellBurst(), BURST_MS);
  }

  private async tellBurst(): Promise<void> {
    const burst = this.burst;
    this.burst = undefined;
    if (!burst || burst.docs.size === 0) return;
    const docs = [...burst.docs.values()];
    const total = docs.reduce((sum, d) => sum + d.count, 0);
    const message =
      docs.length === 1
        ? `Reading Room removed ${plural(total, 'annotation')} of ${nameOf(docs[0].ref.fsPath ?? docs[0].ref.uri)} because the portable annotations (.reading-room) no longer have them.`
        : `Reading Room removed ${plural(total, 'annotation')} from ${docs.length} documents because the portable annotations (.reading-room) no longer have them.`;
    const choice = await vscode.window.showInformationMessage(message, 'Restore');
    if (choice !== 'Restore') return;
    for (const { ref } of docs) {
      try {
        const entries = (await this.mirror.removedItems(ref)).filter((e) => e.removedAt >= burst.since);
        if (entries.length === 0) continue;
        await this.mirror.restore(ref, entries);
        await this.reloadViewer(ref);
      } catch (err) {
        this.log.error(`Restoring the annotations of ${ref.uri} failed: ${errorText(err)}`);
        void vscode.window.showErrorMessage(`Reading Room could not restore the annotations of ${nameOf(ref.fsPath ?? ref.uri)}: ${errorText(err)}`);
      }
    }
  }

  private async reloadViewer(ref: DocumentRef): Promise<void> {
    const panel = this.viewers()?.panelFor(vscode.Uri.parse(ref.uri));
    if (panel && !panel.isDisposed) await panel.reloadHighlights();
  }

  /** Command: put back annotations of the active document that its portable annotations took away. */
  async restoreRemoved(): Promise<void> {
    const panel = this.viewers()?.current();
    if (!panel) {
      void vscode.window.showInformationMessage('Open a document in the viewer first (a Markdown, text or PDF file).');
      return;
    }
    const ref = this.refFor(panel.uri);
    const entries = await this.mirror.removedItems(ref);
    const file = nameOf(panel.uri.path);
    if (entries.length === 0) {
      void vscode.window.showInformationMessage(
        `Reading Room has nothing to restore for ${file}: no annotation was removed because of its portable annotations in the last 30 days.`,
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(
      entries.map((e) => ({ label: describeRemoved(e), description: `removed ${new Date(e.removedAt).toLocaleString()}`, entry: e })),
      { canPickMany: true, title: `Restore annotations of ${file} removed because of its portable annotations`, placeHolder: 'Pick what to put back (newest first)' },
    );
    if (!picked || picked.length === 0) return;
    const restored = await this.mirror.restore(
      ref,
      picked.map((p) => p.entry),
    );
    await this.reloadViewer(ref);
    void vscode.window.showInformationMessage(`Restored ${plural(restored, 'annotation')} of ${file}.`);
  }

  // ---------- Renames and deletions ----------

  /** After the stores moved a renamed document or folder (PreviewManager.onRename). */
  async renamed(oldUri: vscode.Uri, newUri: vscode.Uri, isDirectory: boolean): Promise<void> {
    if (oldUri.scheme !== 'file' || newUri.scheme !== 'file' || !this.enabled()) return;
    try {
      if (isDirectory) await this.mirror.renamedFolder(oldUri.fsPath, newUri.fsPath);
      else {
        const to = this.refFor(newUri);
        this.mirror.remember(to);
        await this.mirror.renamed(this.refFor(oldUri), to);
      }
    } catch (err) {
      this.log.error(`Could not move the portable annotations of ${oldUri.toString()}: ${errorText(err)}`);
    }
  }

  private async onDelete(e: vscode.FileDeleteEvent): Promise<void> {
    if (!this.enabled()) return;
    for (const uri of e.files) {
      if (uri.scheme !== 'file') continue;
      await this.mirror.deleted(uri.fsPath).catch((err: unknown) => this.log.error(`Could not follow the deletion of ${uri.toString()}: ${errorText(err)}`));
    }
  }

  /** A document without annotations whose old sidecar is still in the folder (renamed outside VS Code): asked once per session. */
  private async offerOrphan(panel: PreviewPanel): Promise<void> {
    try {
      const ref = this.refFor(panel.uri);
      const key = this.mirror.keyOf(ref);
      if (this.orphanAsked.has(key) || !this.enabled()) return;
      const orphan = await this.mirror.findOrphanFor(ref);
      if (!orphan) return;
      this.orphanAsked.add(key);
      const file = nameOf(panel.uri.path);
      const choice = await vscode.window.showInformationMessage(
        `${file} has no portable annotations, but .reading-room has some for ${orphan.docRel}, which no longer exists. Use them for this file?`,
        'Use Them',
        'Not Now',
      );
      if (choice !== 'Use Them' || panel.isDisposed) return;
      const outcome = await this.mirror.adoptOrphan(ref, orphan);
      this.report(ref, outcome);
      await panel.reloadHighlights();
    } catch (err) {
      this.log.error(`Looking for the portable annotations of a renamed file failed: ${errorText(err)}`);
    }
  }

  // ---------- Turning it on and off ----------

  /** The root a command is about: the active document's, else one picked. */
  private async pickRoot(purpose: string, filter?: (root: string) => Promise<boolean>): Promise<string | undefined> {
    if (!readSettings().portableAnnotations) {
      void vscode.window.showInformationMessage('Portable annotations are turned off (the setting "Reading Room: Portable Annotations: Enabled").');
      return undefined;
    }
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage('Portable annotations work only in a trusted folder. Trust it first (Manage Workspace Trust).');
      return undefined;
    }
    const panel = this.viewers()?.current();
    const active = panel ? this.mirror.placeOf(this.refFor(panel.uri))?.root : undefined;
    if (active && (!filter || (await filter(active)))) return active;
    const roots: string[] = [];
    for (const root of this.fileRoots()) if (!filter || (await filter(root))) roots.push(root);
    if (roots.length === 0) {
      void vscode.window.showInformationMessage(
        filter
          ? 'None of the open folders has your portable annotations turned on.'
          : 'Portable annotations are saved in a workspace folder (open in VS Code, and trusted). Open a folder first, with File > Open Folder.',
      );
      return undefined;
    }
    if (roots.length === 1) return roots[0];
    const pick = await vscode.window.showQuickPick(
      roots.map((root) => ({ label: nameOf(root), description: root, root })),
      { title: purpose, placeHolder: 'Pick the workspace folder' },
    );
    return pick?.root;
  }

  /** Command: turn on portable annotations for a workspace folder (saved in its `.reading-room`). */
  async turnOn(rootArg?: string): Promise<void> {
    const root = rootArg ?? (await this.pickRoot('Turn on portable annotations for a workspace folder'));
    if (!root) return;
    const name = nameOf(root);
    try {
      const mode = await this.mirror.modeOf(root);
      if (mode === 'shared') {
        void vscode.window.showInformationMessage(`Portable annotations are already on for "${name}": yours are saved in its .reading-room folder.`);
        return;
      }
      if (mode === 'none') {
        const answer = await vscode.window.showInformationMessage(
          `Turn on portable annotations for "${name}"?`,
          {
            modal: true,
            detail: `Reading Room will create a .reading-room folder at the root of the workspace folder "${name}" (${root}) and save a copy of your highlights, notes, drawings, text boxes and glossaries of the documents inside it there, so they travel with the folder: in git, a synced folder or a zip file. ${PRIVACY}`,
          },
          'Turn On',
        );
        if (answer !== 'Turn On') return;
        await this.mirror.createMirror(root);
        if (!(await this.mirror.info(root)).exists) {
          const problem = (await this.mirror.info(root)).problem ?? 'it could not be made';
          void vscode.window.showErrorMessage(`Reading Room could not turn on portable annotations for "${name}": its .reading-room is not usable (${problem}).`);
          return;
        }
      } else {
        const answer = await vscode.window.showInformationMessage(
          `Make your annotations portable in "${name}" too?`,
          {
            modal: true,
            detail: `The workspace folder "${name}" (${root}) has portable annotations in its .reading-room folder. Reading Room will save a copy of your highlights, notes, drawings, text boxes and glossaries of its documents there too. ${PRIVACY}`,
          },
          'Make Mine Portable',
        );
        if (answer !== 'Make Mine Portable') return;
      }
      await this.becomeShared(root);
    } catch (err) {
      this.log.error(`Turning on portable annotations for ${root} failed: ${errorText(err)}`);
      void vscode.window.showErrorMessage(`Reading Room could not turn on portable annotations for "${name}": ${errorText(err)}`);
    }
  }

  /** The reader's annotations of a root are portable from now on: the first export. */
  private async becomeShared(root: string): Promise<void> {
    await this.mirror.setChoice(root, 'shared');
    this.mirror.invalidate(root);
    await this.refreshModes();
    // Open documents first, then everything the stores have of this folder.
    for (const panel of this.viewers()?.openPanels() ?? []) {
      const ref = this.refFor(panel.uri);
      if (this.mirror.placeOf(ref)?.root === root) await this.syncAndReport(ref, 'export');
    }
    let finish: (() => void) | undefined;
    let step: ((done: number) => void) | undefined;
    let cancelled = false;
    try {
      await this.mirror.exportRoot(root, {
        total: (count) => {
          if (count <= PROGRESS_FROM) return;
          void vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Reading Room: saving portable annotations in "${nameOf(root)}"`, cancellable: true },
            (progress, token) => {
              token.onCancellationRequested(() => (cancelled = true));
              let last = 0;
              step = (done) => {
                progress.report({ message: `${done} of ${count} documents`, increment: ((done - last) * 100) / count });
                last = done;
              };
              return new Promise<void>((resolve) => (finish = resolve));
            },
          );
        },
        step: (done) => step?.(done),
        cancelled: () => cancelled,
      });
    } finally {
      finish?.();
    }
    if (cancelled) this.log.info(`Saving the portable annotations in ${root} was cancelled: the rest is saved when those documents are opened`);
  }

  /** Command: turn off portable annotations for a workspace folder. */
  async turnOff(rootArg?: string): Promise<void> {
    const root = rootArg ?? (await this.pickRoot('Turn off portable annotations for a workspace folder', async (r) => (await this.mirror.info(r)).exists));
    if (!root) return;
    const name = nameOf(root);
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Keep mine private from now on', detail: 'The .reading-room folder stays as it is. Its annotations are still shown.', action: 'private' as const },
        { label: 'Delete the .reading-room folder…', detail: 'Your annotations stay on this computer.', action: 'delete' as const },
      ],
      { title: `Turn off portable annotations for "${name}"` },
    );
    if (!pick) return;
    try {
      if (pick.action === 'private') {
        await this.mirror.setChoice(root, 'private');
        await this.refreshModes();
        return;
      }
      const answer = await vscode.window.showWarningMessage(
        `Delete the .reading-room folder of "${name}"?`,
        {
          modal: true,
          detail:
            'Your annotations stay on this computer. The copy in the folder is deleted for good, for everyone who gets the folder from now on (if the folder is in git, its history still has it).',
        },
        'Delete',
      );
      if (answer !== 'Delete') return;
      await this.mirror.deleteMirror(root);
      await this.mirror.setChoice(root, undefined);
      await this.refreshModes();
    } catch (err) {
      this.log.error(`Turning off portable annotations for ${root} failed: ${errorText(err)}`);
      void vscode.window.showErrorMessage(`Reading Room could not turn off portable annotations for "${name}": ${errorText(err)}`);
    }
  }

  /** The entry of More: on runs `turnOn`, off runs `turnOff`, for the viewer's workspace folder. */
  async toggle(panel: PreviewPanel): Promise<void> {
    const place = this.mirror.placeOf(this.refFor(panel.uri));
    if (!place || !this.enabled()) return;
    if ((await this.mirror.modeOf(place.root)) === 'shared') await this.turnOff(place.root);
    else await this.turnOn(place.root);
  }

  /** Command: remove sidecars whose document is gone (shared mode only). */
  async removeMissing(): Promise<void> {
    const root = await this.pickRoot('Remove portable annotations of missing files', async (r) => (await this.mirror.modeOf(r)) === 'shared');
    if (!root) return;
    try {
      const orphans = await this.mirror.orphans(root, true);
      if (orphans.length === 0) {
        void vscode.window.showInformationMessage(`Every file in .reading-room of "${nameOf(root)}" belongs to a document that exists.`);
        return;
      }
      const picked = await vscode.window.showQuickPick(
        orphans.map((o) => ({ label: o.docRel, description: o.count === undefined ? 'cannot be read' : plural(o.count, 'annotation'), orphan: o })),
        { canPickMany: true, title: `Portable annotations of missing files in "${nameOf(root)}"`, placeHolder: 'Pick the ones to remove from .reading-room' },
      );
      if (!picked || picked.length === 0) return;
      const removed = await this.mirror.removeSidecars(
        root,
        picked.map((p) => p.orphan.rel),
      );
      void vscode.window.showInformationMessage(`Removed the portable annotations of ${plural(removed, 'missing file')}.`);
    } catch (err) {
      this.log.error(`Removing portable annotations in ${root} failed: ${errorText(err)}`);
      void vscode.window.showErrorMessage(`Reading Room could not remove the portable annotations: ${errorText(err)}`);
    }
  }

  // ---------- For the viewers ----------

  /** What the entry of More shows for a document. */
  async menuFor(uri: vscode.Uri): Promise<FolderMenuState> {
    if (!this.enabled()) return { available: false, kept: false };
    const place = this.mirror.placeOf(this.refFor(uri));
    if (!place) return { available: false, kept: false };
    return { available: true, kept: (await this.mirror.modeOf(place.root)) === 'shared' };
  }

  /** The glossaries in the folder of a document, for documents never opened here (Import glossary terms…). */
  async folderGlossaries(uri: vscode.Uri, localKeys: Set<string>): Promise<ListedGlossary[]> {
    const place = this.mirror.placeOf(this.refFor(uri));
    if (!place || (await this.mirror.modeOf(place.root)) === 'none') return [];
    try {
      return await this.mirror.folderGlossaries(place.root, localKeys);
    } catch (err) {
      this.log.warn(`Could not read the glossaries kept in ${mirrorDirOf(place.root)}: ${errorText(err)}`);
      return [];
    }
  }

  /** Runs the pending syncs now (deactivation). */
  async flush(): Promise<void> {
    try {
      const pending = [...this.localTimers.entries()];
      for (const [key, timer] of pending) {
        clearTimeout(timer);
        this.localTimers.delete(key);
        const ref = this.mirror.knownRef(key);
        if (ref) await this.mirror.sync(ref, 'local');
      }
      await this.mirror.flush();
    } catch (err) {
      this.log.error(`Finishing the syncs with the folders failed: ${errorText(err)}`);
    }
  }

  dispose(): void {
    for (const timer of [...this.localTimers.values(), ...this.diskTimers.values()]) clearTimeout(timer);
    this.localTimers.clear();
    this.diskTimers.clear();
    clearTimeout(this.burst?.timer);
    for (const { watcher } of this.watchers.values()) watcher.dispose();
    this.watchers.clear();
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}

/** A path relative to the mirror, with `/` (`.` for the mirror itself), or undefined when it is not in it. */
function mirrorRelative(mirror: string, target: string): string | undefined {
  if (!isInside(mirror, target, process.platform, true)) return undefined;
  const rel = relative(mirror, target).split(sep).join('/');
  return rel === '' ? '.' : rel;
}

/** How a removed item is listed: what it is, and a little of its text. */
function describeRemoved(e: RemovedEntry): string {
  const excerpt = (text: unknown) => {
    const line = String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    return line.length > 60 ? `${line.slice(0, 59)}…` : line;
  };
  if (e.type === 'term') return `Term: ${excerpt(e.item.term)}`;
  if (e.type === 'highlight') {
    const quote = (e.item.target as { selector?: { exact?: string }[] } | undefined)?.selector?.[0]?.exact;
    return `Highlight: "${excerpt(quote)}"`;
  }
  const drawing = e.item as unknown as Drawing;
  if (isTextDrawing(drawing)) return `Text box: "${excerpt(drawing.text)}"`;
  return `Drawing: ${TOOL_NAMES[drawing.tool] ?? 'shape'} on page ${Number(drawing.pageIndex) + 1}`;
}
