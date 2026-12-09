// The sidecar format: canonical text, determinism, round trips, and reading what anyone may have written.
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  headerLine,
  parseSidecar,
  portableOf,
  projectDrawing,
  projectHighlight,
  sidecarText,
  type PortableSet,
  drawingFromValue,
  highlightFromValue,
  termFromValue,
} from '../../src/portable/format';
import { MAX_STROKE_POINTS, type InkDrawing } from '../../src/shared/drawings';
import type { GlossaryTerm } from '../../src/shared/glossary';
import { MAX_NOTE_LENGTH, type Highlight } from '../../src/shared/types';
import { makeDrawing, makeHighlight, makeText } from './helpers';

const AT = '2026-12-01T10:00:00.000Z';
const term = (id: string, text: string, definition = `what ${text} means`, updatedAt = AT): GlossaryTerm => ({ id, term: text, definition, createdAt: AT, updatedAt });

function richHighlight(): Highlight {
  const h = makeHighlight('quick brown fox', 'The ', ' jumps', 'green', 41);
  h.note = 'Compare with 2019.';
  h.anchor = { exact: 'quick brown fox', prefix: 'The ', suffix: ' jumps', fingerprint: { before: [1, 2], after: [3] }, createdIn: { hash: 'abc123', v: 3, start: 41 } };
  h.state = { status: 'anchored', kind: 'exact', found: { hash: 'abc123', v: 3, length: 900, start: 41, end: 56 } };
  h.target.hints.textModelHash = 'abc123';
  return h;
}

function boundText() {
  return makeText({
    id: 'tb',
    text: 'Red and black',
    spans: [{ start: 0, end: 3, color: 'red' }],
    binding: {
      mode: 'text-pin',
      anchors: [{ exact: 'brown', prefix: '', suffix: '' }],
      ref: [[1, 2, 3, 4]],
      page: 0,
      pageSize: [595, 842],
      frame: [1, 0, 0, 1, 0, 0],
      for: '2026-11-11T10:00:00.000Z',
    },
    anchorStates: [{ status: 'anchored' }],
  });
}

describe('canonical text', () => {
  it('puts type and id first, then the keys by code unit, recursively; leaves out undefined', () => {
    expect(canonicalJson({ b: 1, id: 'x', a: { z: 1, Y: 2, type: 't' }, type: 'drawing', u: undefined, arr: [{ b: 1, a: 2 }] })).toBe(
      '{"type":"drawing","id":"x","a":{"type":"t","Y":2,"z":1},"arr":[{"a":2,"b":1}],"b":1}',
    );
  });

  it('the same annotations give the same bytes whatever their order', () => {
    const h1 = richHighlight();
    const h2 = makeHighlight('other');
    const d = makeDrawing();
    const a = sidecarText(portableOf({ highlights: [h1, h2], drawings: [d] }, [term('t2', 'MLP'), term('t1', 'ReLU')]));
    const b = sidecarText(portableOf({ highlights: [h2, h1], drawings: [d] }, [term('t1', 'ReLU'), term('t2', 'MLP')]));
    expect(a).toBe(b);
    const lines = (a ?? '').split('\n');
    expect(lines[0]).toBe('{"type":"reading-room","format":1}');
    expect(lines.map((l) => (l ? JSON.parse(l).type : ''))).toEqual(['reading-room', 'highlight', 'highlight', 'drawing', 'term', 'term', '']);
    expect(a?.endsWith('\n')).toBe(true);
    expect(a).not.toContain('\r');
  });

  it('a document with nothing to keep has no sidecar', () => {
    expect(sidecarText(portableOf({ highlights: [], drawings: [] }, []))).toBeUndefined();
  });

  it('keeps out what is derived or personal', () => {
    const h = richHighlight();
    const line = projectHighlight(h);
    expect(line).not.toHaveProperty('state');
    expect(line).not.toHaveProperty('status');
    expect(JSON.stringify(line)).not.toContain('TextPositionSelector');
    expect(JSON.stringify(line)).not.toContain('rects');
    expect(line.anchor).toEqual(h.anchor);
    const d = projectDrawing(boundText());
    expect(d).not.toHaveProperty('anchorStates');
    expect(d).toHaveProperty('binding');
  });
});

