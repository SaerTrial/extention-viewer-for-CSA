// Finds the clang to analyze with when none is named: the clangs on PATH, in
// the usual install places and in LLVM folders unpacked by hand are checked with
// checkToolchain, and the one that can do the most wins. The extension and compiler_cmd_transformer both use it, so
// a database is fitted to the clang the extension then runs.
//
// Named ones come first and are not second-guessed: csaInspector.clangPath (or
// --clang), then $CSA_CLANG.
import * as fs from 'fs';
import * as path from 'path';
import { ToolchainReport, checkToolchain } from './toolchain';

export interface ClangCandidate {
  path: string;
  /** Where it was found: "PATH", "Homebrew", "/usr/lib/llvm-18". */
  from: string;
}

/** What the lookup needs from the machine; tests pass their own. */
export interface FindEnv {
  env: Record<string, string | undefined>;
  platform: string;
  /** File names in a directory; [] when it can't be read. */
  list: (dir: string) => string[];
  exists: (file: string) => boolean;
  /** The file a link points to; the path itself when it can't be resolved. */
  real: (file: string) => string;
}

export function machineEnv(): FindEnv {
  return {
    env: process.env,
    platform: process.platform,
    list: (dir) => {
      try {
        return fs.readdirSync(dir);
      } catch {
        return [];
      }
    },
    exists: (file) => fs.existsSync(file),
    real: (file) => {
      try {
        return fs.realpathSync(file);
      } catch {
        return file;
      }
    },
  };
}

const CLANG_NAME = /^clang(?:-(\d+)(?:\.\d+)*)?(?:\.exe)?$/;
/**
 * A folder an LLVM release archive unpacks to (LLVM-19.1.7-Linux-X64,
 * clang+llvm-18.1.8-x86_64-linux-gnu-ubuntu-18.04), or one named llvm,
 * llvm-19, llvm-project.
 */
const LLVM_DIR = /^(?:clang\+)?llvm(?![a-z])[-_+]?v?(\d+)?/i;
/** Under the home directory, where people unpack tools. */
const HOME_TOOL_DIRS = ['', 'Tools', 'tools', 'opt', 'local', '.local', 'sw'];
const numbered = (names: string[], re: RegExp) =>
  names
    .map((n) => ({ n, v: Number(re.exec(n)?.[1]) }))
    .filter((x) => !Number.isNaN(x.v))
    .sort((a, b) => b.v - a.v)
    .map((x) => x.n);

/**
 * The clangs worth trying, in order: `clang` on PATH, the versioned ones on PATH
 * (newest first), the usual places a package manager puts one without adding it
 * to PATH, then LLVM folders unpacked or built by hand in the home directory,
 * /opt and /usr/local (newest first). Two names for one binary count once.
 */
