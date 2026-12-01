// Notices that the extension was reinstalled while a window was open. VS Code
// keeps running the code it loaded, but a panel opened afterwards gets the new
// page, whose clicks the old code may not know. A reload fixes it; this finds
// out that one is due.
import * as fs from 'fs';
import * as path from 'path';

/**
 * Size and time of the code a window runs and of the page a panel loads: a
 * reinstall of the same version replaces them in place. Not package.json, which
 * VS Code may rewrite itself.
 */
export function installStamp(dir: string): string {
  return [path.join('out', 'src', 'extension.js'), path.join('media', 'main.js')]
    .map((f) => {
      try {
        const s = fs.statSync(path.join(dir, f));
        return `${s.size}:${Math.round(s.mtimeMs)}`;
      } catch {
        return 'gone';
      }
    })
    .join('|');
}

/** "saertrial.csa-inspector-0.1.140" → the extension's id and version. */
export function parseInstallDir(name: string): { id: string; version: number[] } | undefined {
  const m = /^(.+)-(\d+)\.(\d+)\.(\d+)(?:-.*)?$/.exec(name);
  return m ? { id: m[1].toLowerCase(), version: [Number(m[2]), Number(m[3]), Number(m[4])] } : undefined;
}

/**
 * A newer version of the same extension next to this one: VS Code installs a
 * new version in its own folder and switches to it at the next reload.
 */
export function newerInstall(own: string, siblings: string[]): string | undefined {
  const me = parseInstallDir(own);
  if (!me) {
    return undefined; // not an installed copy (a checkout run with F5)
  }
  const cmp = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  return siblings.find((n) => {
    const other = n === own ? undefined : parseInstallDir(n);
    return !!other && other.id === me.id && cmp(other.version, me.version) > 0;
  });
}

export type Stale =
  /** The files changed under the running code: the page of a new panel no longer matches it. */
  | { why: 'replaced' }
  /** A newer version sits next to the running one and takes over at the next reload. */
  | { why: 'newer'; version: string };

/** Why a reload is due, if one is. */
export function staleInstall(dir: string, startedStamp: string): Stale | undefined {
  if (installStamp(dir) !== startedStamp) {
    return { why: 'replaced' };
  }
  let siblings: string[] = [];
  try {
    siblings = fs.readdirSync(path.dirname(dir));
  } catch {
    // no listing: nothing to compare with
  }
  const newer = newerInstall(path.basename(dir), siblings);
  return newer ? { why: 'newer', version: parseInstallDir(newer)!.version.join('.') } : undefined;
}