describe('round trip', () => {
  it('highlights, drawings, text boxes and terms come back as they were (without derived data)', () => {
    const h = richHighlight();
    const ink = makeDrawing({
      tool: 'pen',
      points: [
        [1, 2],
        [3, 4],
        [5, 7],
      ],
      polyline: true,
    });
    const text = boundText();
    const terms = [term('t1', 'MLP', 'Multi-Layer Perceptron')];
    const written = sidecarText(portableOf({ highlights: [h], drawings: [ink, text] }, terms)) ?? '';
    const parsed = parseSidecar(written);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.dropped).toBe(0);
    expect(sidecarText(parsed.set)).toBe(written);
    const back = highlightFromValue(parsed.set.lines[0].value);
    expect(back?.note).toBe(h.note);
    expect(back?.anchor).toEqual(h.anchor);
    expect(back?.state).toBeUndefined();
    expect(back?.target.selector[1]).toEqual({ type: 'TextPositionSelector', start: -1, end: -1 });
    const drawings = parsed.set.lines.filter((l) => l.type === 'drawing').map((l) => drawingFromValue(l.value));
    const { anchorStates: _s, ...textWithout } = text;
    expect(drawings).toEqual([ink, textWithout]);
    expect(termFromValue(parsed.set.lines[3].value)).toEqual(terms[0]);
  });
});

