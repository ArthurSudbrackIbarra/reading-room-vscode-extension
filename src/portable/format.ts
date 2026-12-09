// The sidecar format: one document's portable annotations, one JSON object per line.
//
//   {"type":"reading-room","format":1}
//   {"type":"highlight","id":"…",…}
//   {"type":"drawing","id":"…",…}
//   {"type":"term","id":"…",…}
//
// What is portable is what the reader made: highlights (their color, their quote, their note and
// their anchor), drawings and text boxes (with what they are bound to) and glossary terms. Never
// what is derived or personal: states, positions found in a render, the reading marker, the zoom,
// paths, the undo history, text snapshots.
//
// The text is canonical, so the same annotations always give the same bytes: keys in a fixed
// order, lines in a fixed order, no time of writing. A sidecar may come from anyone, so reading
// is tolerant (BOM, CRLF, conflict markers, repeated headers and ids) and every line goes through
// the same checks the stores use. No `vscode`, no disk.
import { sanitizeDrawing, type Drawing } from '../shared/drawings';
import { sanitizeTerm, termKey, type GlossaryTerm } from '../shared/glossary';
import { isHighlightColor, type Highlight, type StoredRecord } from '../shared/types';
import { sanitizeHighlight } from '../store/HighlightStore';

/** The format this version writes. A sidecar or a mirror of a higher format is read only. */
export const PORTABLE_FORMAT = 1;
export const HEADER_TYPE = 'reading-room';
/** Larger sidecars are not read (treated as damaged). */
export const MAX_SIDECAR_BYTES = 8 * 1024 * 1024;
export const MAX_SIDECAR_LINES = 20_000;

export type LineType = 'highlight' | 'drawing' | 'term';
const TYPE_ORDER: Record<LineType, number> = { highlight: 0, drawing: 1, term: 2 };

/** One annotation as it is in a sidecar. */
export interface PortableLine {
  type: LineType;
  id: string;
  updatedAt: string;
  /** The canonical line (no line end). Two lines are equal when their texts are. */
  text: string;
  /** The line as an object (what `text` is made of). */
  value: Record<string, unknown>;
  /** Terms: what makes two terms the same term (`termKey`). */
  key?: string;
}

/** The annotations of one document in portable form: known lines by type and id, and lines of types this version does not know (kept as they were). */
export interface PortableSet {
  lines: PortableLine[];
  unknown: string[];
}

export const EMPTY_SET: PortableSet = { lines: [], unknown: [] };

