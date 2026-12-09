// Where the folder copy of a document's annotations is: the mirror `<root>/.reading-room/` and
// its sidecars `annotations/<path of the document relative to the root>.jsonl`. Pure path
// arithmetic for both kinds of separators, so it is unit-tested for Windows and POSIX alike.
// No `vscode`, no disk.
import { posix, win32 } from 'node:path';

/** The hidden folder at a root that holds the folder copy. */
export const MIRROR_DIR = '.reading-room';
/** Inside it: one file per document, under the document's path. */
export const ANNOTATIONS_DIR = 'annotations';
export const SIDECAR_EXT = '.jsonl';
export const CONFIG_FILE = 'config.json';

/** Temporary files of atomic writes (see store/atomicWrite.ts): `<name>.tmp-<pid>-<8 hex>`. */
export const TEMP_NAME = /\.tmp-\d+-[0-9a-f]{8}$/;

type PathApi = typeof posix;

function pathApi(platform: NodeJS.Platform): PathApi {
  return platform === 'win32' ? win32 : posix;
}

/** Whether paths are compared without regard to case (like `normalizeKeyPath` of the store). */
export function foldsCase(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

/** The mirror folder of a root. */
export function mirrorDirOf(root: string, platform: NodeJS.Platform = process.platform): string {
  return pathApi(platform).join(root, MIRROR_DIR);
}

/** The folder of the sidecars of a root. */
export function annotationsDirOf(root: string, platform: NodeJS.Platform = process.platform): string {
  return pathApi(platform).join(root, MIRROR_DIR, ANNOTATIONS_DIR);
}

/**
 * The path of a document relative to its root, with `/` between its parts, or undefined when the
 * document is not under the root (or is the root, or is inside the root's mirror). The case of
 * the path is kept as it is given.
 */
export function relativeDocPath(root: string, fsPath: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const api = pathApi(platform);
  const rel = api.relative(api.resolve(root), api.resolve(fsPath));
  if (!rel || api.isAbsolute(rel)) return undefined;
  const parts = rel.split(platform === 'win32' ? /[\\/]/ : '/');
  if (parts[0] === '..') return undefined;
  const first = foldsCase(platform) ? parts[0].toLowerCase() : parts[0];
  if (first === MIRROR_DIR) return undefined;
  return parts.join('/');
}

/** The sidecar of a document, from its path relative to the root. */
export function sidecarPathOf(root: string, relPath: string, platform: NodeJS.Platform = process.platform): string {
  const api = pathApi(platform);
  return `${api.join(annotationsDirOf(root, platform), ...relPath.split('/'))}${SIDECAR_EXT}`;
}

/** The document a sidecar is for (`rel` is the sidecar's path relative to `annotations/`, with `/`), or undefined if it is not a sidecar. */
export function docRelOfSidecar(rel: string): string | undefined {
  if (!rel.endsWith(SIDECAR_EXT) || TEMP_NAME.test(rel)) return undefined;
  const doc = rel.slice(0, -SIDECAR_EXT.length);
  if (!doc || doc.split('/').some((part) => part === '' || part === '.' || part === '..')) return undefined;
  return doc;
}

/** The absolute path of a document from its path relative to the root. */
export function docPathOf(root: string, relPath: string, platform: NodeJS.Platform = process.platform): string {
  return pathApi(platform).join(root, ...relPath.split('/'));
}

/**
 * Whether `target` is inside `dir` once both are resolved (or is `dir` itself, with `allowSelf`).
 * Compared with a trailing separator, so `.reading-room-evil` is not inside `.reading-room`, and
 * without regard to case on Windows and macOS.
 */
export function isInside(dir: string, target: string, platform: NodeJS.Platform = process.platform, allowSelf = false): boolean {
  const api = pathApi(platform);
  const fold = (p: string) => (foldsCase(platform) ? p.toLowerCase() : p);
  let base = fold(api.resolve(dir));
  const resolved = fold(api.resolve(target));
  if (resolved === base || `${resolved}${api.sep}` === base) return allowSelf;
  if (!base.endsWith(api.sep)) base += api.sep;
  return resolved.startsWith(base);
}

/** Whether a path is in the mirror of a root (a document there is never mirrored). */
export function isInMirror(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  return isInside(mirrorDirOf(root, platform), target, platform, true);
}