describe('reading', () => {
  const two = () => sidecarText(portableOf({ highlights: [makeHighlight('one'), makeHighlight('two')], drawings: [] }, [])) ?? '';

  it('accepts CRLF, a BOM and empty lines', () => {
    const text = two();
    const BOM = String.fromCharCode(0xfeff);
    const parsed = parseSidecar(BOM + text.split('\n').join('\r\n') + '\r\n\r\n');
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(sidecarText(parsed.set)).toBe(text);
  });

  it('skips conflict markers and reads both sides', () => {
    const a = makeHighlight('mine');
    const b = makeHighlight('theirs');
    const line = (h: Highlight) => canonicalJson(projectHighlight(h));
    const text = [headerLine(), '<<<<<<< HEAD', line(a), '||||||| base', '=======', line(b), '>>>>>>> branch'].join('\n');
    const parsed = parseSidecar(text);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.markers).toBe(4);
    expect(parsed.set.lines.map((l) => l.id).sort()).toEqual([a.id, b.id].sort());
  });

  it('a line that is not a JSON object makes it damaged', () => {
    expect(parseSidecar(`${two()}not json\n`).ok).toBe(false);
    expect(parseSidecar(`${two()}[1,2]\n`).ok).toBe(false);
    expect(parseSidecar(`${two()}42\n`).ok).toBe(false);
  });

  it('too large or too many lines: damaged', () => {
    expect(parseSidecar('x'.repeat(8 * 1024 * 1024 + 1)).ok).toBe(false);
    expect(parseSidecar(`${headerLine()}\n`.repeat(20_002)).ok).toBe(false);
  });

  it('no header, or two headers (a union of two new files): fine', () => {
    const body = canonicalJson(projectHighlight(makeHighlight('x')));
    for (const text of [body, `${headerLine()}\n${headerLine()}\n${body}`]) {
      const parsed = parseSidecar(text);
      expect(parsed.ok && parsed.set.lines.length).toBe(1);
      expect(parsed.ok && parsed.newer).toBe(false);
    }
  });

  it('a header of a newer format is read, and marked', () => {
    const parsed = parseSidecar(`{"type":"reading-room","format":2}\n${canonicalJson(projectHighlight(makeHighlight('x')))}\n`);
    expect(parsed.ok && parsed.newer).toBe(true);
    expect(parsed.ok && parsed.set.lines.length).toBe(1);
  });

  it('lines that do not pass the checks are dropped and counted, not fatal', () => {
    const text = [
      headerLine(),
      '{"type":"highlight","id":"h","color":"purple-ish","target":{"selector":[{"type":"TextQuoteSelector","exact":"x"}]}}',
      '{"type":"highlight","id":"h2","color":"yellow","target":{"selector":[{"type":"TextQuoteSelector","exact":""}]}}',
      '{"type":"drawing","id":"d","tool":"laser","color":"red","width":"thin","pageIndex":0,"points":[[0,0]]}',
      '{"type":"term","id":"t","term":"","definition":"x"}',
      '{"type":"term","id":"ok","term":"MLP","definition":"x","createdAt":"a","updatedAt":"b"}',
    ].join('\n');
    const parsed = parseSidecar(text);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.dropped).toBe(4);
    expect(parsed.set.lines.map((l) => l.id)).toEqual(['ok']);
  });

  it('the same id twice: the later updatedAt stays; on a tie the greater line, whatever the order', () => {
    const older = { ...makeHighlight('x'), id: 'same', updatedAt: '2026-01-01T00:00:00.000Z' };
    const later = { ...older, color: 'pink' as const, updatedAt: '2026-02-01T00:00:00.000Z' };
    const l = (h: Highlight) => canonicalJson(projectHighlight(h));
    for (const order of [
      [l(older), l(later)],
      [l(later), l(older)],
    ]) {
      const parsed = parseSidecar(order.join('\n'));
      expect(parsed.ok && parsed.set.lines[0].value.color).toBe('pink');
    }
    const tieA = { ...older, color: 'blue' as const };
    const tieB = { ...older, color: 'green' as const };
    const winners = [
      [l(tieA), l(tieB)],
      [l(tieB), l(tieA)],
    ].map((rows) => {
      const parsed = parseSidecar(rows.join('\n'));
      return parsed.ok ? parsed.set.lines[0].text : '';
    });
    expect(winners[0]).toBe(winners[1]);
    expect(winners[0]).toBe([l(tieA), l(tieB)].sort().pop());
  });

  it('unknown types are kept as they are and written back', () => {
    const odd = '{"type":"sticker","id":"s1","emoji":"x"}';
    const text = `${two()}${odd}\n`;
    const parsed = parseSidecar(text);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(parsed.set.unknown).toEqual([odd]);
    expect(sidecarText(parsed.set)).toBe(text);
  });

  it('applies the limits of the stores: a long note is cut, a long stroke simplified', () => {
    const h = { ...makeHighlight('x'), note: 'n'.repeat(MAX_NOTE_LENGTH + 50) };
    const points = Array.from({ length: MAX_STROKE_POINTS * 2 }, (_, i): [number, number] => [i, (i * 7) % 13]);
    const pen: InkDrawing = makeDrawing({ tool: 'pen', points });
    const text = [canonicalJson(projectHighlight(h)), canonicalJson({ ...pen, type: 'drawing' })].join('\n');
    const parsed = parseSidecar(text);
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(String(parsed.set.lines[0].value.note).length).toBe(MAX_NOTE_LENGTH);
    expect((parsed.set.lines[1].value.points as unknown[]).length).toBeLessThanOrEqual(MAX_STROKE_POINTS);
    expect(parsed.adjusted).toBe(1);
  });

  it('an anchor made for another quote is not taken', () => {
    const raw = { ...projectHighlight(makeHighlight('x')), anchor: { exact: 'y', prefix: '', suffix: '' } };
    expect(highlightFromValue(raw)?.anchor).toBeUndefined();
  });

  it('round trip of a parsed set is stable', () => {
    const set: PortableSet = portableOf(
      {
        highlights: [richHighlight()],
        drawings: [
          boundText(),
          makeDrawing({
            tool: 'rect',
            points: [
              [9, 9],
              [1, 1],
            ],
          }),
        ],
      },
      [term('a', 'IT')],
    );
    const once = parseSidecar(sidecarText(set) ?? '');
    if (!once.ok) throw new Error(once.reason);
    const twice = parseSidecar(sidecarText(once.set) ?? '');
    if (!twice.ok) throw new Error(twice.reason);
    expect(sidecarText(twice.set)).toBe(sidecarText(once.set));
  });
});