export function lineKey(line: Pick<PortableLine, 'type' | 'id'>): string {
  return `${line.type}\u0000${line.id}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Puts keys in the canonical order: `type`, `id`, then the others by code unit; recursively. `undefined` is left out. */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : canonicalValue(v)));
  if (!isObject(value)) return value;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined && typeof value[k] !== 'function')
    .sort((a, b) => {
      const rank = (k: string) => (k === 'type' ? 0 : k === 'id' ? 1 : 2);
      return rank(a) - rank(b) || codeUnitCompare(a, b);
    });
  const out: Record<string, unknown> = {};
  for (const key of keys) out[key] = canonicalValue(value[key]);
  return out;
}

/** The canonical JSON text of a value: keys in the canonical order, no spaces. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

export function headerLine(format = PORTABLE_FORMAT): string {
  return canonicalJson({ type: HEADER_TYPE, format });
}

// ---------- From the stores to lines ----------

/** What of a highlight travels: the reader's intent, without its derived state and positions. */
export function projectHighlight(h: Highlight): Record<string, unknown> {
  const [quote] = h.target.selector;
  return {
    type: 'highlight',
    id: h.id,
    color: h.color,
    createdAt: h.createdAt,
    updatedAt: h.updatedAt,
    target: { selector: [{ type: 'TextQuoteSelector', exact: quote.exact, prefix: quote.prefix ?? '', suffix: quote.suffix ?? '' }] },
    ...(h.note !== undefined ? { note: h.note } : {}),
    // (An anchor made for another quote is not used: the viewer makes one from the quote.)
    ...(h.anchor !== undefined && h.anchor.exact === quote.exact ? { anchor: h.anchor } : {}),
  };
}

/** What of a drawing or text box travels: all of it with its binding, without the states found for it. */
export function projectDrawing(d: Drawing): Record<string, unknown> {
  const { anchorStates: _states, ...rest } = d;
  return { ...rest, type: 'drawing' };
}

export function projectTerm(t: GlossaryTerm): Record<string, unknown> {
  return { type: 'term', id: t.id, term: t.term, definition: t.definition, createdAt: t.createdAt, updatedAt: t.updatedAt };
}

function lineOf(type: LineType, value: Record<string, unknown>): PortableLine {
  const line: PortableLine = { type, id: String(value.id), updatedAt: String(value.updatedAt), text: canonicalJson(value), value };
  if (type === 'term') line.key = termKey(String(value.term));
  return line;
}

/** Puts lines in the canonical order: highlights, drawings, terms, each by id. */
export function sortLines(lines: PortableLine[]): PortableLine[] {
  return [...lines].sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || codeUnitCompare(a.id, b.id));
}

/** The portable part of a document's annotations and glossary. */
export function portableOf(record: Pick<StoredRecord, 'highlights' | 'drawings'>, terms: readonly GlossaryTerm[]): PortableSet {
  const lines = new Map<string, PortableLine>();
  const add = (line: PortableLine) => lines.set(lineKey(line), line);
  for (const h of record.highlights) add(lineOf('highlight', projectHighlight(h)));
  for (const d of record.drawings) add(lineOf('drawing', projectDrawing(d)));
  for (const t of terms) add(lineOf('term', projectTerm(t)));
  return { lines: sortLines([...lines.values()]), unknown: [] };
}

/**
 * The text of a sidecar, or undefined when the document has nothing to keep in one (no highlight,
 * drawing or term): it has no sidecar then.
 */
export function sidecarText(set: PortableSet): string | undefined {
  if (set.lines.length === 0) return undefined;
  const unknown = [...new Set(set.unknown)].sort(codeUnitCompare);
  return `${[headerLine(), ...sortLines(set.lines).map((l) => l.text), ...unknown].join('\n')}\n`;
}

/** The text of a set as a base (kept privately; empty when there is nothing). */
export function setText(set: PortableSet): string {
  return sidecarText(set) ?? '';
}

// ---------- From lines to what the stores keep ----------

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function isStamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

/**
 * A highlight from a line, checked by the store's own rules (note length, anchor), with the
 * defaults of what is derived (no state: the viewer finds it again). Undefined if it is not one.
 */
export function highlightFromValue(raw: Record<string, unknown>): Highlight | undefined {
  if (!isId(raw.id) || !isHighlightColor(raw.color)) return undefined;
  const target = isObject(raw.target) ? raw.target : undefined;
  const quote = Array.isArray(target?.selector) ? (target.selector[0] as unknown) : undefined;
  if (!isObject(quote) || quote.type !== 'TextQuoteSelector' || typeof quote.exact !== 'string' || quote.exact.length === 0) return undefined;
  const createdAt = isStamp(raw.createdAt) ? raw.createdAt : new Date(0).toISOString();
  const updatedAt = isStamp(raw.updatedAt) ? raw.updatedAt : createdAt;
  const exact = quote.exact;
  const candidate: Record<string, unknown> = {
    id: raw.id,
    color: raw.color,
    createdAt,
    updatedAt,
    status: 'anchored',
    target: {
      selector: [
        { type: 'TextQuoteSelector', exact, prefix: typeof quote.prefix === 'string' ? quote.prefix : '', suffix: typeof quote.suffix === 'string' ? quote.suffix : '' },
        { type: 'TextPositionSelector', start: -1, end: -1 },
      ],
      hints: { pages: [] },
    },
  };
  if (typeof raw.note === 'string') candidate.note = raw.note;
  // An anchor is only kept for the quote it was made for (the store does the same when it reads one).
  if (isObject(raw.anchor) && raw.anchor.exact === exact) candidate.anchor = structuredClone(raw.anchor);
  return sanitizeHighlight(candidate);
}

/** A drawing or text box from a line, checked by the store's rules (`onAdjusted`: it had to be simplified or shortened). */
export function drawingFromValue(raw: Record<string, unknown>, onAdjusted?: () => void): Drawing | undefined {
  const { type: _type, ...rest } = raw;
  const drawing = sanitizeDrawing(structuredClone(rest), () => onAdjusted?.());
  if (!drawing) return undefined;
  delete drawing.anchorStates;
  return drawing;
}

export function termFromValue(raw: Record<string, unknown>): GlossaryTerm | undefined {
  const { type: _type, ...rest } = raw;
  return sanitizeTerm(rest);
}

/** A known line from what was read: checked, then made canonical. Undefined if it does not pass. */
function validLine(type: LineType, raw: Record<string, unknown>, onAdjusted: () => void): PortableLine | undefined {
  if (type === 'highlight') {
    const h = highlightFromValue(raw);
    return h ? lineOf('highlight', projectHighlight(h)) : undefined;
  }
  if (type === 'drawing') {
    const d = drawingFromValue(raw, onAdjusted);
    return d ? lineOf('drawing', projectDrawing(d)) : undefined;
  }
  const t = termFromValue(raw);
  return t ? lineOf('term', projectTerm(t)) : undefined;
}

/** Of two versions of one annotation: the one changed later; on a tie the greater canonical line (so every machine picks the same). */
export function newer<T extends Pick<PortableLine, 'updatedAt' | 'text'>>(a: T, b: T): T {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  return a.text >= b.text ? a : b;
}

/** Text as read: without a byte order mark, with LF line ends. */
export function normalizeNewlines(text: string): string {
  return (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n');
}

const CONFLICT_MARKER = /^(<{7}|={7}|>{7}|\|{7})( .*)?$/;

export type ParsedSidecar =
  | {
      ok: true;
      set: PortableSet;
      /** Written by a newer version (a header with a higher format): read, never written. */
      newer: boolean;
      /** Lines of known types that did not pass the checks and were left out. */
      dropped: number;
      /** Drawings that had to be simplified or shortened to fit the limits. */
      adjusted: number;
      /** Conflict markers that were skipped. */
      markers: number;
    }
  | { ok: false; reason: string };

/** Reads a sidecar's text. A line that is not a JSON object makes it damaged: nothing of it is used then. */
export function parseSidecar(text: string): ParsedSidecar {
  if (text.length > MAX_SIDECAR_BYTES) return { ok: false, reason: 'it is larger than 8 MB' };
  const rows = normalizeNewlines(text).split('\n');
  if (rows.length > MAX_SIDECAR_LINES + 1) return { ok: false, reason: `it has more than ${MAX_SIDECAR_LINES} lines` };
  const byKey = new Map<string, PortableLine>();
  const unknown = new Set<string>();
  let newerFormat = false;
  let dropped = 0;
  let adjusted = 0;
  let markers = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.trim() === '') continue;
    if (CONFLICT_MARKER.test(row)) {
      markers++;
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(row);
    } catch {
      return { ok: false, reason: `line ${i + 1} is not JSON` };
    }
    if (!isObject(value)) return { ok: false, reason: `line ${i + 1} is not a JSON object` };
    const type = value.type;
    if (type === HEADER_TYPE) {
      if (Number.isInteger(value.format) && (value.format as number) > PORTABLE_FORMAT) newerFormat = true;
      continue;
    }
    if (type !== 'highlight' && type !== 'drawing' && type !== 'term') {
      unknown.add(row.trim());
      continue;
    }
    const line = validLine(type, value, () => adjusted++);
    if (!line) {
      dropped++;
      continue;
    }
    // The same annotation twice (both sides of a merge): the one changed later stays.
    const key = lineKey(line);
    const other = byKey.get(key);
    byKey.set(key, other ? newer(other, line) : line);
  }
  return { ok: true, set: { lines: sortLines([...byKey.values()]), unknown: [...unknown].sort(codeUnitCompare) }, newer: newerFormat, dropped, adjusted, markers };
}
