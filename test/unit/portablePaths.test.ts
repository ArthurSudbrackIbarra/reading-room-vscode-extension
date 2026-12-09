// Which document maps to which sidecar of a folder, and what is inside a folder's mirror.
import { describe, expect, it } from 'vitest';
import { docPathOf, docRelOfSidecar, isInMirror, isInside, mirrorDirOf, relativeDocPath, sidecarPathOf } from '../../src/portable/paths';

describe('the path of a document in its folder', () => {
  it('Windows: separators become /, the case of the path is kept', () => {
    expect(relativeDocPath('C:\\work\\notes', 'C:\\work\\notes\\Docs\\Intro.md', 'win32')).toBe('Docs/Intro.md');
    expect(sidecarPathOf('C:\\work\\notes', 'Docs/Intro.md', 'win32')).toBe('C:\\work\\notes\\.reading-room\\annotations\\Docs\\Intro.md.jsonl');
  });

  it('Windows: the drive letter may be written in either case', () => {
    expect(relativeDocPath('c:\\work\\notes', 'C:\\work\\notes\\a.md', 'win32')).toBe('a.md');
    expect(relativeDocPath('C:\\Work\\Notes', 'c:\\work\\notes\\sub\\a.md', 'win32')).toBe('sub/a.md');
  });

  it('POSIX', () => {
    expect(relativeDocPath('/home/me/notes', '/home/me/notes/docs/a.md', 'linux')).toBe('docs/a.md');
    expect(sidecarPathOf('/home/me/notes', 'docs/a.md', 'linux')).toBe('/home/me/notes/.reading-room/annotations/docs/a.md.jsonl');
    expect(docPathOf('/home/me/notes', 'docs/a.md', 'linux')).toBe('/home/me/notes/docs/a.md');
    // A backslash is part of a name on POSIX.
    expect(relativeDocPath('/r', '/r/a\\b.md', 'linux')).toBe('a\\b.md');
  });

  it('outside the folder, the folder itself, and a folder whose name starts like it: not eligible', () => {
    expect(relativeDocPath('/r/doc', '/r/doc2/a.md', 'linux')).toBeUndefined();
    expect(relativeDocPath('C:\\a\\doc', 'C:\\a\\doc2\\a.md', 'win32')).toBeUndefined();
    expect(relativeDocPath('/r', '/other/a.md', 'linux')).toBeUndefined();
    expect(relativeDocPath('/r/sub', '/r/a.md', 'linux')).toBeUndefined();
    expect(relativeDocPath('/r', '/r', 'linux')).toBeUndefined();
    expect(relativeDocPath('/r', '/r/../x/a.md', 'linux')).toBeUndefined();
    expect(relativeDocPath('C:\\r', 'D:\\r\\a.md', 'win32')).toBeUndefined();
    // A name that starts with two dots is a name, not a way up.
    expect(relativeDocPath('/r', '/r/..notes.md', 'linux')).toBe('..notes.md');
  });

  it('a document inside the mirror is not mirrored', () => {
    expect(relativeDocPath('/r', '/r/.reading-room/README.md', 'linux')).toBeUndefined();
    expect(relativeDocPath('C:\\r', 'C:\\r\\.Reading-Room\\README.md', 'win32')).toBeUndefined();
    expect(relativeDocPath('/r', '/r/.reading-room-evil/a.md', 'linux')).toBe('.reading-room-evil/a.md');
    expect(isInMirror('/r', '/r/.reading-room/annotations/a.md.jsonl', 'linux')).toBe(true);
    expect(isInMirror('/r', '/r/.reading-room', 'linux')).toBe(true);
    expect(isInMirror('/r', '/r/.reading-room-evil/a', 'linux')).toBe(false);
  });

  it('a sidecar names its document', () => {
    expect(docRelOfSidecar('docs/a.md.jsonl')).toBe('docs/a.md');
    expect(docRelOfSidecar('docs/a.md')).toBeUndefined();
    expect(docRelOfSidecar('docs/a.md.jsonl.tmp-123-0a1b2c3d')).toBeUndefined();
    expect(docRelOfSidecar('../a.md.jsonl')).toBeUndefined();
    expect(docRelOfSidecar('.jsonl')).toBeUndefined();
  });
});

describe('what is inside a folder', () => {
  it('compares with a trailing separator', () => {
    const mirror = mirrorDirOf('/r', 'linux');
    expect(isInside(mirror, '/r/.reading-room/annotations/a.jsonl', 'linux')).toBe(true);
    expect(isInside(mirror, '/r/.reading-room-evil/a.jsonl', 'linux')).toBe(false);
    expect(isInside(mirror, '/r/.reading-room/../a.md', 'linux')).toBe(false);
    expect(isInside(mirror, '/r/.reading-room/annotations/../../a.md', 'linux')).toBe(false);
    expect(isInside(mirror, '/r/.reading-room', 'linux')).toBe(false);
    expect(isInside(mirror, '/r/.reading-room', 'linux', true)).toBe(true);
    expect(isInside(mirror, '/r/.reading-room/', 'linux', true)).toBe(true);
  });

  it('without regard to case on Windows and macOS only', () => {
    expect(isInside('C:\\r\\.reading-room', 'c:\\R\\.Reading-Room\\a.jsonl', 'win32')).toBe(true);
    expect(isInside('C:\\r\\.reading-room', 'C:\\r\\.reading-room-evil\\a.jsonl', 'win32')).toBe(false);
    expect(isInside('/r/.reading-room', '/R/.reading-room/a.jsonl', 'darwin')).toBe(true);
    expect(isInside('/r/.reading-room', '/R/.reading-room/a.jsonl', 'linux')).toBe(false);
  });
});
