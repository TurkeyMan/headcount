import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const mime = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.wasm', 'application/wasm'],
]);

function safeSegment(segment: string) {
  // Also reject Windows device names, alternate streams, and aliases with trailing dots/spaces.
  return segment && !segment.startsWith('.') && !/[. ]$/.test(segment) &&
    !/[<>:"/\\|?*%\x00-\x1f\x7f]/.test(segment) &&
    !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(segment);
}

// Validate the original request target before URL parsing can normalize dot segments or backslashes.
export function staticPath(target: string) {
  const raw = target.split('?')[0].slice(1);
  if (raw.includes('#')) return null;
  try {
    const parts = raw.replace(/\/$/, '').split('/').map(decodeURIComponent);
    return raw === '' || parts.every(safeSegment) ? parts.join('/') : null;
  } catch { return null; }
}

type WebFile = { name: string; type: string };

// Serve carries no web client of its own; without a directory every page and asset is absent.
export class WebFiles {
  readonly directory?: string;

  constructor(configured?: string) {
    if (configured === undefined) return;
    if (!configured.trim()) throw new Error('Use a nonempty directory for --web-dir or HARNESS_WEB_DIR.');
    this.directory = resolve(configured);
    if (!this.file('index.html'))
      throw new Error(`Web directory must contain a readable index.html: ${this.directory}`);
  }

  private find(root: string, name: string, type: string): WebFile | null | undefined {
    try {
      const file = realpathSync(join(root, name));
      const within = relative(root, file);
      if (!within || isAbsolute(within) || !within.split(sep).every(safeSegment) || !statSync(file).isFile()) return null;
      return { name: file, type };
    } catch (error) {
      // Only try the flat layout when the nested file is absent.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return null;
    }
  }

  file(name: string) {
    const type = mime.get(extname(name).toLowerCase());
    if (!this.directory || !type || !name.split('/').every(safeSegment)) return null;
    try {
      const root = realpathSync(this.directory);
      let file = this.find(root, name, type);
      if (file === undefined && name.startsWith('assets/')) file = this.find(root, name.slice(7), type);
      return file ? { body: readFileSync(file.name), type: file.type } : null;
    } catch { return null; }
  }
}