export function clangCandidates(m: FindEnv = machineEnv()): ClangCandidate[] {
  const sep = m.platform === 'win32' ? ';' : ':';
  const join = m.platform === 'win32' ? path.win32.join : path.posix.join;
  const out: ClangCandidate[] = [];
  const seen = new Set<string>();
  const add = (file: string, from: string) => {
    const real = m.real(file);
    if (!seen.has(real) && m.exists(file)) {
      seen.add(real);
      out.push({ path: file, from });
    }
  };
  const dirs = (m.env.PATH ?? m.env.Path ?? '').split(sep).filter(Boolean);
  for (const dir of dirs) {
    for (const exe of ['clang', 'clang.exe']) {
      add(join(dir, exe), 'PATH');
    }
  }
  const versioned = dirs.flatMap((dir) => m.list(dir).filter((n) => CLANG_NAME.test(n) && /\d/.test(n)).map((n) => ({ dir, n, v: Number(CLANG_NAME.exec(n)![1]) })));
  for (const x of versioned.sort((a, b) => b.v - a.v)) {
    add(join(x.dir, x.n), 'PATH');
  }
  if (m.platform === 'darwin') {
    // Homebrew's llvm is keg-only: installed, but not on PATH.
    for (const prefix of ['/opt/homebrew/opt', '/usr/local/opt']) {
      add(`${prefix}/llvm/bin/clang`, 'Homebrew');
      for (const keg of numbered(m.list(prefix), /^llvm@(\d+)$/)) {
        add(`${prefix}/${keg}/bin/clang`, 'Homebrew');
      }
    }
  } else if (m.platform === 'win32') {
    for (const pf of [m.env.ProgramFiles, m.env['ProgramFiles(x86)']]) {
      if (pf) {
        add(path.win32.join(pf, 'LLVM', 'bin', 'clang.exe'), 'Program Files');
      }
    }
  } else {
    // Debian and Ubuntu (apt.llvm.org too): /usr/lib/llvm-18/bin/clang.
    for (const d of numbered(m.list('/usr/lib'), /^llvm-(\d+)$/)) {
      add(`/usr/lib/${d}/bin/clang`, `/usr/lib/${d}`);
    }
  }
  if (m.platform !== 'win32') {
    // A release archive from llvm.org unpacked by hand, or a build of one's own:
    // ~/Tools/LLVM-19.1.7-Linux-X64/bin/clang, /opt/llvm-18/bin/clang,
    // ~/llvm-project/build/bin/clang.
    const home = m.env.HOME?.replace(/\/+$/, '');
    const bases = [...(home ? HOME_TOOL_DIRS.map((d) => (d ? `${home}/${d}` : home)) : []), '/opt', '/usr/local'];
    const dirs = bases.flatMap((base) =>
      m
        .list(base)
        .map((n) => ({ dir: `${base}/${n}`, match: LLVM_DIR.exec(n) }))
        .filter((x) => x.match)
        .map((x) => ({ dir: x.dir, v: Number(x.match![1] ?? -1) })),
    );
    const short = (dir: string) => (home && dir.startsWith(home + '/') ? '~' + dir.slice(home.length) : dir);
    for (const x of dirs.sort((a, b) => b.v - a.v)) {
      add(`${x.dir}/bin/clang`, short(x.dir));
      add(`${x.dir}/build/bin/clang`, short(`${x.dir}/build`));
    }
  }
  return out;
}

/**
 * The clang a path names: the binary itself, or the one in an LLVM folder
 * (`<dir>/bin/clang`, or `<dir>/clang` for its bin directory).
 */
export function clangIn(named: string, m: FindEnv = machineEnv()): string {
  const dir = named.replace(/[\\/]+$/, '');
  const sep = m.platform === 'win32' ? '\\' : '/';
  const exe = m.platform === 'win32' ? '.exe' : '';
  if (!dir || !(dir.includes('/') || dir.includes('\\'))) {
    return named; // a bare name: PATH decides
  }
  return [`${dir}${sep}bin${sep}clang${exe}`, `${dir}${sep}clang${exe}`].find((p) => m.exists(p)) ?? named;
}

/**
 * The clang-extdef-mapping that goes with a clang: next to it under the same
 * version suffix (clang-18 → clang-extdef-mapping-18), next to the binary the
 * clang is a link to, else the one on PATH.
 */
export function extdefFor(clang: string, m: FindEnv = machineEnv()): string {
  const exe = /\.exe$/i.test(clang) ? '.exe' : '';
  const dir = path.dirname(clang);
  const suffix = /^clang(-\d+(?:\.\d+)*)/.exec(path.basename(clang))?.[1] ?? '';
  const tries = [
    ...(suffix ? [path.join(dir, `clang-extdef-mapping${suffix}${exe}`)] : []),
    path.join(dir, `clang-extdef-mapping${exe}`),
    path.join(path.dirname(m.real(clang)), `clang-extdef-mapping${exe}`),
  ];
  // A bare name ("clang") has no directory to look in: PATH decides.
  const hit = clang.includes('/') || clang.includes('\\') ? tries.find((t) => m.exists(t)) : undefined;
  return hit ?? `clang-extdef-mapping${suffix}`;
}

