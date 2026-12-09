// Viewer webview entry point. './pdfjs' must stay the first import (see pdfjs.ts).
import { startWorker } from './pdfjs';
import { Viewer, type ViewLocation } from './viewer';
import { HighlightController } from './highlights';
import { ReadingMarkerController } from './marker';
import { AnchoringController, type PreparedDocument, type RenderInfo } from './anchoring';
import { massOrphanMessage, summaryMessage, type RunResult } from '../src/anchoring/runs';
import { DarkPages } from './darkPages';
import { PageLayers } from './pageLayers';
import { FileLinkLayer } from './fileLinks';
import { Toolbar } from './toolbar';
import {
  Banner,
  DrawingPopover,
  HighlightPopover,
  MOD_KEY,
  MarkerPopover,
  NoteTooltip,
  SelectionBar,
  Sidebar,
  StatusOverlay,
  TextPopover,
  Toast,
  type Attachment,
  type InkView,
} from './panels';
import { MAX_HISTORY_STEPS } from '../src/shared/history';
import { UndoStack, type EditOp, type HighlightChanges } from './undo';
import { ReadingSounds, canPlaySounds, type SoundSource } from './sounds';
import { DrawingController, type DrawingMode } from './drawings';
import { DrawingBar, GlossaryTray, HighlightTray, HintTray, SelectTray, TOOL_KEYS, TextBar, TranslateTray } from './drawingBar';
import { TranslationPopover } from './translate';
import { DefinePopover, GlossaryController, TermPopover } from './glossary';
import { MAX_TERMS, MAX_TERM_LENGTH, cleanDefinition, cleanTerm, occursIn, termKey, type GlossaryTerm } from '../src/shared/glossary';
import { menu } from './menu';
import { ColorPicker } from './colorPicker';
import { h } from './dom';
import { getState, log, post, setState } from './vscodeApi';
import type { DrawStyle, HostToViewer, ViewerCommand } from '../src/shared/messages';
import {
  DEFAULT_TEXT_STYLE,
  TOOL_NAMES,
  applyTextStyle,
  isInkDrawing,
  isTextDrawing,
  textStyleOf,
  type Drawing,
  type DrawingTool,
  type InkDrawing,
  type TextBoxStyle,
  type TextDrawing,
  type TextStyle,
} from '../src/shared/drawings';
import { CHAR_STYLES, PLAIN } from '../src/shared/richText';
import { CLIP_MIME, decodeClip, encodeClip } from '../src/shared/selection';
import { AUTO, CONTEXT_CHARS, MAX_TRANSLATE_CHARS, type TranslateLanguage } from '../src/shared/translate';
import { MAX_NOTE_LENGTH, type Highlight } from '../src/shared/types';
import { DEFAULT_CHOICES, DEFAULT_SOUND, DEFAULT_VOLUME } from '../src/shared/sounds';
import { DEFAULT_COLOR, DEFAULT_ZOOM, type DocumentKind, type HighlightColor, type PageTheme, type ReadingMarker, type ZoomValue } from '../src/shared/types';

interface Config {
  kind?: DocumentKind;
  worker: string;
  cmaps: string;
  standardFonts: string;
  wasm: string;
  /** Built-in reading sounds included in this build. */
  sounds?: SoundSource[];
}

/** What the first load says before the name of the file is known. */
const LOADING_MESSAGE: Record<DocumentKind, string> = {
  markdown: 'Opening the Markdown file…',
  text: 'Opening the text file…',
  pdf: 'Opening the PDF…',
};

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

function isTextField(el: Element | null): boolean {
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color'].includes(el.type);
  return el instanceof HTMLElement && el.isContentEditable;
}

function narrowPanel(): boolean {
  return window.matchMedia('(max-width: 760px)').matches;
}

/** A pasted copy on the page of its original goes this far (points) down and to the right, and the next one as far again. */
const PASTE_STEP = 12;

/**
 * A document with more pages than this is put on screen before its text is read (when nothing is
 * on screen yet): reading the text of every page takes about a second per hundred pages. Smaller
 * ones are read first, so their annotations are there with their pages.
 */
const SHOW_FIRST_PAGES = 40;

/** What an undo step of a text style change says. */
function formatLabel(patch: Partial<TextStyle>): string {
  if (patch.color !== undefined) return 'Change text color';
  if (patch.size !== undefined) return 'Change text size';
  if (patch.align !== undefined) return 'Align text';
  if (patch.bold !== undefined) return patch.bold ? 'Bold text' : 'Remove bold';
  if (patch.italic !== undefined) return patch.italic ? 'Italicize text' : 'Remove italics';
  if (patch.underline !== undefined) return patch.underline ? 'Underline text' : 'Remove underline';
  return 'Format text box';
}

/** The label of an undo step that changed several drawings or text boxes at once: "Bold text (3 text boxes)". */
function groupLabel(label: string, changed: Drawing[]): string {
  if (changed.length < 2) return label;
  return `${label} (${changed.length} ${isTextDrawing(changed[0]) ? 'text boxes' : 'drawings'})`;
}

/** "Draw a rectangle", "Draw an arrow", "Draw freehand": what an undo step of a new drawing undoes. */
function drawLabel(tool: DrawingTool): string {
  if (tool === 'pen') return 'Draw freehand';
  const name = TOOL_NAMES[tool].toLowerCase();
  return `Draw ${/^[aeiou]/.test(name) ? 'an' : 'a'} ${name}`;
}

class App {
  private readonly kind: DocumentKind;
  private readonly toolbar: Toolbar;
  private readonly sidebar: Sidebar;
  private readonly banner = new Banner();
  private readonly status = new StatusOverlay();
  private readonly toast = new Toast();
  private readonly progress = h('div', { class: 'mpv-progress', hidden: true });
  private readonly container: HTMLDivElement;
  private readonly viewer: Viewer;
  private readonly layers: PageLayers;
  private readonly darkPages?: DarkPages;
  private readonly highlights: HighlightController;
  private readonly marker: ReadingMarkerController;
  private readonly popover: HighlightPopover;
  private readonly markerPopover: MarkerPopover;
  private readonly noteTooltip = new NoteTooltip();
  private readonly selectionBar: SelectionBar;
  private readonly drawings: DrawingController;
  private readonly highlightTray: HighlightTray;
  private readonly drawingBar: DrawingBar;
  private readonly textBar: TextBar;
  private readonly selectTray: SelectTray;
  private readonly translateTray: TranslateTray;
  private readonly translation: TranslationPopover;
  private readonly glossary: GlossaryController;
  private readonly glossaryTray: GlossaryTray;
  private readonly termPopover: TermPopover;
  private readonly definePopover: DefinePopover;
  private readonly markerTray: HintTray;
  private readonly drawingPopover: DrawingPopover;
  private readonly textPopover: TextPopover;
  private readonly colorPicker = new ColorPicker();
  private readonly undoStack = new UndoStack(MAX_HISTORY_STEPS, (change) => {
    this.showUndo();
    // The host keeps the history on disk, so it is still there when this tab is opened again.
    if (change && !this.readOnly) post({ type: 'history', change });
  });
  private readonly sounds?: ReadingSounds;
  /** Show how drawing works the first time draw mode turns on (once per VS Code session). */
  private drawHint = false;
  /** The same for text mode. (The select tool and the marker say what to do in their trays.) */
  private textHint = false;
  /** The drawings and text boxes copied last in this viewer (`text`: what went to the clipboard as text with them). */
  private clip?: { json: string; text: string; cut: boolean };
  /** The last paste: the next one of the same copy on the same page goes a step further. */
  private pasteRun?: { json: string; page: number; steps: number };
  /** Set by the copy and paste handlers, for the buttons that ask the browser to copy or paste. */
  private copyHandled = false;
  private pasteHandled = false;
  private cutNext = false;
  /** The style new text boxes get (the last one picked). */
  private textStyle: TextStyle = { ...DEFAULT_TEXT_STYLE };
  /** The translate tool: selecting text translates it. */
  private translateActive = false;
  /** The glossary tool: selecting a word or a phrase defines it. */
  private glossaryActive = false;
  /** The reader's choice in More: selecting text opens nothing (the selection bar stays away). */
  private quietSelection = false;
  private languages: TranslateLanguage[] = [];
  /** The language of the text (`AUTO`: told from the text) and the one it is translated into. */
  private translateFrom: string = AUTO;
  private translateTo = 'en';
  private translateSeq = 0;
  /** What the translation popover is about: the text sent, and where it is from (a range of the text shown, or a highlight). */
  private translating?: { requestId: number; text: string; context: string; range?: [number, number]; highlightId?: string; detected?: string };

  private uri = '';
  private fileName = '';
  private color: HighlightColor = DEFAULT_COLOR;
  private theme: PageTheme = 'light';
  private toolActive = false;
  private persistedZoom: ZoomValue = DEFAULT_ZOOM;
  private zoomTimer?: ReturnType<typeof setTimeout>;
  private stateTimer?: ReturnType<typeof setTimeout>;
  private hasDocument = false;
  private restoredLocation = false;
  private passwordCancelled = false;
  private loading: Promise<void> = Promise.resolve();
  private initialized = false;
  private readonly anchoring: AnchoringController;
  /** Storing drawings is asynchronous (they are bound to what they cover): one after the other. */
  private drawingCommits: Promise<void> = Promise.resolve();
  /** The banner on screen says that most annotations are missing from this version. */
  private orphanBanner = false;
  private readOnly = false;
  private readonly early: HostToViewer[] = [];
  /** The document on screen is the first part of a long one: the rest is still being converted. */
  private partial = false;
  /** The pages of a large document are on screen and its text is still being read: the tools wait for it. */
  private reading = false;
  /**
   * Set from the first PDF on screen until the reader was taken to where they stopped: where they
   * were put meanwhile (`top`), and the place a restored panel was left at when the pages shown
   * so far end before it (`restore`).
   */
  private placing?: { top: number; restore?: ViewLocation };
  /** Under the last page of the first part of a long document: more is coming. */
  private readonly moreNote = h(
    'div',
    { class: 'mpv-more', role: 'status', hidden: true },
    h('span', { class: 'mpv-spinner mpv-spinner-sm', 'aria-hidden': 'true' }),
    h('span', { class: 'mpv-label', text: 'The rest of the document is being converted…' }),
  );

