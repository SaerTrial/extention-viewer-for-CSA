// What to say when the clang changed under the user: the CTU index holds ASTs the old clang
// wrote (the new one can't load them), and the checker list names checkers the new clang
// calls something else or no longer has.

import { isStaleAstMessage, type CtuStaleness } from './ctu';
import type { Alert } from './panel';
import { ctuImportFailures, parseClangDiagnostics } from './parsers';

/**
 * Checkers and packages clang renamed or folded into others, by the name they had before.
 * valist.* became security.VAList in clang 22, alpha.security.cert.pos.34c
 * security.PutenvStackArray in clang 19. A checker that only left alpha is found by its name
 * (checkerReplacements).
 */
const RENAMED: Record<string, string> = {
  valist: 'security.VAList',
  'valist.CopyToSelf': 'security.VAList',
  'valist.Uninitialized': 'security.VAList',
  'valist.Unterminated': 'security.VAList',
  'alpha.valist': 'security.VAList',
  'alpha.valist.CopyToSelf': 'security.VAList',
  'alpha.valist.Uninitialized': 'security.VAList',
  'alpha.valist.Unterminated': 'security.VAList',
  'alpha.security.cert.pos.34c': 'security.PutenvStackArray',
};

/**
 * What this clang has in place of a checker or package it doesn't know (`missing`), from the
 * names it does know (`known`, every checker of clang -analyzer-checker-help): a known rename,
 * or checkers whose last part has the name (alpha.unix.cstring.BufferOverlap → unix.cstring.BufferOverlap).
 */
export function checkerReplacements(missing: string, known: string[]): string[] {
  const has = (n: string) => known.some((k) => k === n || k.startsWith(n + '.'));
  const renamed = RENAMED[missing];
  if (renamed && (!known.length || has(renamed))) {
    return [renamed];
  }
  const last = missing.split('.').pop()!.toLowerCase();
  const tail = (k: string) => k.split('.').pop()!.toLowerCase();
  const same = known.filter((k) => tail(k) === last && k !== missing);
  if (same.length) {
    return same.slice(0, 3);
  }
  // A package name: the checkers that carry it in their own name ("valist" → security.VAList).
  return last.length >= 4 ? known.filter((k) => tail(k).includes(last)).slice(0, 3) : [];
}

/** The text of the alert for a checker list that names `missing`, which this clang doesn't know. */
export function unknownCheckerText(missing: string, known: string[], clangVersion?: string): string {
  const instead = checkerReplacements(missing, known);
  const which = clangVersion ? `This clang (${clangVersion})` : 'This clang';
  return instead.length
    ? `${which} has no '${missing}': it is ${instead.map((n) => `'${n}'`).join(' or ')} now. Change the checker list in Options.`
    : `${which} has no '${missing}' (it was removed, or the list comes from another clang version). Take it out of the checker list in Options, or pick a preset again.`;
}

/**
 * The alert of a CTU index this clang can't use. `stale` is the check of the index (ctuStaleness);
 * `loadErrors` how often this run's clang said it could not load an AST; `failedImports` the
 * calls whose definition CTU could not bring in because of it.
 */
export function staleCtuText(o: {
  dir: string;
  clangVersion?: string;
  stale?: CtuStaleness;
  loadErrors: number;
  failedImports: number;
}): string {
  const now = o.clangVersion ? ` (${o.clangVersion})` : '';
  const head = o.stale?.builtWith
    ? `The CTU index in ${o.dir} was built with ${o.stale.builtWith}. This clang${now} can't load ASTs another clang version wrote`
    : `This clang${now} can't load the ASTs of the CTU index in ${o.dir}: another clang version wrote them, or this one before an update`;
  const said = o.stale?.loadError ? ` ("${o.stale.loadError.replace(/\.$/, '')}")` : '';
  const effect =
    o.failedImports > 0
      ? `, so ${o.failedImports} call${o.failedImports === 1 ? '' : 's'} into other files ${o.failedImports === 1 ? 'was' : 'were'} not imported, and clang stopped on the errors`
      : o.loadErrors > 0
        ? ', so CTU imported nothing from other files'
        : ', so a CTU run would import nothing from other files';
  return `${head}${said}${effect}. Rebuild the CTU index with this clang.`;
}

/**
 * The CTU alerts of a run: an index this clang can't use (stale, or clang said it could not load
 * an AST) as one alert with the rebuild, in place of clang's "unable to load precompiled file",
 * the imports that failed on it and the error limit they ran into; otherwise one line per other
 * reason an import failed. `unlocated` holds the errors clang printed without a location (by
 * message); `handled` names those this alert stands for, so they are not told again.
 */
export function ctuRunAlerts(o: {
  stderrs: string[];
  unlocated: Map<string, number>;
  ctu?: { dir: string; stale?: CtuStaleness };
  clangVersion?: string;
}): { alerts: Alert[]; handled: string[] } {
  const failed = new Map<string, number>();
  for (const stderr of o.stderrs) {
    for (const [why, n] of ctuImportFailures(parseClangDiagnostics(stderr))) {
      failed.set(why, Math.max(failed.get(why) ?? 0, n));
    }
  }
  const loadErrors = [...o.unlocated.keys()].filter(isStaleAstMessage);
  if (o.ctu && (o.ctu.stale || loadErrors.length)) {
    const notLoaded = [...failed].filter(([why]) => /^Failed to load external AST source/.test(why)).reduce((n, [, c]) => n + c, 0);
    const limit = notLoaded ? [...o.unlocated.keys()].filter((m) => /^too many errors emitted/.test(m)) : [];
    const stale = o.ctu.stale ?? { loadError: loadErrors[0] };
    return {
      alerts: [
        {
          level: 'error',
          text: staleCtuText({ dir: o.ctu.dir, clangVersion: o.clangVersion, stale, loadErrors: loadErrors.length, failedImports: notLoaded }),
          action: 'buildCtu',
          actionLabel: 'Rebuild CTU index',
        },
      ],
      handled: [...loadErrors, ...limit],
    };
  }
  return {
    alerts: [...failed].map(([why, n]) => ({
      level: 'warning' as const,
      text: `CTU could not import ${n} definition${n === 1 ? '' : 's'}: ${why.replace(/\.$/, '')}. Those calls are not inlined.`,
    })),
    handled: [],
  };
}

const joined = (names: string[], last: string) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} ${last} ${names[names.length - 1]}`);

/**
 * The alert of the checkers a run left out because this clang doesn't have them
 * (RunResult.leftOut), with the fix: take them out of the saved checker lists, and put in
 * what this clang has instead where that is one checker (`known`: every checker it has).
 */
export function leftOutAlert(leftOut: string[], known: string[], clangVersion?: string): Alert {
  const add: string[] = [];
  const instead: string[] = [];
  for (const m of leftOut) {
    const reps = checkerReplacements(m, known);
    if (reps.length === 1) {
      add.push(reps[0]);
      instead.push(`For ${m} this clang has ${reps[0]}.`);
    } else if (reps.length > 1) {
      instead.push(`For ${m} it has ${joined(reps, 'or')}.`);
    }
  }
  const which = clangVersion ? `This clang (${clangVersion})` : 'This clang';
  const they = leftOut.length === 1 ? 'it was' : 'they were';
  return {
    level: 'warning',
    text: [`${which} has no ${joined(leftOut, 'or')}, so ${they} left out of the run.`, ...instead].join(' '),
    action: 'fixCheckers',
    actionLabel: add.length ? 'Update the checker list' : 'Remove from the checker list',
    checkerFix: { remove: leftOut, add: [...new Set(add)] },
  };
}