/**
 * How much of what the views need a clang can do; -1 when it can't be used at
 * all. The exploded graph weighs most, then the debug checkers, CTU, and
 * finding the C library headers with no flags.
 */
export function toolchainScore(r: ToolchainReport): number {
  if (!r.clangVersion || !r.canAnalyze || r.problems.some((p) => p.level === 'error')) {
    return -1;
  }
  return (r.egraph ? 8 : 0) + (r.debugCheckers > 0 ? 4 : 0) + (r.ctu ? 2 : 0) + (r.headers ? 1 : 0);
}
export const FULL_SCORE = 15;

export interface ClangChoice {
  clang: string;
  extdef: string;
  /** "csaInspector.clangPath", "--clang", "$CSA_CLANG", or where it was found ("PATH"). */
  from: string;
  /** True when nobody named it. */
  found: boolean;
  report: ToolchainReport;
  /** The others that were tried, with what kept them from being picked. */
  passedOver: { clang: string; why: string }[];
}

export interface FindOptions {
  /** A clang the user named (a setting, --clang), or the LLVM folder it is in: used as it is. */
  named?: { clang: string; from: string };
  /** A clang-extdef-mapping the user named. */
  extdef?: string;
  machine?: FindEnv;
  check?: (clang: string, extdef: string) => Promise<ToolchainReport>;
  /** How many found clangs to check at most. */
  limit?: number;
}

function shortfall(r: ToolchainReport): string {
  const error = r.problems.find((p) => p.level === 'error');
  if (error) {
    return error.text;
  }
  const missing = [r.egraph ? '' : 'no exploded graph dump', r.debugCheckers > 0 ? '' : 'no debug checkers', r.ctu ? '' : 'no clang-extdef-mapping'].filter(Boolean);
  return missing.join(', ') || 'another one came first';
}

/**
 * The clang to use and what it can do. A named one (opts.named, then $CSA_CLANG)
 * is checked and returned whatever the result. Otherwise the candidates are
 * checked in order until one can do everything, and the best one is returned;
 * undefined when the machine has none.
 */
export async function findClang(opts: FindOptions = {}): Promise<ClangChoice | undefined> {
  const m = opts.machine ?? machineEnv();
  const check = opts.check ?? checkToolchain;
  const env = m.env.CSA_CLANG?.trim();
  if (opts.named || env) {
    // $CSA_EXTDEF goes with $CSA_CLANG, not with a clang named some other way.
    const named = opts.named ?? { clang: env!, from: '$CSA_CLANG' };
    const clang = clangIn(named.clang, m); // an LLVM folder names the clang in it
    const extdef = opts.extdef || (!opts.named && m.env.CSA_EXTDEF?.trim()) || extdefFor(clang, m);
    return { clang, extdef, from: named.from, found: false, report: await check(clang, extdef), passedOver: [] };
  }
  let best: { choice: ClangChoice; score: number } | undefined;
  const tried: { clang: string; report: ToolchainReport }[] = [];
  for (const c of clangCandidates(m).slice(0, opts.limit ?? 8)) {
    const extdef = opts.extdef || extdefFor(c.path, m);
    const report = await check(c.path, extdef);
    const score = toolchainScore(report);
    tried.push({ clang: c.path, report });
    if (!best || score > best.score) {
      best = { choice: { clang: c.path, extdef, from: c.from, found: true, report, passedOver: [] }, score };
    }
    if (score >= FULL_SCORE) {
      break;
    }
  }
  if (!best) {
    return undefined;
  }
  const picked = best.choice;
  picked.passedOver = tried.filter((t) => t.clang !== picked.clang).map((t) => ({ clang: t.clang, why: shortfall(t.report) }));
  return picked;
}