  constructor(
    root: HTMLElement,
    private readonly config: Config,
  ) {
    this.kind = config.kind ?? 'markdown';
    document.body.dataset.kind = this.kind;
    this.toolbar = new Toolbar({
      toggleList: () => this.setListOpen(!this.sidebar.open, true),
      previousPage: () => this.viewer.previousPage(),
      nextPage: () => this.viewer.nextPage(),
      goToPage: (n) => this.viewer.goToPage(n),
      zoomIn: () => this.viewer.zoomIn(),
      zoomOut: () => this.viewer.zoomOut(),
      setZoom: (z) => this.viewer.applyZoom(z),
      toggleTool: () => this.setTool(!this.toolActive, true),
      toggleDrawing: () => this.setMode(this.drawings.active ? 'off' : 'draw'),
      toggleText: () => this.setMode(this.drawings.textActive ? 'off' : 'text'),
      toggleSelect: () => this.setMode(this.drawings.selecting ? 'off' : 'select'),
      toggleTranslate: () => this.setTranslate(!this.translateActive),
      toggleGlossary: () => this.setGlossary(!this.glossaryActive),
      importGlossary: () => this.command('importGlossary'),
      undo: () => this.undoOrRedo(true),
      placeMarker: () => this.toggleMarkerPlacement(),
      goToMarker: () => this.goToMarker(),
      removeMarker: () => this.removeMarker(),
      toggleSounds: (anchor) => this.sounds?.toggle(anchor),
      toggleTheme: () => this.command('toggleTheme'),
      refresh: () => this.command('refresh'),
      toggleFullView: () => this.command('toggleFullView'),
      toggleQuietSelection: () => this.toggleQuietSelection(),
      toggleKeepInFolder: () => this.command('keepInFolder'),
      download: (withHighlights) => this.command(withHighlights ? 'download' : 'downloadWithoutHighlights'),
    });
    this.toolbar.setKind(this.kind);
    if (!canPlaySounds()) {
      log('warn', 'Reading sounds are hidden: this webview cannot play Ogg Vorbis audio.');
    } else {
      this.sounds = new ReadingSounds(
        config.sounds ?? [],
        { sound: DEFAULT_SOUND, choices: { ...DEFAULT_CHOICES }, volume: DEFAULT_VOLUME, playing: false, owner: false },
        {
          request: (request) => post({ type: 'sound', ...request }),
          stateChanged: (state, name) => this.toolbar.setSoundState(state, name),
          openChanged: (open) => this.toolbar.setSoundsOpen(open),
          anchor: () => this.toolbar.soundsAnchor,
          notify: (message) => this.toast.show(message, { action: { label: 'Show Log', run: () => this.command('showLog') } }),
          hint: (message) => this.toast.show(message, { durationMs: 8000 }),
          log: (level, message) => log(level, message),
        },
      );
    }
    this.toolbar.setSoundsAvailable(this.sounds !== undefined);
    this.sidebar = new Sidebar({
      reveal: (id) => {
        // When the list floats over the pages (narrow panel), get it out of the way.
        if (narrowPanel()) this.setListOpen(false, false);
        this.highlights.reveal(id);
      },
      remove: (id) => this.removeHighlight(id),
      copy: (text) => post({ type: 'copyText', text }),
      editNote: (id) => this.editNoteOf(id),
      goToMarker: () => this.goToMarker(),
      removeMarker: () => this.removeMarker(),
      accept: (id) => this.rebaseHighlight(id, undefined, 'Keep highlight on changed text'),
      attachSelection: (id) => this.attachToSelection(id),
      attachCandidate: (id) => {
        const candidate = this.highlights.candidateOf(id);
        if (candidate) this.rebaseHighlight(id, [candidate.start, candidate.end], 'Attach highlight');
      },
      removeOrphans: () => this.removeOrphans(),
      revealDrawing: (id) => {
        if (narrowPanel()) this.setListOpen(false, false);
        this.drawings.reveal(id);
      },
      removeDrawing: (id) => this.removeDrawing(id),
      placeDrawing: (id) => this.placeDrawing(id),
      acceptDrawing: (id) => {
        const shown = this.drawings.get(id);
        if (shown)
          void this.commitDrawings(isTextDrawing(shown) ? 'Keep text box here' : 'Keep drawing here', [{ ...shown, updatedAt: new Date().toISOString() }], [], { rebase: true });
      },
      removeAllDrawings: () => this.command('deleteAllDrawings'),
      removeAllTextBoxes: () => this.command('deleteAllTextBoxes'),
      revealTerm: (id) => {
        if (narrowPanel()) this.setListOpen(false, false);
        void this.glossary.reveal(id);
      },
      editTerm: (id) => this.editTerm(id),
      removeTerm: (id) => this.removeTerm(id),
      sectionsChanged: (collapsed) => post({ type: 'listSectionsChanged', collapsed }),
      close: () => this.setListOpen(false, true),
    });
    // Every tool has a tray, and every tray ends with Done (Cancel while placing the marker).
    this.highlightTray = new HighlightTray({
      setColor: (color) => this.pickColor(color),
      done: () => this.setTool(false, true),
    });
    this.selectTray = new SelectTray({
      selectAll: () => this.drawings.selectAll(),
      copy: () => this.copySelection(),
      paste: () => this.pasteFromButton(),
      remove: () => this.deleteSelection(),
      done: () => this.setMode('off'),
    });
    const languageActions = {
      setFrom: (code: string) => this.setTranslateLanguages(code, this.translateTo),
      setTo: (code: string) => this.setTranslateLanguages(this.translateFrom, code),
    };
    this.translateTray = new TranslateTray({ ...languageActions, done: () => this.setTranslate(false) });
    this.glossaryTray = new GlossaryTray({ done: () => this.setGlossary(false) });
    this.termPopover = new TermPopover({
      edit: (id, x, y) => this.editTerm(id, x, y),
      remove: (id) => this.removeTerm(id),
    });
    this.definePopover = new DefinePopover({
      save: (id, term, definition) => this.saveTerm(id, term, definition),
      notice: (message) => this.toast.show(message, { durationMs: 7000 }),
    });
    this.translation = new TranslationPopover({
      ...languageActions,
      copy: (text) => {
        post({ type: 'copyText', text });
        this.toast.show('Translation copied.');
      },
      saveNote: (text) => this.saveTranslationAsNote(text),
      retry: () => this.requestTranslation(),
      closed: () => {
        if (this.translating) post({ type: 'cancelTranslation' });
        this.translating = undefined;
      },
    });
    this.markerTray = new HintTray('mpv-marker-tray', 'Marker mode', 'Click the line where you stopped reading.', {
      title: 'Cancel (Esc)',
      text: 'Cancel',
      run: () => this.marker.stopPlacing(),
    });
    this.drawingBar = new DrawingBar({
      setTool: (tool) => this.setDrawStyle({ tool }),
      // With the eraser picked, the widths are its sizes.
      setWidth: (width) => this.setDrawStyle(this.drawings.tool === 'eraser' ? { eraserWidth: width } : { width }),
      pickColor: (anchor) =>
        this.colorPicker.toggle(anchor, {
          label: 'Ink color',
          value: this.drawings.color,
          onChange: (color, final) => this.setDrawStyle({ color }, final),
        }),
      done: () => this.setMode('off'),
    });
    this.textBar = new TextBar({
      setStyle: (patch) => this.changeTextStyle(patch),
      pickColor: (anchor) => {
        // A selected box shows each color while the reader drags; each color settled on is one undo step.
        const session = { base: this.drawings.editing ? undefined : this.selectedText() };
        this.colorPicker.toggle(anchor, {
          label: 'Text color',
          value: this.currentTextStyle().color,
          onChange: (color, final) => this.changeTextStyle({ color }, final, session),
          onClose: () => this.drawings.focusEditor(),
        });
      },
      done: () => this.setMode('off'),
    });
    this.colorPicker.onRecentChanged = (colors) => post({ type: 'recentColorsChanged', colors });

    const viewerElement = h('div', { id: 'viewer', class: 'pdfViewer' });
    this.container = h('div', { id: 'viewerContainer', class: 'mpv-viewer-container', tabindex: 0 }, viewerElement, this.moreNote);
    const main = h('main', { class: 'mpv-main' }, this.sidebar.element, this.container, this.status.element, this.toast.element);
    root.append(
      this.toolbar.element,
      this.highlightTray.element,
      this.drawingBar.element,
      this.textBar.element,
      this.selectTray.element,
      this.translateTray.element,
      this.glossaryTray.element,
      this.markerTray.element,
      this.progress,
      this.banner.element,
      main,
    );
    // The viewer's own width decides what is on the toolbar and what is in its More menu.
    new ResizeObserver(() => this.toolbar.layout(root.clientWidth)).observe(root);
    this.toolbar.layout(root.clientWidth);

    this.viewer = new Viewer(this.container, viewerElement, config, main, { recordImages: this.kind === 'pdf' });
    this.viewer.onPassword = (incorrect) => this.askPassword(incorrect);
    this.layers = new PageLayers(this.viewer);
    // Layer order matters: the image fix sits right above the page image, highlights above it.
    if (this.kind === 'pdf') this.darkPages = new DarkPages(this.viewer, this.layers);
    this.highlights = new HighlightController(this.viewer, this.layers, {
      created: (highlight) => {
        post({ type: 'createHighlight', highlight });
        this.undoStack.record({ kind: 'create', highlight }, 'Highlight');
      },
      changed: () => {
        // (Called while the controllers are still being built.) A highlight that is gone leaves the selection.
        this.drawings?.highlightsChanged();
        this.renderList();
      },
      needsResolve: () => this.anchoring?.requestRun(),
    });
    // The marks of the glossary's terms: a layer right above the highlights, under the text.
    this.glossary = new GlossaryController(this.viewer, this.layers, this.highlights, { changed: () => this.renderList() });
    this.marker = new ReadingMarkerController(
      this.viewer,
      this.layers,
      this.highlights,
      {
        placed: (marker) => this.setMarker(marker, 'Mark reading position'),
        tabClicked: (x, y) => this.showMarkerPopover(x, y),
        placingChanged: (placing) => this.onPlacingChanged(placing),
        needsResolve: () => this.anchoring?.requestRun(),
        changed: () => {
          this.toolbar.setMarkerState(this.marker.value !== null, this.marker.placing);
          this.renderList();
        },
      },
      { layout: () => this.anchoring?.layout, converted: this.kind !== 'pdf' },
    );
    // Registered after the highlights and the marker: drawings sit above links, below note badges
    // and the marker (by z-index), and the capture surface of draw and text mode above everything.
    this.drawings = new DrawingController(this.viewer, this.layers, this.highlights, {
      drawn: (drawing) => void this.commitDrawings(drawLabel(drawing.tool), [drawing]),
      rubbed: (removed, added) => void this.commitDrawings(removed.length === 1 ? 'Erase part of a drawing' : 'Erase parts of drawings', added, removed),
      moved: (_before, after) =>
        void this.commitDrawings(after.length > 1 ? `Move ${after.length} annotations` : after[0] && isTextDrawing(after[0]) ? 'Move text box' : 'Move drawing', after),
      resized: (_before, after) => void this.commitDrawings('Resize text box', [after]),
      textCommitted: (before, after) => this.onTextCommitted(before, after),
      editingChanged: () => {
        this.showTextStyle();
        this.showUndo();
      },
      editRequested: (id, x, y) => this.editText(id, x, y),
      selectionChanged: (id, popover, at) => this.onSelectionChanged(id, popover, at),
      changed: () => this.renderList(),
      notice: (message) => this.toast.show(message, { durationMs: 6000 }),
    });
    this.anchoring = new AnchoringController(this.highlights, this.marker, this.drawings, {
      kind: this.kind,
      post: (message) => post(message),
      log: (level, message) => log(level, message),
      report: (result) => this.reportRun(result),
    });
    // A popover opened for several drawings (or several text boxes) names the first: what is chosen goes to all of them.
    this.drawingPopover = new DrawingPopover({
      pickColor: (id, anchor) => this.pickDrawingColor(id, anchor),
      setWidth: (id, width) => this.changeDrawings(this.popoverTargets(id), { width }, 'Change drawing width'),
      attach: (id, to) => this.attachDrawings(this.popoverTargets(id), to),
      copy: () => this.copySelection(),
      remove: (id) => this.removeFromPopover(id),
    });
    this.textPopover = new TextPopover({
      setStyle: (id, patch) => this.changeDrawings(this.popoverTargets(id), patch, formatLabel(patch)),
      attach: (id, to) => this.attachDrawings(this.popoverTargets(id), to),
      pickColor: (id, anchor) => this.pickDrawingColor(id, anchor),
      edit: (id) => this.editText(id),
      copy: () => this.copySelection(),
      remove: (id) => this.removeFromPopover(id),
    });
    this.popover = new HighlightPopover({
      setColor: (id, color) => this.changeHighlight(id, { color }, 'Change highlight color'),
      remove: (id) => this.removeHighlight(id),
      copy: (id) => {
        const text = this.highlights.get(id)?.data.target.selector[0].exact;
        if (text) post({ type: 'copyText', text });
      },
      saveNote: (id, note) => this.changeHighlight(id, { note }, note ? 'Edit note' : 'Delete note'),
      translate: (id, x, y) => this.translateHighlight(id, x, y),
      // Outside the select tool, a highlight is selected for as long as its popover is open.
      hidden: (id) => {
        const { drawings, highlights } = this.drawings.selection;
        if (!this.drawings.selecting && drawings.length === 0 && highlights.length === 1 && highlights[0] === id) this.drawings.clearSelection();
      },
    });
    this.markerPopover = new MarkerPopover({
      move: () => this.toggleMarkerPlacement(),
      remove: () => this.removeMarker(),
    });
    new FileLinkLayer(this.viewer, (href) => post({ type: 'openLink', href }));
    this.selectionBar = new SelectionBar({
      pick: (color) => {
        this.selectionBar.hide();
        this.pickColor(color, false);
        this.highlights.createFromSelection(color);
      },
      note: () => this.highlightWithNote(),
      marker: () => this.markSelection(),
      translate: () => {
        const [x, y] = this.selectionBar.position;
        this.selectionBar.hide();
        this.translateSelection(x, y);
      },
      define: () => {
        const [x, y] = this.selectionBar.position;
        this.selectionBar.hide();
        this.defineSelection(x, y);
      },
    });

    this.viewer.onScaleChange = (zoom, scale) => {
      this.toolbar.setZoom(zoom, scale);
      this.hideFloating(true);
      // PDF.js lays the pages out again a moment later.
      requestAnimationFrame(() => this.drawings.placeEditor());
      clearTimeout(this.zoomTimer);
      this.zoomTimer = setTimeout(() => {
        if (zoom !== this.persistedZoom) {
          this.persistedZoom = zoom;
          post({ type: 'viewChanged', zoom });
        }
      }, 500);
    };
    this.viewer.onPageChange = (page, count) => this.toolbar.setPage(page, count);
    this.viewer.onScroll = () => {
      this.hideFloating(true);
      clearTimeout(this.stateTimer);
      this.stateTimer = setTimeout(() => this.saveState(), 300);
    };

    this.bindDiagnostics();
    this.bindPointer();
    this.bindKeys();
    this.bindClipboard();
    this.bindFocus();
    window.addEventListener('message', (event: MessageEvent<HostToViewer>) => this.onMessage(event.data));
    // A PDF that arrived while the tab was in the background was laid out for the old size.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') setTimeout(() => this.viewer.refit(), 50);
    });
    this.showUndo();
  }

  async start(): Promise<void> {
    try {
      await startWorker(this.config.worker);
    } catch (err) {
      this.status.error('The viewer could not start', String(err), []);
      log('error', `Worker start failed: ${String(err)}`);
      return;
    }
    this.status.loading(this.loadingText);
    post({ type: 'ready' });
  }

  // ---------- Host messages ----------

  private onMessage(msg: HostToViewer): void {
    if (!msg || typeof msg !== 'object') return;
    if (!this.initialized && msg.type !== 'init') {
      this.early.push(msg);
      return;
    }
    switch (msg.type) {
      case 'init': {
        const init = msg.init;
        this.initialized = true;
        this.uri = init.uri;
        this.fileName = init.fileName;
        this.color = init.color;
        this.persistedZoom = init.zoom;
        this.applyTheme(init.theme);
        this.viewer.setInitialZoom(init.zoom);
        this.highlights.setMargins(init.marginsPt);
        this.highlights.setHighlights(init.highlights);
        this.marker.set(init.marker);
        this.drawings.setDrawings(init.drawings ?? []);
        this.glossary.setTerms(init.glossary ?? []);
        this.anchoring.keepSnapshots = init.keepSnapshots !== false;
        this.anchoring.setStoredPages(init.pages);
        this.setReadOnly(init.readOnly === true);
        this.undoStack.load(init.readOnly ? undefined : init.history);
        this.showColor(init.color);
        this.toolbar.setFullView(init.fullView);
        this.setQuietSelection(init.quietSelection === true);
        if (init.folder) this.toolbar.setFolder(init.folder);
        this.setTool(init.toolActive, false);
        if (init.drawStyle) this.setDrawStyle(init.drawStyle, false);
        this.drawHint = init.drawHint === true;
        this.textHint = init.textHint === true;
        this.textStyle = { ...DEFAULT_TEXT_STYLE, ...(init.textStyle ?? {}) };
        this.drawings.setTextStyle(this.textStyle);
        this.toolbar.setTextColor(this.textStyle.color);
        this.textBar.setStyle(this.textStyle);
        this.colorPicker.setRecent(init.recentColors ?? []);
        this.languages = init.translate?.languages ?? [];
        this.translateTray.picker.setLanguages(this.languages);
        this.translation.picker.setLanguages(this.languages);
        this.setTranslateLanguages(AUTO, init.translate?.to ?? 'en', false);
        // A build without the list of language packs cannot translate: nothing offers to.
        this.toolbar.setTranslateAvailable(this.languages.length > 0);
        this.selectionBar.setTranslateAvailable(this.languages.length > 0);
        this.popover.setTranslateAvailable(this.languages.length > 0);
        if (init.customSounds) this.sounds?.setCustomSounds(init.customSounds);
        if (init.sound) this.sounds?.apply(init.sound);
        // In a narrow panel the list would cover the pages; open it only on request there.
        this.sidebar.setCollapsed(init.collapsedSections ?? []);
        this.setListOpen(init.listOpen && !narrowPanel(), false);
        document.title = init.fileName;
        this.saveState();
        for (const queued of this.early.splice(0)) this.onMessage(queued);
        break;
      }
      case 'rendering':
        if (this.hasDocument) this.progress.hidden = false;
        else this.status.loading(this.loadingText);
        break;
      case 'pdf':
        this.loading = this.loadPdf(msg).catch((err: unknown) => {
          this.progress.hidden = true;
          if (this.passwordCancelled) {
            this.passwordCancelled = false;
            if (!this.hasDocument) {
              this.status.error(`${this.fileName || 'This PDF'} is password-protected`, 'Enter its password to view it.', [
                { label: 'Enter Password', run: () => this.command('refresh') },
              ]);
            }
            return;
          }
          log('error', `Loading the PDF failed: ${String(err)}`);
          if (!this.hasDocument) this.status.error(this.errorTitle, String(err), [{ label: 'Retry', run: () => this.command('refresh') }]);
          else this.banner.show('error', `The PDF could not be reloaded: ${String(err)}`);
        });
        break;
      case 'renderError':
        this.progress.hidden = true;
        if (!this.hasDocument) {
          this.status.error(this.errorTitle, msg.message, [
            { label: 'Retry', run: () => this.command('refresh') },
            { label: 'Show Log', run: () => this.command('showLog') },
          ]);
        } else {
          // (With the first part of a long document on screen, it is the rest that did not come.)
          this.moreNote.hidden = true;
          this.banner.show('error', `${this.partial ? 'The rest of the document could not be converted' : 'The PDF could not be updated'}: ${msg.message}`, [
            { label: 'Retry', run: () => this.command('refresh') },
            { label: 'Show Log', run: () => this.command('showLog') },
          ]);
        }
        break;
      case 'zoom':
        if (msg.action === 'in') this.viewer.zoomIn();
        else this.viewer.zoomOut();
        break;
      case 'highlights':
        // Other annotations (a rename, Reattach): everything is resolved again against the document shown.
        this.highlights.setHighlights(msg.highlights);
        this.marker.set(msg.marker);
        this.drawings.setDrawings(msg.drawings ?? []);
        if (msg.glossary) {
          this.termPopover.hide();
          this.definePopover.hide(false);
          this.glossary.setTerms(msg.glossary);
        }
        this.anchoring.setStoredPages(msg.pages);
        this.setReadOnly(msg.readOnly === true);
        this.undoStack.load(msg.readOnly ? undefined : msg.history);
        this.anchoring.requestRun();
        break;
      case 'snapshots':
        this.anchoring.onSnapshots(msg.requestId, msg.texts);
        break;
      case 'toggleList':
        this.setListOpen(!this.sidebar.open, true);
        break;
      case 'toggleTool':
        this.setTool(!this.toolActive, true);
        break;
      case 'toggleDrawing':
        this.setMode(this.drawings.active ? 'off' : 'draw');
        break;
      case 'toggleText':
        this.setMode(this.drawings.textActive ? 'off' : 'text');
        break;
      case 'toggleSelect':
        this.setMode(this.drawings.selecting ? 'off' : 'select');
        break;
      case 'toggleTranslate':
        this.setTranslate(!this.translateActive);
        break;
      case 'toggleGlossary':
        this.setGlossary(!this.glossaryActive);
        break;
      case 'glossaryCheck': {
        // Which terms of other documents are written in this one: answered once all of the
        // document is here and read (not while only its beginning is shown).
        const terms = Array.isArray(msg.terms) ? msg.terms : [];
        const answer = (): void => {
          if (this.partial || this.reading) setTimeout(() => void this.loading.then(answer), 400);
          else post({ type: 'glossaryFound', requestId: msg.requestId, found: this.glossary.writtenHere(terms) });
        };
        void this.loading.then(answer);
        break;
      }
      case 'importTerms':
        this.importTerms(Array.isArray(msg.terms) ? msg.terms : []);
        break;
      case 'translation':
        if (this.translating?.requestId !== msg.requestId) break;
        // The language the text was found to be in is said in the first menu, as soon as it is known.
        if (this.translateFrom === AUTO && msg.update.from && this.translating.detected !== msg.update.from) {
          this.translating.detected = msg.update.from;
          this.showTranslateLanguages();
        }
        this.translation.update(msg.update);
        break;
      case 'fullView':
        this.toolbar.setFullView(msg.full);
        break;
      case 'theme':
        this.applyTheme(msg.theme);
        break;
      case 'quietSelection':
        this.setQuietSelection(msg.quiet === true);
        break;
      case 'folder':
        this.toolbar.setFolder(msg.folder);
        break;
      case 'document':
        this.uri = msg.uri;
        this.fileName = msg.fileName;
        document.title = msg.fileName;
        this.saveState();
        break;
      case 'requestExport':
        void this.answerExport(msg.requestId);
        break;
      case 'undo':
      case 'redo':
        this.undoOrRedo(msg.type === 'undo');
        break;
      case 'deleteAll':
        this.deleteAll();
        break;
      case 'deleteAllDrawings':
        this.deleteAllDrawings(msg.kind === 'text' ? 'text' : 'ink');
        break;
      case 'marker':
        if (msg.action === 'place') this.toggleMarkerPlacement();
        else if (msg.action === 'goto') this.goToMarker();
        else this.removeMarker();
        break;
      case 'sound':
        this.sounds?.apply(msg.state);
        break;
      case 'customSounds':
        this.sounds?.setCustomSounds(msg.sounds);
        break;
      case 'soundsAdded':
        this.sounds?.soundsAdded(msg.ids, msg.reveal);
        break;
    }
  }

  private get loadingText(): string {
    return this.fileName ? `Opening ${this.fileName}…` : LOADING_MESSAGE[this.kind];
  }

  private get errorTitle(): string {
    return this.kind === 'pdf' ? 'The PDF could not be opened' : 'The PDF could not be created';
  }

  private applyTheme(theme: PageTheme): void {
    this.theme = theme;
    this.toolbar.setTheme(theme);
    // Converted documents get a dark render from the host; PDF files are recolored here.
    if (this.kind === 'pdf' || !this.hasDocument) document.body.dataset.pageTheme = theme;
    this.darkPages?.setEnabled(theme === 'dark');
  }

  private async loadPdf(msg: Extract<HostToViewer, { type: 'pdf' }>): Promise<void> {
    const raw = msg.data as unknown;
    const data =
      raw instanceof Uint8Array
        ? raw
        : raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown }).data)
          ? new Uint8Array((raw as { data: number[] }).data) // a serialized Node Buffer
          : new Uint8Array(raw as ArrayLike<number>);
    if (data.byteLength === 0) throw new Error('The viewer received an empty PDF.');
    const saved = getState();
    const restore: ViewLocation | undefined = !this.hasDocument && saved?.pageNumber ? { pageNumber: saved.pageNumber, fraction: saved.fraction ?? 0 } : undefined;
    if (restore) this.restoredLocation = true;
    const opened = await this.viewer.open(data);
    if (!opened) return;
    const info: RenderInfo = {
      renderId: msg.renderId,
      provisional: msg.provisional === true,
      partial: msg.partial === true,
      hints: msg.hints ?? [],
      snapshots: msg.snapshots ?? [],
    };
    const pages = opened.doc.numPages;
    if (!this.hasDocument && pages > SHOW_FIRST_PAGES) {
      // Nothing is on screen and the document is large: reading the text of all its pages takes
      // seconds, so the pages are shown at once and the reader can look at them meanwhile. The
      // annotations appear, and the tools work, once the text is read.
      this.layers.reset();
      if (!(await opened.show(restore))) return;
      this.onShown(msg, pages, restore);
      this.setReading(true);
      let prepared: PreparedDocument | undefined;
      try {
        // (The first page is drawn before the text is asked for: both are work for the same thread.)
        await this.firstPageDrawn();
        prepared = await this.anchoring.prepare(opened, info);
      } catch (err) {
        if (opened.stale()) return;
        this.progress.hidden = true;
        log('error', `Reading the text of the PDF failed: ${String(err)}`);
        this.banner.show('error', `The text of this document could not be read, so its annotations cannot be shown: ${String(err)}`, [
          { label: 'Retry', run: () => this.command('refresh') },
        ]);
        return;
      }
      // (Undefined: a newer PDF arrived meanwhile, and its own load goes on from here.)
      if (!prepared) return;
      this.anchoring.commit(prepared);
      this.onCommitted();
      return;
    }
    // The new PDF is opened and read, and every annotation is placed in it, before anything on
    // screen changes: the previous PDF stays, with its annotations, under the progress bar.
    let prepared: PreparedDocument | undefined;
    try {
      prepared = await this.anchoring.prepare(opened, info);
    } catch (err) {
      opened.discard();
      throw err;
    }
    if (!prepared) {
      opened.discard();
      return;
    }
    // A stroke being drawn is finished first. What the reader is in the middle of (typing in a
    // text box) is stored against the document it was made on.
    await Promise.race([this.drawings.idle(), new Promise((resolve) => setTimeout(resolve, 15_000))]);
    this.drawings.settle();
    await this.drawingCommits;
    if (opened.stale()) {
      opened.discard();
      return;
    }
    // A note being typed stays open (it is saved on its highlight whatever happens to that).
    this.hideFloating(true);
    this.drawings.select(undefined);
    this.layers.reset();
    if (!(await opened.show(restore))) return;
    this.onShown(msg, pages, restore);
    // The switch: what was computed for the previous PDF is dropped, the prepared results are shown.
    this.anchoring.commit(prepared);
    this.onCommitted();
  }

  /** A PDF was put on screen: the loading screen goes, and what there is to say about the PDF is said. */
  private onShown(msg: Extract<HostToViewer, { type: 'pdf' }>, pages: number, restore: ViewLocation | undefined): void {
    const first = !this.hasDocument;
    this.hasDocument = true;
    this.status.hide();
    document.body.dataset.pageTheme = this.kind === 'pdf' ? this.theme : msg.theme;
    this.orphanBanner = false;
    this.partial = msg.partial === true;
    this.moreNote.hidden = !this.partial;
    if (msg.warnings.length > 0) {
      const warning = msg.warnings[0].message;
      const more = msg.warnings.length > 1 ? ` (and ${msg.warnings.length - 1} more)` : '';
      this.banner.show('warning', `${warning}${more}`, [{ label: 'Show Log', run: () => this.command('showLog') }]);
    } else if (this.readOnly) {
      this.showReadOnly();
    } else {
      this.banner.hide();
    }
    if (first) {
      // Opening a document (not restoring a panel): its pages are shown where the reading marker
      // last was, before the text is read and says where it is now.
      const place = restore || this.restoredLocation ? undefined : this.marker.lastPlace;
      if (place && place.pageIndex < pages) this.viewer.scrollToFraction(place.pageIndex, place.y, 0.25);
      this.placing = { top: this.container.scrollTop, restore };
    } else if (this.placing?.restore && !this.readerMoved(this.placing)) {
      // More of a long document is on screen now: the place a restored panel was left at may be in it.
      this.viewer.restoreLocation(this.placing.restore);
      this.placing.top = this.container.scrollTop;
    }
    // The first part of a long document may end before the place a restored panel was left at.
    if (this.placing?.restore && this.placing.restore.pageNumber <= pages) this.placing.restore = undefined;
  }

  /** The annotations of the PDF on screen are placed: the reader is taken to where they stopped (once). */
  private onCommitted(): void {
    this.reading = false;
    // The line stays while the rest of a long document is still being converted.
    this.progress.hidden = !this.partial;
    const placing = this.placing;
    if (!placing) return;
    const marker = this.marker.value;
    // In the first part of a long document, the place the reader stopped at may be further down:
    // they are taken there when it is on screen.
    if (this.partial && (placing.restore || (marker && this.marker.pageIndex === undefined))) return;
    this.placing = undefined;
    if (!marker) return;
    if (!this.restoredLocation && !this.readerMoved(placing) && this.marker.goTo()) {
      this.toast.show(`Continuing where you stopped reading (page ${(this.marker.pageIndex ?? 0) + 1}).`, { marker: true });
      return;
    }
    // A restored panel is where it was left, and a reader who scrolled on is where they went: the
    // marker is offered when it is somewhere else.
    setTimeout(() => {
      if (!this.marker.value || this.marker.isVisible()) return;
      this.toast.show(`You stopped on page ${(this.marker.pageIndex ?? this.marker.value.pageIndex) + 1}.`, {
        marker: true,
        action: { label: 'Continue', run: () => this.goToMarker() },
        durationMs: 8000,
      });
    }, 600);
  }

  /** Whether the reader scrolled since they were last put somewhere. */
  private readerMoved(placing: { top: number }): boolean {
    return Math.abs(this.container.scrollTop - placing.top) > 8;
  }

  /** The text of the document on screen is being read: the line under the toolbar says something is going on. */
  private setReading(reading: boolean): void {
    this.reading = reading;
    if (reading) this.progress.hidden = false;
  }

  /** Resolves when PDF.js has drawn a page of the document just shown (or after a moment, if none is in view). */
  private firstPageDrawn(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.viewer.eventBus.off('pagerendered', done);
        resolve();
      };
      const timer = setTimeout(done, 1500);
      this.viewer.eventBus.on('pagerendered', done);
    });
  }

  /**
   * False, with a word to the reader, while the text of a large document is still being read:
   * no tool can work on it yet.
   */
  private textReady(): boolean {
    if (!this.reading) return true;
    this.toast.show('The text of this document is still being read. The tools are ready in a moment.');
    return false;
  }

  private setReadOnly(readOnly: boolean): void {
    this.readOnly = readOnly;
    if (readOnly) this.showReadOnly();
  }

  private showReadOnly(): void {
    this.banner.show('info', 'These annotations were saved by a newer version of the extension. They are shown, but changes you make here are not stored.');
  }

  /** A resolving run finished: one line about what changed, and a banner when most annotations are missing. */
  private reportRun(result: RunResult): void {
    const message = summaryMessage(result.summary);
    if (result.summary.massOrphan) {
      this.orphanBanner = true;
      this.banner.show('warning', massOrphanMessage(result.summary), [{ label: 'Show List', run: () => this.setListOpen(true, true) }]);
    } else {
      if (this.orphanBanner && result.summary.orphanedNow * 2 <= result.summary.total) {
        this.orphanBanner = false;
        if (this.readOnly) this.showReadOnly();
        else this.banner.hide();
      }
      if (message) this.toast.show(message, { durationMs: 8000, action: { label: 'Show List', run: () => this.setListOpen(true, true) } });
    }
    this.renderList();
  }

  private async answerExport(requestId: number): Promise<void> {
    try {
      await this.loading;
      this.drawings.settle();
      await this.drawingCommits;
      const data = await this.highlights.exportData();
      const drawn = this.drawings.exportData();
      // The host checks that these positions were computed for the PDF it downloads.
      post({
        type: 'exportData',
        requestId,
        renderId: this.anchoring.renderId,
        hash: this.anchoring.hash() ?? '',
        highlights: data.highlights,
        orphaned: data.orphaned,
        orphanedNotes: data.orphanedNotes,
        orphanedDrawings: drawn.orphaned,
        drawings: drawn.drawings,
        textLayouts: drawn.textLayouts,
        skippedDrawings: drawn.skipped,
        password: this.viewer.password,
      });
    } catch (err) {
      post({ type: 'exportData', requestId, renderId: -1, hash: '', highlights: [], orphaned: 0, drawings: [], skippedDrawings: 0, error: String(err) });
    }
  }

  private async askPassword(incorrect: boolean): Promise<string | undefined> {
    this.progress.hidden = true;
    const password = await this.status.password(this.fileName || 'This PDF', incorrect);
    if (password === undefined) this.passwordCancelled = true;
    else this.status.loading(this.loadingText);
    return password;
  }

  // ---------- Edits (all undoable) ----------

  /** Applies an edit here and stores it. Drawing changes of a batch go to the host in one message each way. */
  private async apply(op: EditOp): Promise<void> {
    const saved: Drawing[] = [];
    const deleted: string[] = [];
    let resolve = false;
    const savedTerms: GlossaryTerm[] = [];
    const deletedTerms: string[] = [];
    const flush = () => {
      if (saved.length > 0) post({ type: 'saveDrawings', drawings: saved.splice(0) });
      if (deleted.length > 0) post({ type: 'deleteDrawings', ids: deleted.splice(0) });
      if (savedTerms.length > 0) post({ type: 'saveTerms', terms: savedTerms.splice(0) });
      if (deletedTerms.length > 0) post({ type: 'deleteTerms', ids: deletedTerms.splice(0) });
    };
    const run = async (o: EditOp): Promise<void> => {
      switch (o.kind) {
        // A step from an earlier session may be about something that is gone or back by other
        // means (another window, a file put back): such a part is skipped, the rest is applied.
        case 'create':
          if (this.highlights.get(o.highlight.id)) break;
          post({ type: 'createHighlight', highlight: o.highlight });
          this.highlights.add(o.highlight);
          break;
        case 'replace':
          if (!this.highlights.get(o.after.id)) break;
          if (this.popover.highlightId === o.after.id) this.popover.hide(false);
          post({ type: 'replaceHighlight', highlight: o.after });
          this.highlights.replace(o.after);
          break;
        case 'delete':
          if (!this.highlights.get(o.highlight.id)) break;
          if (this.popover.highlightId === o.highlight.id) this.popover.hide(false);
          this.highlights.remove(o.highlight.id);
          post({ type: 'deleteHighlight', id: o.highlight.id });
          break;
        case 'update':
          if (!this.highlights.get(o.id)) break;
          if (o.after.color) this.highlights.setColor(o.id, o.after.color);
          if (o.after.note !== undefined) this.highlights.setNote(o.id, o.after.note);
          post({ type: 'updateHighlight', id: o.id, ...o.after });
          break;
        case 'marker':
          post({ type: 'setMarker', marker: o.after });
          this.marker.set(o.after);
          break;
        case 'createDrawing':
        case 'updateDrawing': {
          // Undo and redo work on drawings as they are stored; where they are shown is resolved again.
          const drawing = o.kind === 'createDrawing' ? o.drawing : o.after;
          if (o.kind === 'updateDrawing' && !this.drawings.storedOf(drawing.id)) break;
          if (deleted.length > 0) flush();
          this.drawings.restore(drawing);
          saved.push(drawing);
          resolve = true;
          break;
        }
        case 'deleteDrawing':
          if (saved.length > 0) flush();
          this.drawings.remove(o.drawing.id);
          deleted.push(o.drawing.id);
          break;
        case 'term':
          // A term defined or changed (`after`), or deleted (only `before`).
          if (this.termPopover.termId === (o.after ?? o.before)?.id) this.termPopover.hide();
          if (o.after) {
            // (The glossary got this term by other means meanwhile: that one stays.)
            const other = this.glossary.byKey(o.after.term);
            if (other && other.id !== o.after.id) break;
            if (deletedTerms.length > 0) flush();
            this.glossary.put(o.after);
            savedTerms.push(o.after);
          } else if (o.before && this.glossary.get(o.before.id)) {
            if (savedTerms.length > 0) flush();
            this.glossary.remove(o.before.id);
            deletedTerms.push(o.before.id);
          }
          break;
        case 'batch':
          for (const child of o.ops) await run(child);
          break;
      }
    };
    await run(op);
    flush();
    if (resolve) this.anchoring.requestRun();
  }

  /**
   * The reader made, changed or removed drawings or text boxes (the page shows it already):
   * stores them and records one undo step. A new place or shape is bound again to what it covers.
   */
  private commitDrawings(label: string, changed: Drawing[], removed: Drawing[] = [], options: { prefer?: 'text' | 'image' | 'page'; rebase?: boolean } = {}): Promise<void> {
    const task = this.drawingCommits
      .then(async () => {
        const ops: EditOp[] = [];
        const gone: string[] = [];
        for (const shown of removed) {
          const stored = this.drawings.storedOf(shown.id);
          this.drawings.remove(shown.id);
          if (!stored) continue;
          ops.push({ kind: 'deleteDrawing', drawing: stored });
          gone.push(shown.id);
        }
        const saved: Drawing[] = [];
        for (const shown of changed) {
          const before = this.drawings.storedOf(shown.id);
          const after = await this.drawings.adopt(shown, options.prefer, options.rebase);
          saved.push(after);
          ops.push(before ? { kind: 'updateDrawing', before, after } : { kind: 'createDrawing', drawing: after });
        }
        if (gone.length > 0) post({ type: 'deleteDrawings', ids: gone });
        if (saved.length > 0) post({ type: 'saveDrawings', drawings: saved });
        if (ops.length > 0) this.undoStack.record(ops.length === 1 ? ops[0] : { kind: 'batch', ops }, label);
      })
      .catch((err: unknown) => log('error', `Storing a drawing failed: ${String(err)}`));
    this.drawingCommits = task;
    return task;
  }

  // ---------- Annotations whose text changed or is gone ----------

  /** Puts a highlight on the text it is on now (after an edit), or on another range (an orphan). One undo step. */
  private rebaseHighlight(id: string, range: [number, number] | undefined, label: string): void {
    const change = this.highlights.rebase(id, range);
    if (!change) return;
    const op: EditOp = { kind: 'replace', before: change.before, after: change.after };
    void this.apply(op);
    this.undoStack.record(op, label);
    this.toast.show(range ? 'Highlight attached.' : 'The highlight now keeps this text.', { action: this.undoAction() });
  }

  private attachToSelection(id: string): void {
    const range = this.highlights.selectionRange();
    if (!range) {
      this.toast.show('Select the text to attach the highlight to first, then click Attach again.');
      return;
    }
    window.getSelection()?.removeAllRanges();
    this.selectionBar.hide();
    this.rebaseHighlight(id, range, 'Attach highlight');
  }

  /** Deletes every orphaned highlight, drawing and text box as one undo step. */
  private removeOrphans(): void {
    // In the first part of a long document nothing is known to be missing yet.
    if (this.partial) return;
    void this.drawingCommits.then(() => {
      const highlights = this.highlights.all.filter((h) => h.status === 'orphaned');
      const drawings = this.drawings.orphans().map((o) => o.drawing);
      const ops: EditOp[] = [...highlights.map((highlight): EditOp => ({ kind: 'delete', highlight })), ...drawings.map((drawing): EditOp => ({ kind: 'deleteDrawing', drawing }))];
      if (ops.length === 0) return;
      const op: EditOp = ops.length === 1 ? ops[0] : { kind: 'batch', ops };
      void this.apply(op);
      this.undoStack.record(op, 'Delete orphaned annotations');
      this.toast.show(`Deleted ${ops.length} orphaned annotation${ops.length === 1 ? '' : 's'}.`, { action: this.undoAction() });
    });
  }

  /** What a drawing or text box follows: the text, an image or the page (from its binding). */
  private attachmentOf(id: string): 'text' | 'image' | 'page' {
    const mode = this.drawings.bindingOf(id)?.mode;
    return mode === 'block' ? 'image' : mode === 'page' ? 'page' : 'text';
  }

  /** The reader chose what a drawing or text box, or several of them, follow (from the menu of their popover). One undo step. */
  private attachDrawings(ids: string[], to: Attachment): void {
    const shown = ids.map((id) => this.drawings.get(id)).filter((d): d is Drawing => d !== undefined);
    if (shown.length === 0) return;
    const updatedAt = new Date().toISOString();
    const label = groupLabel(isTextDrawing(shown[0]) ? 'Attach text box' : 'Attach drawing', shown);
    void this.commitDrawings(
      label,
      shown.map((d) => ({ ...d, updatedAt })),
      [],
      { prefer: to },
    ).then(() => {
      const now = this.attachmentOf(shown[0].id);
      this.drawingPopover.setAttached(now);
      this.textPopover.setAttached(now);
      // An image was asked for and there is none under it: say what it follows instead.
      const missed = shown.filter((d) => this.attachmentOf(d.id) !== to).length;
      if (missed === 0) return;
      if (shown.length === 1) {
        this.toast.show(to === 'image' ? 'There is no image here to attach it to. It follows the text.' : 'There is no text here to attach it to. It stays on the page.');
      } else {
        const some = missed === shown.length ? 'None of them has' : `${missed} of them ${missed === 1 ? 'has' : 'have'}`;
        this.toast.show(
          to === 'image' ? `${some} an image under it to attach to: there, they follow the text.` : `${some} text under it to attach to: there, they stay on the page.`,
        );
      }
    });
  }

  /** Puts an orphaned drawing or text box back: where its content was, else on the page in view. */
  private placeDrawing(id: string): void {
    const orphan = this.drawings.orphans().find((o) => o.drawing.id === id);
    if (!orphan) return;
    const tombstone = orphan.result.tombstone;
    const page = tombstone?.page ?? this.viewer.pdfViewer.currentPageNumber - 1;
    const shown = this.drawings.placedAt(id, page, tombstone?.y);
    if (!shown) return;
    void this.commitDrawings(isTextDrawing(shown) ? 'Place text box' : 'Place drawing', [shown]).then(() => {
      if (narrowPanel()) this.setListOpen(false, false);
      this.drawings.reveal(id);
    });
  }

  /** Brings an undone/redone change into view if it is off-screen. */
  private revealChange(op: EditOp): void {
    const first = op.kind === 'batch' ? op.ops.find((o) => o.kind !== 'delete' && o.kind !== 'deleteDrawing') : op;
    if (!first) return;
    if (first.kind === 'marker') {
      if (first.after && !this.marker.isVisible()) this.marker.goTo();
      return;
    }
    if (first.kind === 'createDrawing' || first.kind === 'updateDrawing') {
      const id = first.kind === 'createDrawing' ? first.drawing.id : first.after.id;
      if (this.drawings.isVisible(id)) this.drawings.flash(id);
      else this.drawings.reveal(id);
      return;
    }
    const id = first.kind === 'update' ? first.id : first.kind === 'create' ? first.highlight.id : undefined;
    if (!id) return;
    if (this.highlights.isVisible(id)) this.highlights.flash(id);
    else this.highlights.reveal(id);
  }

  /**
   * Undo (or redo), wherever the keyboard is: while typing in a text box, its typing; in another
   * text field (a note, a hex color), that field's own; anywhere else, the last change to the
   * highlights, notes, reading marker, drawings and text boxes.
   */
  private undoOrRedo(undo: boolean): void {
    if (this.drawings.editorFocused) {
      if (undo) this.drawings.editorUndo();
      else this.drawings.editorRedo();
    } else if (isTextField(document.activeElement)) {
      document.execCommand(undo ? 'undo' : 'redo');
    } else if (undo) {
      void this.undo();
    } else {
      void this.redo();
    }
  }

  private async undo(): Promise<void> {
    this.drawings.cancelGesture();
    // Typing in a text box ends first (so the undo can take back the typing too).
    this.drawings.commitEditing();
    await this.drawingCommits;
    const step = this.undoStack.undo();
    if (!step) {
      this.toast.show('Nothing to undo.');
      return;
    }
    this.hideFloating();
    await this.apply(step.op);
    this.revealChange(step.op);
    this.toast.show(`Undone: ${step.label}.`, { action: { label: 'Redo', run: () => void this.redo() } });
  }

  private async redo(): Promise<void> {
    this.drawings.cancelGesture();
    this.drawings.commitEditing();
    await this.drawingCommits;
    const step = this.undoStack.redo();
    if (!step) {
      this.toast.show('Nothing to redo.');
      return;
    }
    this.hideFloating();
    await this.apply(step.op);
    this.revealChange(step.op);
    this.toast.show(`Redone: ${step.label}.`, { action: { label: 'Undo', run: () => void this.undo() } });
  }

  private undoAction(): { label: string; run(): void } {
    return { label: `Undo (${MOD_KEY}+Z)`, run: () => void this.undo() };
  }

  private changeHighlight(id: string, wanted: HighlightChanges, label: string): void {
    const rt = this.highlights.get(id);
    if (!rt) return;
    const before: HighlightChanges = {};
    const after: HighlightChanges = {};
    if (wanted.color !== undefined && wanted.color !== rt.data.color) {
      before.color = rt.data.color;
      after.color = wanted.color;
    }
    if (wanted.note !== undefined && wanted.note !== (rt.data.note ?? '')) {
      before.note = rt.data.note ?? '';
      after.note = wanted.note;
    }
    if (after.color === undefined && after.note === undefined) return;
    const op: EditOp = { kind: 'update', id, before, after };
    void this.apply(op);
    this.undoStack.record(op, label);
  }

  private removeHighlight(id: string): void {
    const highlight = this.highlights.snapshot(id);
    if (!highlight) return;
    const op: EditOp = { kind: 'delete', highlight };
    void this.apply(op);
    this.undoStack.record(op, 'Delete highlight');
    this.toast.show(highlight.note ? 'Highlight and its note deleted.' : 'Highlight deleted.', { action: this.undoAction() });
  }

  private deleteAll(): void {
    const ops: EditOp[] = this.highlights.all.map((highlight) => ({ kind: 'delete', highlight }));
    if (ops.length === 0) return;
    const op: EditOp = { kind: 'batch', ops };
    void this.apply(op);
    this.undoStack.record(op, 'Delete all highlights');
    this.toast.show(`Deleted ${ops.length} highlight${ops.length === 1 ? '' : 's'}.`, { action: this.undoAction() });
  }

  /** Changes a drawing's ink or width, or a text box's style (one undo step). */
  private changeDrawing(id: string, changes: Partial<Pick<InkDrawing, 'color' | 'width'>> | Partial<TextStyle>, label: string, from?: Drawing): void {
    this.changeDrawings([id], changes, label, from ? new Map([[id, from]]) : undefined);
  }

  /**
   * Changes the ink or the width of drawings, or the style of text boxes: all of them in one undo
   * step. `from`: what they were before the change was tried out on them (a color being picked).
   */
  private changeDrawings(ids: string[], changes: Partial<Pick<InkDrawing, 'color' | 'width'>> | Partial<TextStyle>, label: string, from?: Map<string, Drawing>): void {
    const changed: Drawing[] = [];
    const updatedAt = new Date().toISOString();
    for (const id of ids) {
      const before = from?.get(id) ?? this.drawings.get(id);
      if (!before) continue;
      // (Bold, italic and underline of a text box go to all of its text.)
      const after: Drawing = isTextDrawing(before) ? this.drawings.fitText(applyTextStyle(before, changes as Partial<TextStyle>)) : ({ ...before, ...changes } as Drawing);
      const { updatedAt: _a, ...a } = after;
      const { updatedAt: _b, ...b } = before;
      if (JSON.stringify(a) === JSON.stringify(b)) continue;
      after.updatedAt = updatedAt;
      this.drawings.put(after);
      changed.push(after);
    }
    if (changed.length === 0) return;
    this.updatePopovers();
    void this.commitDrawings(groupLabel(label, changed), changed);
  }

  /**
   * Several drawings, or several text boxes, selected with nothing else: one popover works on all
   * of them. The first one selected comes first.
   */
  private selectedGroup(): Drawing[] | undefined {
    const { drawings: ids, highlights } = this.drawings.selection;
    if (highlights.length > 0 || ids.length < 2) return undefined;
    const drawings = ids.map((id) => this.drawings.get(id)).filter((d): d is Drawing => d !== undefined);
    if (drawings.length !== ids.length) return undefined;
    const text = isTextDrawing(drawings[0]);
    return drawings.every((d) => isTextDrawing(d) === text) ? drawings : undefined;
  }

  /**
   * What a control of a popover works on: the drawing or text box the popover was opened for, or,
   * when that is one of several selected of its kind, all of them (it first).
   */
  private popoverTargets(id: string): string[] {
    const group = this.selectedGroup();
    return group?.some((d) => d.id === id) ? [id, ...group.filter((d) => d.id !== id).map((d) => d.id)] : [id];
  }

  /** What the popover of drawings shows for these: the color of the first, and the width they share. */
  private inkView(inks: InkDrawing[]): InkView {
    const [first] = inks;
    return { id: first.id, color: first.color, width: inks.every((d) => d.width === first.width) ? first.width : undefined, count: inks.length };
  }

  /** The open popover shows the drawings or text boxes it works on as they are now. */
  private updatePopovers(): void {
    const targets = (id: string | undefined): Drawing[] =>
      id
        ? this.popoverTargets(id)
            .map((other) => this.drawings.get(other))
            .filter((d): d is Drawing => d !== undefined)
        : [];
    const texts = targets(this.textPopover.textId).filter(isTextDrawing);
    if (texts.length > 0) this.textPopover.update(texts);
    const inks = targets(this.drawingPopover.drawingId).filter(isInkDrawing);
    if (inks.length > 0) this.drawingPopover.update(this.inkView(inks));
  }

  /** Delete in a popover: the drawing or text box it was opened for, or everything selected when it works on several. */
  private removeFromPopover(id: string): void {
    if (this.popoverTargets(id).length > 1) this.deleteSelection();
    else this.removeDrawing(id);
  }

  private removeDrawing(id: string): void {
    // One that is not shown (its content is gone) is deleted too.
    const drawing = this.drawings.get(id) ?? this.drawings.storedOf(id);
    if (!drawing) return;
    const text = isTextDrawing(drawing);
    void this.commitDrawings(text ? 'Delete text box' : 'Delete drawing', [], [drawing]);
    this.toast.show(text ? 'Text box deleted.' : 'Drawing deleted.', { action: this.undoAction() });
  }

  /**
   * The color picker of a selected drawing or text box, or of several selected of one kind: they
   * show each color while the reader drags in the picker, and every color they settle on is one
   * undo step.
   */
  private pickDrawingColor(id: string, anchor: HTMLElement): void {
    const ids = this.popoverTargets(id);
    const snapshot = (): Map<string, Drawing> => {
      const map = new Map<string, Drawing>();
      for (const other of ids) {
        const drawing = this.drawings.get(other);
        if (drawing) map.set(other, drawing);
      }
      return map;
    };
    let bases = snapshot();
    const first = bases.get(id);
    if (!first) return;
    const text = isTextDrawing(first);
    this.colorPicker.toggle(anchor, {
      label: text ? 'Text color' : 'Ink color',
      value: first.color,
      onChange: (color, final) => {
        if (!final) {
          // (A text box shows what the color settled on will do: all of its text takes it, the parts with a color of their own too.)
          for (const base of bases.values()) this.drawings.put(isTextDrawing(base) ? applyTextStyle(base, { color }) : { ...base, color });
          return;
        }
        this.changeDrawings([...bases.keys()], { color }, text ? 'Change text color' : 'Change drawing color', bases);
        bases = snapshot();
        // Nothing changed (the original color picked again): show the original.
        for (const base of bases.values()) if (base.color !== color) this.drawings.put(base);
      },
    });
  }

  // ---------- Text boxes ----------

  /** Typing in a text box ended: a new box, a changed one, or one emptied (deleted). */
  private onTextCommitted(before: TextDrawing | undefined, after: TextDrawing | undefined): void {
    if (after) {
      void this.commitDrawings(before ? 'Edit text box' : 'Add text box', [after]);
    } else if (before) {
      void this.commitDrawings('Delete text box', [], [before]);
      this.toast.show('Text box deleted (its text was empty).', { action: this.undoAction() });
    }
  }

  /** Types in a text box (text mode turns on). */
  private editText(id: string, clientX?: number, clientY?: number): void {
    this.setMode('text');
    this.drawings.startEditing(id, clientX, clientY);
  }

  /**
   * The style the text bar shows and works on: of the box being typed in (bold, italic, underline
   * and the color: at the caret, or of the selected text), else of the selected box (in text
   * mode), else the one new boxes get.
   */
  private currentTextStyle(): TextStyle {
    const editing = this.drawings.editing;
    if (editing) {
      return { size: editing.size, align: editing.align, color: this.drawings.editingColor ?? editing.color, ...(this.drawings.editingCharStyle ?? PLAIN) };
    }
    const selected = this.selectedText();
    return selected ? textStyleOf(selected) : this.textStyle;
  }

  private selectedText(): TextDrawing | undefined {
    const id = this.drawings.selectedId;
    const drawing = id && this.drawings.textActive ? this.drawings.get(id) : undefined;
    return drawing && isTextDrawing(drawing) ? drawing : undefined;
  }

  private showTextStyle(): void {
    this.textBar.setStyle(this.currentTextStyle());
  }

  /**
   * The text bar (or Ctrl+B/I/U) changed the style. While typing: size and alignment are the
   * box's; bold, italic, underline and the color go to the selected text, or, with just a caret,
   * to what is typed next (a box that is still empty takes the color as its own). Otherwise the
   * selected box gets it (bold, the color and so on: all of its text). New boxes get the style
   * too, except for what was put on part of a text. `final` is false while a color is being
   * picked.
   */
  private changeTextStyle(patch: Partial<TextStyle>, final = true, session?: { base?: TextDrawing }): void {
    /** What new text boxes take over. */
    const sticky: Partial<TextStyle> = {};
    if (this.drawings.editing) {
      const box: Partial<TextBoxStyle> = {};
      if (patch.size !== undefined) box.size = patch.size;
      if (patch.align !== undefined) box.align = patch.align;
      Object.assign(sticky, box);
      if (Object.keys(box).length > 0) this.drawings.setEditingStyle(box);
      if (patch.color !== undefined && this.drawings.setEditingColor(patch.color, final) !== 'selection') sticky.color = patch.color;
      for (const name of CHAR_STYLES) {
        if (patch[name] === undefined) continue;
        const partial = this.drawings.editingSelection;
        const on = this.drawings.toggleEditingStyle(name);
        if (!partial && on !== undefined) sticky[name] = on;
      }
      // While the color picker is open the keyboard stays in it (and the text shows its new color,
      // not the selection over it): the picker gives the keyboard back when it closes.
      if (patch.color === undefined || !this.colorPicker.isOpen) this.drawings.focusEditor();
    } else {
      Object.assign(sticky, patch);
      const selected = this.selectedText();
      const from = session?.base ?? selected;
      if (selected && from && final) {
        this.changeDrawing(selected.id, patch, formatLabel(patch), from);
        if (session) session.base = this.selectedText();
      } else if (selected && from) {
        this.drawings.put(applyTextStyle(from, patch));
      }
    }
    if (Object.keys(sticky).length > 0) {
      this.textStyle = { ...this.textStyle, ...sticky };
      this.drawings.setTextStyle(this.textStyle);
      this.toolbar.setTextColor(this.textStyle.color);
      if (final) post({ type: 'textStyleChanged', style: sticky });
    }
    this.showTextStyle();
  }

  /** Deletes drawings, text boxes and highlights together: one undo step. */
  private deleteAnnotations(drawings: Drawing[], highlightIds: string[], label: string): void {
    const highlights = highlightIds.map((id) => this.highlights.snapshot(id)).filter((h): h is Highlight => h !== undefined);
    if (drawings.length + highlights.length === 0) return;
    // After any drawing still being stored, so what was just drawn can be deleted too.
    this.drawingCommits = this.drawingCommits.then(() => {
      const ops: EditOp[] = [];
      for (const shown of drawings) ops.push({ kind: 'deleteDrawing', drawing: this.drawings.storedOf(shown.id) ?? shown });
      for (const highlight of highlights) ops.push({ kind: 'delete', highlight });
      const op: EditOp = ops.length === 1 ? ops[0] : { kind: 'batch', ops };
      void this.apply(op);
      this.undoStack.record(op, label);
    });
  }

  // ---------- The selection: delete, copy, cut, paste ----------

  /** Deletes everything that is selected (Delete, the select tray, Cut). False when nothing is selected. */
  private deleteSelection(cut = false): boolean {
    const { drawings: ids, highlights } = this.drawings.selection;
    const drawings = ids.map((id) => this.drawings.get(id)).filter((d): d is Drawing => d !== undefined);
    const count = drawings.length + highlights.length;
    if (count === 0) return false;
    const notes = highlights.filter((id) => this.highlights.get(id)?.data.note).length;
    const one = drawings[0] ? (isTextDrawing(drawings[0]) ? 'text box' : 'drawing') : 'highlight';
    this.drawingPopover.hide();
    this.textPopover.hide();
    this.popover.hide(false);
    this.drawings.clearSelection();
    const verb = cut ? 'Cut' : 'Delete';
    this.deleteAnnotations(drawings, highlights, count === 1 ? `${verb} ${one}` : `${verb} ${count} annotations`);
    const done = cut ? 'cut' : 'deleted';
    const withNotes = notes === 0 ? '' : notes === 1 && count === 1 ? ' and its note' : notes === 1 ? ', one with a note,' : `, ${notes} with notes,`;
    const message = count === 1 ? `${one[0].toUpperCase()}${one.slice(1)}${withNotes} ${done}.` : `${count} annotations${withNotes} ${done}.`;
    this.toast.show(message, { action: this.undoAction() });
    return true;
  }

  /**
   * What Copy takes of the selection: the drawings and text boxes (to paste them), and as plain
   * text what the highlights mark and what the text boxes say, in reading order.
   */
  private clipData(): { json: string; text: string; items: number; highlights: number } | undefined {
    const refs = this.drawings.selectionInOrder();
    if (refs.length === 0) return undefined;
    const lines: string[] = [];
    let highlights = 0;
    for (const ref of refs) {
      if (ref.kind === 'highlight') {
        highlights++;
        const text = this.highlights.get(ref.id)?.data.target.selector[0].exact;
        if (text) lines.push(text);
      } else {
        const drawing = this.drawings.get(ref.id);
        if (drawing && isTextDrawing(drawing)) lines.push(drawing.text);
      }
    }
    const items = this.drawings.clipItems();
    return { json: items.length > 0 ? encodeClip(items) : '', text: lines.join('\n\n'), items: items.length, highlights };
  }

  /** The browser copies (Ctrl+C, or a button asked it to): the selection goes on the clipboard. False when there is nothing of ours to copy. */
  private copyTo(data: DataTransfer | null): boolean {
    const clip = this.clipData();
    if (!clip || !data) return false;
    data.setData('text/plain', clip.text);
    if (clip.json) data.setData(CLIP_MIME, clip.json);
    this.copyHandled = true;
    this.copied(clip);
    return true;
  }

  private copied(clip: { json: string; text: string; items: number; highlights: number }): void {
    const cut = this.cutNext;
    this.clip = clip.json ? { json: clip.json, text: clip.text, cut } : undefined;
    this.pasteRun = undefined;
    if (cut) {
      this.deleteSelection(true);
      return;
    }
    const paste = `${MOD_KEY}+V pastes`;
    if (clip.items === 0) this.toast.show(clip.highlights === 1 ? 'Copied the text of the highlight.' : `Copied the text of ${clip.highlights} highlights.`);
    else if (clip.highlights > 0) this.toast.show(`Copied. ${paste} the drawings and text boxes on the page in view; highlights are copied as text.`, { durationMs: 7000 });
    else this.toast.show(`Copied. ${paste} ${clip.items === 1 ? 'it' : 'them'} on the page in view.`);
  }

  /** Copy (or cut) from a button or a key: through the browser's own copy, so the clipboard gets what Ctrl+C gives it. */
  private copySelection(cut = false): void {
    const clip = this.clipData();
    if (!clip) return;
    this.cutNext = cut;
    this.copyHandled = false;
    try {
      document.execCommand('copy');
    } catch {
      // Handled below.
    }
    // The webview could not write the clipboard itself: the host writes the text, and the drawings stay here.
    if (!this.copyHandled) {
      if (clip.text) post({ type: 'copyText', text: clip.text });
      this.copied(clip);
    }
    this.cutNext = false;
  }

  /** Paste from the select tray: through the browser's own paste; when it does not paste, what was copied here last. */
  private pasteFromButton(): void {
    this.pasteHandled = false;
    try {
      document.execCommand('paste');
    } catch {
      // Handled below.
    }
    if (this.pasteHandled) return;
    if (!this.clip || !this.pasteClip(this.clip.json)) this.toast.show('Nothing to paste. Copy a drawing or a text box first.');
  }

  /**
   * Pastes copied drawings and text boxes: the first page of what was copied lands on the page in
   * view. They become the selection, so a drag puts them where they belong. False when `json` is
   * not a copy of ours.
   */
  private pasteClip(json: string): boolean {
    const items = decodeClip(json);
    if (items.length === 0 || !this.hasDocument) return false;
    // What is pasted is selected, to be moved: not something the pen or the text tool does.
    if (this.drawings.mode === 'draw' || this.drawings.mode === 'text') this.setMode('select');
    if (this.marker.placing) this.marker.stopPlacing();
    const page = this.viewer.pdfViewer.currentPageNumber - 1;
    const first = Math.min(...items.map((item) => item.drawing.pageIndex));
    const again = this.pasteRun?.json === json && this.pasteRun.page === page ? this.pasteRun : undefined;
    // A copy on the page of its original would cover it: it goes a step down and to the right, and
    // every next paste a step further. (What was cut left its place free; what comes from another
    // document has no original here.)
    const local = this.clip?.json === json;
    const steps = again ? again.steps + 1 : local && !this.clip?.cut && page === first ? 1 : 0;
    this.pasteRun = { json, page, steps };
    this.hideFloating();
    const placed = this.drawings.paste(items, page, steps * PASTE_STEP);
    if (placed.length === 0) return true;
    void this.commitDrawings(placed.length > 1 ? `Paste ${placed.length} annotations` : isTextDrawing(placed[0]) ? 'Paste text box' : 'Paste drawing', placed);
    this.drawings.setSelection(placed.map((d) => d.id));
    if (!this.drawings.isVisible(placed[0].id)) this.drawings.reveal(placed[0].id);
    return true;
  }

  /**
   * Copy and paste of the selection, through the browser's clipboard events (Ctrl+C and Ctrl+V,
   * the Edit menu). Text fields, the text box being typed in and selected text of the page keep
   * the browser's own copy and paste.
   */
  private bindClipboard(): void {
    const ours = (): boolean => {
      if (isTextField(document.activeElement)) return false;
      const selection = window.getSelection();
      return !selection || selection.isCollapsed;
    };
    // In the capture phase: the text layer of a page has a copy handler of its own (PDF.js puts
    // the selected text on the clipboard there, and stops the event), and a click on a highlight
    // leaves the keyboard in that layer.
    document.addEventListener(
      'copy',
      (e) => {
        if (!ours() || !this.copyTo(e.clipboardData)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
      },
      true,
    );
    document.addEventListener(
      'paste',
      (e) => {
        if (isTextField(document.activeElement)) return;
        // What was copied in a viewer (this one or another). Else what was copied here last, if
        // the clipboard still holds the text that went with it, or cannot be read at all.
        const data = e.clipboardData;
        const readable = (data?.types.length ?? 0) > 0;
        const here = this.clip && (!readable || data?.getData('text/plain') === this.clip.text) ? this.clip.json : '';
        const json = data?.getData(CLIP_MIME) || here;
        if (!json || !this.pasteClip(json)) return;
        this.pasteHandled = true;
        e.preventDefault();
        e.stopImmediatePropagation();
      },
      true,
    );
  }

  /** Every drawing ('ink') or every text box ('text'). The host already asked the reader to confirm. */
  private deleteAllDrawings(kind: 'ink' | 'text'): void {
    this.drawings.commitEditing();
    void this.drawingCommits.then(() => {
      // Those that are not shown (their content is gone) too.
      const all = this.drawings.allStored.filter((d) => isTextDrawing(d) === (kind === 'text'));
      if (all.length === 0) return;
      const one = kind === 'text' ? 'text box' : 'drawing';
      const many = kind === 'text' ? 'text boxes' : 'drawings';
      void this.commitDrawings(`Delete all ${many}`, [], all);
      this.toast.show(`Deleted ${all.length} ${all.length === 1 ? one : many}.`, { action: this.undoAction() });
    });
  }

  private setMarker(marker: ReadingMarker | null, label: string): void {
    const op: EditOp = { kind: 'marker', before: this.marker.value, after: marker };
    // Placed just now on the page shown: it is drawn where the reader put it.
    post({ type: 'setMarker', marker });
    this.marker.set(marker, true);
    this.undoStack.record(op, label);
    this.toast.show(marker ? 'Reading position saved. The document opens here next time.' : 'Reading marker removed.', { action: this.undoAction() });
  }

  // ---------- Reading marker ----------

  private toggleMarkerPlacement(): void {
    if (this.marker.placing) {
      this.marker.stopPlacing();
      return;
    }
    if (!this.hasDocument || !this.textReady()) return;
    this.hideFloating();
    // The highlight tool, draw mode, text mode and placing the marker exclude each other.
    if (this.toolActive) this.setTool(false, true);
    this.setTranslate(false);
    this.setGlossary(false);
    this.setMode('off');
    this.marker.startPlacing();
  }

  private onPlacingChanged(placing: boolean): void {
    this.toolbar.setMarkerState(this.marker.value !== null, placing);
    this.syncTrays();
  }

  private goToMarker(): void {
    if (!this.marker.value) {
      this.toast.show('No reading marker yet. Use the bookmark button, then click the line where you stopped.');
      return;
    }
    if (narrowPanel()) this.setListOpen(false, false);
    // (In the first part of a long document, the marker may be on a page that is not there yet.)
    if (!this.marker.goTo() && this.partial) this.toast.show('The page of the reading marker is still being converted. It is there in a moment.');
  }

  private removeMarker(): void {
    if (this.marker.value) this.setMarker(null, 'Remove reading marker');
  }

  private markSelection(): void {
    const marker = this.marker.markerAtSelection();
    this.selectionBar.hide();
    window.getSelection()?.removeAllRanges();
    if (marker) this.setMarker(marker, 'Mark reading position');
  }

  private showMarkerPopover(x: number, y: number): void {
    const marker = this.marker.value;
    if (!marker) return;
    this.noteTooltip.hide();
    const quote = marker.selector?.[0].exact.replace(/\s+/g, ' ').trim();
    const line = quote ? (quote.length > 120 ? `${quote.slice(0, 119)}…` : quote) : `Page ${(this.marker.pageIndex ?? marker.pageIndex) + 1}`;
    this.markerPopover.show(line, ReadingMarkerController.day(marker), x, y);
  }

  // ---------- Notes ----------

  private highlightWithNote(): void {
    const [x, y] = this.selectionBar.position;
    this.selectionBar.hide();
    const created = this.highlights.createFromSelection(this.color);
    if (!created) return;
    this.drawings.setSelection([], [created.id]);
    this.popover.show(created.id, { color: created.color }, x, y + 30, { editNote: true });
  }

  private editNoteOf(id: string): void {
    if (narrowPanel()) this.setListOpen(false, false);
    this.highlights.reveal(id);
    setTimeout(() => {
      const rt = this.highlights.get(id);
      if (!rt) return;
      const r = this.highlights.clientRectOf(id);
      const x = r ? (r.left + r.right) / 2 : window.innerWidth / 2;
      const y = r ? r.bottom : window.innerHeight / 3;
      this.drawings.setSelection([], [id]);
      this.popover.show(id, rt.data, x, y, { editNote: true });
    }, 150);
  }

  // ---------- UI state ----------

  private command(command: ViewerCommand): void {
    post({ type: 'command', command });
  }

  private setTool(active: boolean, notify: boolean): void {
    if (active && !this.textReady()) return;
    if (active) {
      // The highlight tool, the translate tool, the glossary tool, draw mode, text mode and placing the marker exclude each other.
      this.setMode('off');
      this.setTranslate(false);
      this.setGlossary(false);
      if (this.marker.placing) this.marker.stopPlacing();
    }
    this.toolActive = active;
    document.body.classList.toggle('mpv-tool-active', active);
    this.toolbar.setTool(active);
    this.syncTrays();
    if (notify) post({ type: 'toolChanged', active });
    if (active && this.highlights.selectionRange()) this.highlights.createFromSelection(this.color);
  }

  // ---------- The selection bar, or none ----------

  private setQuietSelection(quiet: boolean): void {
    this.quietSelection = quiet;
    this.toolbar.setQuietSelection(quiet);
    if (quiet) this.selectionBar.hide();
  }

  /** From More: turns the selection bar off or on again, for all files, and says what that means. */
  private toggleQuietSelection(): void {
    const quiet = !this.quietSelection;
    this.setQuietSelection(quiet);
    post({ type: 'quietSelectionChanged', quiet });
    this.toast.show(
      quiet
        ? 'Selecting text opens nothing now. To highlight, translate or define a term, turn that tool on first.'
        : 'Selecting text opens the bar again: highlight, note, reading marker, translate, define.',
      { durationMs: 6000 },
    );
  }

  // ---------- Translating ----------

  /** The translate tool: while it is on, text that is selected is translated. It excludes the other tools. */
  private setTranslate(active: boolean): void {
    if (active === this.translateActive || (active && this.languages.length === 0)) return;
    if (active && !this.textReady()) return;
    if (active) {
      this.setMode('off');
      if (this.toolActive) this.setTool(false, true);
      this.setGlossary(false);
      if (this.marker.placing) this.marker.stopPlacing();
      this.hideFloating();
    } else {
      this.translation.hide();
      menu().close();
    }
    this.translateActive = active;
    document.body.classList.toggle('mpv-translate-active', active);
    this.toolbar.setTranslating(active);
    this.syncTrays();
    // Text that is selected already is what the reader wants translated.
    if (active && this.highlights.selectionRange()) {
      const r = window.getSelection()?.getRangeAt(0).getBoundingClientRect();
      if (r) this.translateSelection(r.left + r.width / 2, r.bottom);
    }
  }

  /** The two menus (of the tray and of the popover) show the same languages. */
  private showTranslateLanguages(): void {
    const detected = this.translating?.detected;
    this.translateTray.picker.set(this.translateFrom, this.translateTo);
    this.translation.picker.set(this.translateFrom, this.translateTo, detected);
  }

  /** A language was picked in either menu: remembered (the one translated into, for all files), and what is shown is translated again. */
  private setTranslateLanguages(from: string, to: string, byReader = true): void {
    const changed = from !== this.translateFrom || to !== this.translateTo;
    if (byReader && to !== this.translateTo) post({ type: 'translateTargetChanged', to });
    this.translateFrom = from;
    this.translateTo = to;
    if (this.translating && changed) this.translating.detected = undefined;
    this.showTranslateLanguages();
    if (byReader && changed && this.translation.visible && this.translating) this.requestTranslation();
  }

  /** Translates the text that is selected on the pages; the result opens at (x, y). */
  private translateSelection(x: number, y: number): void {
    const range = this.highlights.selectionRange();
    if (!range) return;
    const text = this.highlights.readingTextOf(range[0], range[1]);
    if (!text) return;
    this.openTranslation({ text, context: this.highlights.contextOf(range[0], range[1], CONTEXT_CHARS), range }, x, y);
  }

  /** Translates the text of a highlight. */
  private translateHighlight(id: string, x: number, y: number): void {
    const rt = this.highlights.get(id);
    if (!rt) return;
    const range = this.highlights.rangeOf(id);
    // A highlight whose text is not in this version is translated as it was stored.
    const text = range ? this.highlights.readingTextOf(range[0], range[1]) : rt.data.target.selector[0].exact;
    if (!text) return;
    this.openTranslation({ text, context: range ? this.highlights.contextOf(range[0], range[1], CONTEXT_CHARS) : text, highlightId: id }, x, y);
  }

  private openTranslation(source: { text: string; context: string; range?: [number, number]; highlightId?: string }, x: number, y: number): void {
    this.popover.hide();
    this.selectionBar.hide();
    this.noteTooltip.hide();
    // (Closing the popover that is open, if any, cancels what it was waiting for.)
    this.translation.hide();
    this.translating = { requestId: 0, ...source };
    this.translation.setNoteTarget(this.readOnly ? undefined : source.highlightId ? 'add' : 'new');
    this.showTranslateLanguages();
    this.translation.open(x, y);
    this.requestTranslation();
  }

  /** Asks the host for the translation of what the popover is about (again, after another language was picked). */
  private requestTranslation(): void {
    const source = this.translating;
    if (!source) return;
    source.requestId = ++this.translateSeq;
    this.translation.restart();
    if (source.text.length > MAX_TRANSLATE_CHARS) {
      this.translation.update({
        status: 'error',
        problem: 'too-long',
        message: `That is more than ${MAX_TRANSLATE_CHARS.toLocaleString('en-US')} characters. Select less to translate it.`,
        to: this.translateTo,
      });
      return;
    }
    this.translation.update({ status: 'working', step: this.translateFrom === AUTO ? 'detecting' : 'translating', to: this.translateTo });
    post({ type: 'translate', requestId: source.requestId, text: source.text, context: source.context, from: this.translateFrom, to: this.translateTo });
  }

  /** "Save as note": the translation becomes the note of a highlight on the text (a new one, or the one that was translated). */
  private saveTranslationAsNote(translated: string): void {
    const source = this.translating;
    if (!source || this.readOnly) return;
    let id = source.highlightId;
    let before = id ? (this.highlights.get(id)?.data.note ?? '') : '';
    if (!id) {
      const created = source.range ? this.highlights.createFromSelection(this.color, source.range) : undefined;
      if (!created) {
        this.toast.show('The text is not on the pages any more, so there is nothing to put the note on.');
        return;
      }
      id = created.id;
      before = '';
      // From now on the popover is about that highlight: saving again does not make another one.
      source.highlightId = id;
      this.translation.setNoteTarget('add');
    }
    if (before.includes(translated)) {
      this.toast.show('The note has this translation already.');
      return;
    }
    const note = (before ? `${before}\n\n${translated}` : translated).slice(0, MAX_NOTE_LENGTH);
    this.changeHighlight(id, { note }, 'Save translation as note');
    this.toast.show(before ? 'Translation added to the note.' : 'Highlighted, with the translation as its note.', { action: this.undoAction() });
  }

  // ---------- The glossary ----------

  /** The glossary tool: while it is on, a word or a phrase that is selected is defined. It excludes the other tools. */
  private setGlossary(active: boolean): void {
    if (active === this.glossaryActive) return;
    if (active && !this.textReady()) return;
    if (active) {
      this.setMode('off');
      if (this.toolActive) this.setTool(false, true);
      this.setTranslate(false);
      if (this.marker.placing) this.marker.stopPlacing();
      this.hideFloating();
    } else {
      this.definePopover.hide();
    }
    this.glossaryActive = active;
    document.body.classList.toggle('mpv-glossary-active', active);
    this.toolbar.setDefining(active);
    this.syncTrays();
    // Text that is selected already is what the reader wants to define.
    if (active && this.highlights.selectionRange()) {
      const r = window.getSelection()?.getRangeAt(0).getBoundingClientRect();
      if (r) this.defineSelection(r.left + r.width / 2, r.bottom);
    }
  }

  /**
   * Defines what is selected on the pages; the popover opens at (x, y). If the glossary has the
   * term already, it opens for changing. The term is the selection as it reads (a word cut at the
   * end of a line is whole again) when the document has it written so, else as it stands there.
   */
  private defineSelection(x: number, y: number): void {
    const range = this.highlights.selectionRange();
    const text = this.highlights.textModel?.text;
    if (!range || !text) return;
    const raw = text.slice(range[0], range[1]);
    if (raw.length > MAX_TERM_LENGTH) {
      this.toast.show(`A term is a word, an acronym or a short phrase: up to ${MAX_TERM_LENGTH} characters. Select less to define it.`, { durationMs: 6000 });
      return;
    }
    const reading = cleanTerm(this.highlights.readingTextOf(range[0], range[1]));
    const term = reading && reading !== raw && occursIn(text, reading) ? reading : cleanTerm(raw);
    if (!term) return;
    this.openDefine(this.glossary.byKey(term) ?? { term }, x, y);
  }

  private openDefine(source: { id?: string; term: string; definition?: string }, x: number, y: number): void {
    this.popover.hide();
    this.selectionBar.hide();
    this.noteTooltip.hide();
    this.markerPopover.hide();
    this.translation.hide();
    this.termPopover.hide();
    this.definePopover.hide();
    this.definePopover.show(source, x, y);
  }

  /** A marked term was clicked: what it means, with Edit and Delete. */
  private showTerm(id: string, x: number, y: number): void {
    const term = this.glossary.get(id);
    if (!term) return;
    this.popover.hide();
    this.selectionBar.hide();
    this.noteTooltip.hide();
    this.markerPopover.hide();
    this.translation.hide();
    this.definePopover.hide();
    this.termPopover.show(term, this.glossary.count(id), x, y);
  }

  /** Opens a term for changing: where its popover was, or (from the list) at a place where it is written. */
  private editTerm(id: string, x?: number, y?: number): void {
    const term = this.glossary.get(id);
    if (!term) return;
    if (x !== undefined && y !== undefined) {
      this.openDefine(term, x, y);
      return;
    }
    if (narrowPanel()) this.setListOpen(false, false);
    void this.glossary.reveal(id).then((index) => {
      // (The page it went to may still be rendering: a moment later the place is on screen.)
      setTimeout(() => {
        const current = this.glossary.get(id);
        if (!current) return;
        const r = index === undefined ? undefined : this.glossary.screenRectOf(index);
        const view = this.container.getBoundingClientRect();
        this.openDefine(current, r ? (r.left + r.right) / 2 : view.left + view.width / 2, r ? r.bottom : view.top + view.height / 3);
      }, 200);
    });
  }

  /**
   * Stores a term the reader defined or changed (one undo step). Returns what keeps it from being
   * stored (the popover says it), or undefined when it is stored.
   */
  private saveTerm(id: string | undefined, rawTerm: string, rawDefinition: string): string | undefined {
    const term = cleanTerm(rawTerm);
    const definition = cleanDefinition(rawDefinition);
    if (!term) return 'Write the term.';
    if (!definition) return 'Write what it means.';
    const before = id ? this.glossary.get(id) : undefined;
    const other = this.glossary.byKey(term);
    if (other && other.id !== before?.id) return `“${other.term}” is in the glossary already.`;
    if (!before && this.glossary.size >= MAX_TERMS) return `A glossary holds up to ${MAX_TERMS.toLocaleString('en-US')} terms.`;
    if (before && before.term === term && before.definition === definition) return undefined;
    const now = new Date().toISOString();
    const after: GlossaryTerm = { id: before?.id ?? crypto.randomUUID(), term, definition, createdAt: before?.createdAt ?? now, updatedAt: now };
    const op: EditOp = { kind: 'term', before: before ?? null, after };
    void this.apply(op);
    this.undoStack.record(op, before ? 'Edit term' : 'Define term');
    // A new term (or one written differently now): how often it is marked, so the reader sees that it worked.
    if (!before || before.term !== term) {
      const count = this.glossary.count(after.id);
      const marked = count === 0 ? 'It is not written in this document as a word of its own.' : `Marked ${count === 1 ? 'once' : `${count} times`} in this document.`;
      this.toast.show(`“${term}” is in the glossary. ${marked}`, { action: this.undoAction(), durationMs: 6000 });
    }
    return undefined;
  }

  private removeTerm(id: string): void {
    const before = this.glossary.get(id);
    if (!before) return;
    this.termPopover.hide();
    const op: EditOp = { kind: 'term', before, after: null };
    void this.apply(op);
    this.undoStack.record(op, 'Delete term');
    this.toast.show(`“${before.term}” deleted from the glossary.`, { action: this.undoAction() });
  }

  /** Terms the reader picked from other documents: those the glossary does not have yet are added, as one undo step. */
  private importTerms(incoming: { term: string; definition: string }[]): void {
    const now = new Date().toISOString();
    const ops: EditOp[] = [];
    const keys = new Set<string>();
    for (const item of incoming) {
      const term = cleanTerm(String(item?.term ?? ''));
      const definition = cleanDefinition(String(item?.definition ?? ''));
      const key = termKey(term);
      if (!term || !definition || keys.has(key) || this.glossary.byKey(term)) continue;
      if (this.glossary.size + ops.length >= MAX_TERMS) break;
      keys.add(key);
      ops.push({ kind: 'term', before: null, after: { id: crypto.randomUUID(), term, definition, createdAt: now, updatedAt: now } });
    }
    if (ops.length === 0) {
      this.toast.show('The glossary of this document has these terms already.');
      return;
    }
    const op: EditOp = ops.length === 1 ? ops[0] : { kind: 'batch', ops };
    void this.apply(op);
    this.undoStack.record(op, ops.length === 1 ? 'Import term' : `Import ${ops.length} terms`);
    this.toast.show(ops.length === 1 ? 'One term added to the glossary of this document.' : `${ops.length} terms added to the glossary of this document.`, {
      action: this.undoAction(),
      durationMs: 6000,
    });
  }

  /** Draw mode, text mode or neither. Turning one on turns off the highlight tool, the translate tool, the glossary tool and placing the marker. */
  private setMode(mode: DrawingMode): void {
    if (mode === this.drawings.mode) return;
    if (mode !== 'off' && !this.textReady()) return;
    if (mode !== 'off') {
      if (this.toolActive) this.setTool(false, true);
      this.setTranslate(false);
      this.setGlossary(false);
      if (this.marker.placing) this.marker.stopPlacing();
      this.hideFloating();
      window.getSelection()?.removeAllRanges();
    }
    this.colorPicker.close();
    menu().close();
    const bars = this.trays.map((tray) => tray.element);
    const barFocused = bars.some((bar) => bar.contains(document.activeElement));
    this.drawings.setMode(mode);
    this.syncTrays();
    this.toolbar.setDrawing(mode === 'draw');
    this.toolbar.setText(mode === 'text');
    this.toolbar.setSelecting(mode === 'select');
    this.showTextStyle();
    if (barFocused && !bars.some((bar) => !bar.hidden && bar.contains(document.activeElement))) this.container.focus({ preventScroll: true });
    if (mode === 'draw' && this.drawHint) {
      this.drawHint = false;
      post({ type: 'drawHintShown' });
      this.toast.show('Drag on the page to draw. Shift keeps shapes even. Esc stops drawing.', { durationMs: 7000 });
    }
    if (mode === 'text' && this.textHint) {
      this.textHint = false;
      post({ type: 'textHintShown' });
      this.toast.show('Click on the page to type, or drag to set the width first. Esc stops adding text.', { durationMs: 7000 });
    }
  }

  private get trays(): (HighlightTray | DrawingBar | TextBar | SelectTray | TranslateTray | GlossaryTray | HintTray)[] {
    return [this.highlightTray, this.drawingBar, this.textBar, this.selectTray, this.translateTray, this.glossaryTray, this.markerTray];
  }

  /**
   * Shows the tray of the tool that is on (or of placing the marker), and no other. A tray that
   * opens or closes moves the pages down or up by its height (more than one row when it wraps in
   * a narrow viewer): the pages are scrolled by as much, so they stay where they were on screen.
   */
  private syncTrays(): void {
    // Called while the controllers are still being built.
    if (!this.drawings || !this.marker) return;
    const top = this.container.getBoundingClientRect().top;
    const mode = this.drawings.mode;
    this.highlightTray.visible = this.toolActive;
    this.drawingBar.visible = mode === 'draw';
    this.textBar.visible = mode === 'text';
    this.selectTray.visible = mode === 'select';
    this.translateTray.visible = this.translateActive;
    this.glossaryTray.visible = this.glossaryActive;
    this.markerTray.visible = this.marker.placing;
    const moved = this.container.getBoundingClientRect().top - top;
    if (moved !== 0) this.container.scrollTop += moved;
  }

  /** Changes the drawing tool, ink, width or eraser size (remembered for all files unless `notify` is false). */
  private setDrawStyle(style: Partial<DrawStyle>, notify = true): void {
    if (style.tool) {
      this.drawings.setTool(style.tool);
      this.drawingBar.setTool(style.tool);
    }
    if (style.color) {
      this.drawings.setColor(style.color);
      this.drawingBar.setColor(style.color);
      this.toolbar.setInk(style.color);
    }
    if (style.width) this.drawings.setWidth(style.width);
    if (style.eraserWidth) this.drawings.setEraserWidth(style.eraserWidth);
    // The three widths show the stroke's, or the eraser's size while it is the tool.
    this.drawingBar.setWidth(this.drawings.tool === 'eraser' ? this.drawings.eraserWidth : this.drawings.width);
    if (notify) post({ type: 'drawStyleChanged', style });
  }

  /** The undo button says what it would take back: the last change, or the typing in a text box. */
  private showUndo(): void {
    const label = this.drawings.editing ? 'typing' : this.undoStack.nextUndo;
    this.toolbar.setUndo(label, `${MOD_KEY}+Z`);
  }

  /**
   * The selection changed. One drawing or text box that is selected shows its popover, and so do
   * several drawings, or several text boxes, selected with nothing else: one popover for all of
   * them. One highlight shows its own (at the click). Popovers of anything else close.
   */
  private onSelectionChanged(id: string | undefined, popover: boolean, at?: [number, number]): void {
    // Called while the controllers are still being built.
    if (!this.popover || !this.drawingPopover || !this.textPopover) return;
    const { drawings, highlights } = this.drawings.selection;
    this.selectTray.setCount(drawings.length + highlights.length);
    const highlight = drawings.length === 0 && highlights.length === 1 ? highlights[0] : undefined;
    if (this.popover.visible && this.popover.highlightId !== highlight) this.popover.hide();
    if (highlight && popover && this.popover.highlightId !== highlight) {
      const rt = this.highlights.get(highlight);
      const r = this.highlights.clientRectOf(highlight);
      const [x, y] = at ?? (r ? [(r.left + r.right) / 2, r.bottom] : [window.innerWidth / 2, window.innerHeight / 3]);
      if (rt) {
        this.drawingPopover.hide();
        this.textPopover.hide();
        this.markerPopover.hide();
        this.noteTooltip.hide();
        this.popover.show(highlight, rt.data, x, y);
      }
    }
    if (this.drawings.textActive) this.showTextStyle();
    const alone = id ? this.drawings.get(id) : undefined;
    const group: Drawing[] = !popover ? [] : alone ? [alone] : (this.selectedGroup() ?? []);
    const drawing = group[0];
    const r = this.clientRectAround(group);
    if (this.colorPicker.openedFrom && (this.drawingPopover.element.contains(this.colorPicker.openedFrom) || this.textPopover.element.contains(this.colorPicker.openedFrom))) {
      if (!drawing || drawing.id !== (this.drawingPopover.drawingId ?? this.textPopover.textId)) this.colorPicker.close();
    }
    if (!drawing || !r) {
      this.drawingPopover.hide();
      this.textPopover.hide();
      return;
    }
    this.popover.hide();
    this.markerPopover.hide();
    this.noteTooltip.hide();
    this.selectionBar.hide();
    // Under the middle of what is selected. Several may reach beyond what is in view: the popover stays in the viewer.
    const view = this.container.getBoundingClientRect();
    const x = Math.min(Math.max((r.left + r.right) / 2, view.left), view.right);
    const y = Math.min(Math.max(r.bottom, view.top), view.bottom - 12);
    if (isTextDrawing(drawing)) {
      this.drawingPopover.hide();
      this.textPopover.setAttached(this.attachmentOf(drawing.id));
      this.textPopover.show(group.filter(isTextDrawing), x, y);
    } else {
      this.textPopover.hide();
      this.drawingPopover.setAttached(this.attachmentOf(drawing.id));
      this.drawingPopover.show(this.inkView(group.filter(isInkDrawing)), x, y);
    }
  }

  /** The rectangle on screen around these drawings and text boxes (those whose page is shown). */
  private clientRectAround(drawings: Drawing[]): { left: number; top: number; right: number; bottom: number } | undefined {
    let around: { left: number; top: number; right: number; bottom: number } | undefined;
    for (const drawing of drawings) {
      const r = this.drawings.clientRectOf(drawing.id);
      if (!r) continue;
      around = around
        ? { left: Math.min(around.left, r.left), top: Math.min(around.top, r.top), right: Math.max(around.right, r.right), bottom: Math.max(around.bottom, r.bottom) }
        : { ...r };
    }
    return around;
  }

  private pickColor(color: HighlightColor, createFromSelection = true): void {
    this.color = color;
    this.showColor(color);
    post({ type: 'colorChanged', color });
    if (createFromSelection && this.highlights.selectionRange()) this.highlights.createFromSelection(color);
  }

  /** The color new highlights get: the band of the highlighter, and the dot that is ringed in the tray and the selection bar. */
  private showColor(color: HighlightColor): void {
    this.toolbar.setColor(color);
    this.highlightTray.setColor(color);
    this.selectionBar.setColor(color);
  }

  private setListOpen(open: boolean, notify: boolean): void {
    this.sidebar.open = open;
    this.toolbar.setListOpen(open);
    if (open) this.renderList();
    if (notify) post({ type: 'listChanged', open });
  }

  private renderList(): void {
    if (!this.sidebar.open) return;
    const marker = this.marker?.value;
    // Called while the controllers are still being built (their first `changed` events).
    if (!this.drawings) return;
    // The glossary, by the alphabet (drawn with the rest, below).
    this.sidebar.setGlossary(
      this.glossary.all.map((data) => ({ data, count: this.glossary.count(data.id) })),
      false,
    );
    // Drawings as they are shown, then those whose content is not in this version.
    const shown = this.drawings.list().map((data) => ({ data, onPage: true, flags: this.drawings.flagsOf(data.id) }));
    const lost = this.drawings.orphans().map((o) => ({ data: o.drawing, onPage: false, orphan: { reason: o.result.reason } }));
    const listed = [...shown, ...lost];
    // In the first part of a long document, what is not on its pages is most likely further down:
    // it is not listed (nor called missing) until the whole document is there.
    const highlights = this.highlights.list().filter((rt) => !this.partial || rt.start !== undefined);
    this.sidebar.render(
      highlights.map((rt) => {
        const r = rt.resolution;
        const now = this.highlights.currentText(rt.data.id);
        return {
          data: rt.data,
          page: this.highlights.firstPageOf(rt.data.id),
          kind: r?.kind,
          reason: r?.reason,
          wasPage: r?.status === 'orphaned' ? r.state.found?.page : undefined,
          now: now !== undefined && now !== rt.data.target.selector[0].exact ? now : undefined,
          candidate: this.highlights.candidateOf(rt.data.id)?.text,
        };
      }),
      marker ? { marker, page: this.marker.pageIndex ?? marker.pageIndex, caveat: this.marker.caveat } : null,
      listed.filter((e) => isInkDrawing(e.data)).map((e) => ({ ...e, data: e.data as InkDrawing, thumbnail: this.drawings.thumbnail(e.data as InkDrawing) })),
      listed.filter((e) => isTextDrawing(e.data)).map((e) => ({ ...e, data: e.data as TextDrawing })),
    );
  }

  /**
   * Hides popovers and tooltips, and deselects a drawing. On scroll/zoom (`passive`) a note being
   * edited stays open, and a selected drawing stays selected (its popover closes).
   */
  private hideFloating(passive = false): void {
    if (!passive || !this.popover.editing) this.popover.hide();
    // The sounds panel hangs from the toolbar, so scrolling and zooming leave it open.
    if (!passive) this.sounds?.hide();
    // A translation is read: scrolling and zooming leave it where it is.
    if (!passive) this.translation.hide();
    this.selectionBar.hide();
    this.markerPopover.hide();
    this.noteTooltip.hide();
    this.drawingPopover.hide();
    this.textPopover.hide();
    this.termPopover.hide();
    // A term being defined stays open while the pages scroll or zoom, like a note being written.
    if (!passive) this.definePopover.hide();
    // A picker opened from a bar stays (the bar does not move); one opened from a popover goes with it.
    const from = this.colorPicker.openedFrom;
    if (from && (!passive || !(this.drawingBar.element.contains(from) || this.textBar.element.contains(from)))) this.colorPicker.close();
    // The same for a menu: one opened from a popover goes with it.
    const opener = menu().openedFrom;
    if (opener && (!passive || this.drawingPopover.element.contains(opener) || this.textPopover.element.contains(opener))) menu().close();
    if (!passive && !this.drawings.editing) this.drawings.clearSelection();
  }

  private saveState(): void {
    if (!this.uri) return;
    const location = this.viewer.captureLocation();
    setState({ uri: this.uri, pageNumber: location?.pageNumber, fraction: location?.fraction });
  }

  // ---------- Pointer and keyboard ----------

  private bindPointer(): void {
    const c = this.container;
    // Links in the PDF: internal destinations stay in PDF.js; everything else goes to the host.
    c.addEventListener(
      'click',
      (e) => {
        if (this.marker.placing) return;
        const link = (e.target as Element | null)?.closest?.('.annotationLayer a[href]') as HTMLAnchorElement | null;
        if (!link) return;
        const href = link.getAttribute('href') ?? '';
        if (href.startsWith('#') || link.classList.contains('internalLink')) return;
        e.preventDefault();
        e.stopPropagation();
        post({ type: 'openLink', href: link.href });
      },
      true,
    );

    c.addEventListener('pointerup', (e) => {
      if (e.button !== 0 || this.marker.placing || this.drawings.mode !== 'off') return;
      // Let the selection settle first.
      setTimeout(() => {
        const range = this.highlights.selectionRange();
        if (!range) return;
        if (this.toolActive) {
          this.highlights.createFromSelection(this.color);
        } else if (this.translateActive) {
          this.translateSelection(e.clientX, e.clientY);
        } else if (this.glossaryActive) {
          this.defineSelection(e.clientX, e.clientY);
        } else if (!this.quietSelection) {
          // (Defining is offered for what can be a term: a word, a short phrase.)
          this.selectionBar.show(e.clientX, e.clientY, range[1] - range[0] <= MAX_TERM_LENGTH);
        }
      }, 0);
    });

    c.addEventListener('click', (e) => {
      // Clicks of draw and text mode, and the click ending a press on a drawing, are the drawings' own.
      if (e.button !== 0 || this.drawings.consumeClick() || this.drawings.mode !== 'off') return;
      const badge = (e.target as Element | null)?.closest?.('.mpv-note-badge') as HTMLElement | null;
      if (badge?.dataset.id) {
        const r = badge.getBoundingClientRect();
        this.noteTooltip.hide();
        this.drawings.highlightClicked(badge.dataset.id, false, [r.left + r.width / 2, r.bottom]);
        return;
      }
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;
      if ((e.target as Element | null)?.closest?.('.annotationLayer a, .annotationLayer section, .mpv-marker-tab')) return;
      // A marked term of the glossary: what it means. It is the smaller thing under the pointer, so
      // it goes before a highlight on the same text. (With Ctrl the click is about selecting highlights.)
      const term = (isMac ? e.metaKey : e.ctrlKey) ? undefined : this.glossary.hitTest(e.clientX, e.clientY);
      if (term) {
        this.showTerm(term.id, (term.rect.left + term.rect.right) / 2, term.rect.bottom);
        return;
      }
      const id = this.highlights.hitTest(e.clientX, e.clientY);
      if (!id) {
        this.popover.hide();
        return;
      }
      this.noteTooltip.hide();
      // A click selects the highlight and shows its popover; with Ctrl it joins what is selected (or leaves it).
      this.drawings.highlightClicked(id, isMac ? e.metaKey : e.ctrlKey, [e.clientX, e.clientY]);
    });

    let frame = 0;
    c.addEventListener('pointermove', (e) => {
      if (frame || e.buttons !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (this.marker.placing || this.drawings.mode !== 'off') {
          this.noteTooltip.hide();
          this.glossary.setHover(undefined);
          c.classList.remove('mpv-over-highlight');
          return;
        }
        const badge = (e.target as Element | null)?.closest?.('.mpv-note-badge') as HTMLElement | null;
        const id = badge?.dataset.id ?? this.highlights.hitTest(e.clientX, e.clientY);
        // A term of the glossary can be clicked too: the hand, and a tint on the term.
        const term = badge ? undefined : this.glossary.hitTest(e.clientX, e.clientY);
        this.glossary.setHover(term?.index);
        c.classList.toggle('mpv-over-highlight', (!!id && !badge) || !!term);
        const note = id ? this.highlights.get(id)?.data.note : undefined;
        if (id && note && !this.popover.visible) this.noteTooltip.schedule(id, note, e.clientX, e.clientY);
        else this.noteTooltip.hide();
      });
    });
    c.addEventListener('pointerleave', () => {
      this.noteTooltip.hide();
      this.glossary.setHover(undefined);
    });

    document.addEventListener('selectionchange', () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) this.selectionBar.hide();
    });
    document.addEventListener('pointerdown', (e) => {
      const target = e.target as Node;
      // A menu belongs to what it was opened from (a popover, the text tray): a press in it is a press there.
      if (menu().contains(target)) return;
      // (A press with Ctrl or Shift on the pages may add to the selection: the highlight whose popover is open stays selected for it.)
      const adding = (e.ctrlKey || e.metaKey || e.shiftKey) && this.container.contains(target);
      if (!this.popover.element.contains(target) && !adding) this.popover.hide();
      if (!this.selectionBar.element.contains(target)) this.selectionBar.hide();
      if (!this.markerPopover.element.contains(target)) this.markerPopover.hide();
      // (The menus of the tray are about the translation that is open too: picking a language there translates it again.)
      if (!this.translation.contains(target) && !this.translateTray.element.contains(target)) this.translation.hide();
      // The glossary: what a term means closes; a term being defined is stored as far as it can be.
      if (!this.termPopover.element.contains(target)) this.termPopover.hide();
      if (!this.definePopover.contains(target)) this.definePopover.hide();
      // A press on the selected drawing hides its popover while it may move; it comes back after.
      // (Not while picking its color: the picker belongs to the popover.)
      if (!this.drawingPopover.element.contains(target) && !this.colorPicker.contains(target)) this.drawingPopover.hide();
      if (!this.textPopover.element.contains(target) && !this.colorPicker.contains(target)) this.textPopover.hide();
      this.noteTooltip.hide();
      // Typing in a text box ends with a press anywhere but the box, the text bar or the picker
      // (presses on the pages are the drawings' own: they decide).
      if (this.drawings.editing && !this.container.contains(target) && !this.textBar.element.contains(target) && !this.colorPicker.contains(target)) {
        this.drawings.commitEditing();
      }
    });
  }

  private bindKeys(): void {
    // Undo/redo of highlights, notes and the reading marker. Text fields keep their own undo.
    // Capture phase: handled here, VS Code never sees these keys while the viewer has focus.
    window.addEventListener(
      'keydown',
      (e) => {
        const mod = isMac ? e.metaKey : e.ctrlKey;
        if (!mod || e.altKey) return;
        const key = e.key.length === 1 ? e.key.toLowerCase() : e.code === 'KeyZ' ? 'z' : e.code === 'KeyY' ? 'y' : '';
        // Bold, italic and underline in the text box being edited (VS Code never gets these keys).
        const format = { b: 'bold', i: 'italic', u: 'underline' } as const;
        const formatKey = (e.key.length === 1 ? e.key.toLowerCase() : '') || e.code.replace(/^Key/, '').toLowerCase();
        if (!e.shiftKey && formatKey in format && this.drawings.editorFocused) {
          e.preventDefault();
          e.stopImmediatePropagation();
          const prop = format[formatKey as keyof typeof format];
          if (!e.repeat) this.changeTextStyle({ [prop]: !this.currentTextStyle()[prop] });
          return;
        }
        // The select tool: Ctrl+A selects every annotation, Ctrl+X cuts what is selected. (Copy and
        // paste come as clipboard events.) Text fields and selected text keep the browser's own.
        const plain = !e.shiftKey && !isTextField(document.activeElement) && (window.getSelection()?.isCollapsed ?? true);
        if (key === 'a' && plain && this.drawings.selecting) {
          e.preventDefault();
          e.stopImmediatePropagation();
          this.drawings.selectAll();
          return;
        }
        if (key === 'x' && plain && this.drawings.selectionCount > 0) {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (!e.repeat) this.copySelection(true);
          return;
        }
        const undo = key === 'z' && !e.shiftKey;
        const redo = (key === 'z' && e.shiftKey) || (!isMac && key === 'y' && !e.shiftKey);
        if (!undo && !redo) return;
        // Handled here in every case, so VS Code never routes the key to its own undo.
        e.stopImmediatePropagation();
        // A note box or the hex field: the browser undoes the typing there.
        if (isTextField(document.activeElement) && !this.drawings.editorFocused) return;
        e.preventDefault();
        this.undoOrRedo(undo);
      },
      true,
    );
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      // Esc cancels a shape being drawn (or a move); else it leaves draw or text mode; else it
      // closes things. (Esc in a text box ends typing there; in the color picker it closes it.)
      if (this.drawings.cancelGesture()) return;
      // Esc backs out of one thing at a time: a popover first (a menu and the color picker take
      // the key themselves), then the tool that is on.
      // (A term being defined: Esc leaves it without storing what was typed.)
      if (this.definePopover.visible) {
        this.definePopover.hide(false);
        return;
      }
      if (
        this.popover.visible ||
        this.selectionBar.visible ||
        this.markerPopover.visible ||
        this.drawingPopover.visible ||
        this.textPopover.visible ||
        this.translation.visible ||
        this.termPopover.visible
      ) {
        this.hideFloating();
        return;
      }
      // The select tool: Esc first lets go of what is selected.
      if (this.drawings.selecting && this.drawings.selectionCount > 0) {
        this.drawings.clearSelection();
        return;
      }
      if (this.drawings.mode !== 'off') {
        this.setMode('off');
        return;
      }
      if (this.marker.placing) {
        this.marker.stopPlacing();
        return;
      }
      if (this.toolActive) {
        this.setTool(false, true);
        return;
      }
      if (this.translateActive) {
        this.setTranslate(false);
        return;
      }
      if (this.glossaryActive) {
        this.setGlossary(false);
        return;
      }
      this.hideFloating();
      if (this.toolbar.hasFocus()) this.container.focus();
    });
    // Tool keys while drawing. Delete and Backspace delete what is selected, whatever it is: the
    // selected drawings, text boxes and highlights (one, or many), else the reading marker whose
    // popover is open. Enter edits what is selected alone: types in the text box, writes the
    // highlight's note. Only when the viewer itself has the keyboard (not a text field, a menu,
    // the color picker or the sounds panel).
    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      const focused = document.activeElement;
      if (isTextField(focused) || focused?.closest('.mpv-sounds, .mpv-menu, .mpv-status, .mpv-color-picker, .mpv-translation, .mpv-define-popover, select')) return;
      const tool = this.drawings.active ? TOOL_KEYS[e.key.toLowerCase()] : undefined;
      if (tool) {
        e.preventDefault();
        if (!e.repeat) this.setDrawStyle({ tool });
        return;
      }
      const selected = this.drawings.selectedId;
      const highlight = this.popover.visible && !this.popover.editing ? this.popover.highlightId : undefined;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (this.deleteSelection()) {
          // Done.
        } else if (this.markerPopover.visible) {
          this.markerPopover.hide();
          this.removeMarker();
        } else if (this.termPopover.termId) {
          // The term whose popover is open.
          this.removeTerm(this.termPopover.termId);
        } else {
          return;
        }
        e.preventDefault();
      } else if (e.key === 'Enter' && !focused?.closest('button, [role="button"]')) {
        const term = this.termPopover.termId;
        if (selected && this.drawings.get(selected)?.tool === 'text') this.editText(selected);
        else if (highlight) this.popover.editNote();
        else if (term) this.editTerm(term, ...this.termPopover.position);
        else return;
        e.preventDefault();
      }
    });
  }

  private bindDiagnostics(): void {
    // Anything the strict CSP blocks ends up in the extension's log ("Reading Room: Show Log").
    document.addEventListener('securitypolicyviolation', (e) => {
      log('warn', `CSP blocked ${e.blockedURI || 'inline content'} (${e.effectiveDirective})`);
    });
    window.addEventListener('error', (e) => log('error', `${e.message} (${e.filename}:${e.lineno})`));
    window.addEventListener('unhandledrejection', (e) => log('error', `Unhandled: ${String(e.reason)}`));
  }

  private bindFocus(): void {
    window.addEventListener('focus', () => post({ type: 'focus', focused: true }));
    window.addEventListener('blur', () => post({ type: 'focus', focused: false }));
    if (document.hasFocus()) post({ type: 'focus', focused: true });
  }
}

const root = document.getElementById('app');
if (root) {
  const config = JSON.parse(root.dataset.config ?? '{}') as Config;
  const app = new App(root, config);
  // For diagnostics from the webview developer tools (only this extension's code runs here).
  (window as unknown as { readingRoom: App }).readingRoom = app;
  void app.start();
}
