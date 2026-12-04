#!/usr/bin/env node
// Writes the exploded graph of each function below twice, explored with the
// range solver and with Z3 as the solver (-analyzer-constraints=z3), to
// test/fixtures/z3solver/<clang version>/: the test data of src/solverDiff.ts.
// Needs a clang built with Z3, which the clangs CI has are not.
//
//   node scripts/z3-solver-fixtures.js /opt/homebrew/opt/llvm/bin/clang
//
// clang runs in a scratch directory on copies of the sources, so the dumps name
// them without a directory. A dump still differs from run to run (addresses).
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const root = path.join(__dirname, '..');
const SOURCES = {
  'z3.c': 'examples/demo/src/z3.c',
  'z3solver.c': 'examples/demo/src/z3solver.c',
  'z3solver.cpp': 'examples/demo/src/z3solver.cpp',
};
const FUNCTIONS = [
  ['z3.c', 'z3_refuted'],
  ['z3.c', 'z3_refined'],
  ['z3.c', 'z3_kept'],
  ['z3solver.c', 'z3s_call'],
  ['z3solver.c', 'z3s_merge'],
  ['z3solver.c', 'z3s_fold'],
  ['z3solver.c', 'z3s_loop'],
  ['z3solver.c', 'z3s_switch'],
  ['z3solver.c', 'z3s_split'],
  ['z3solver.c', 'z3s_false'],
  ['z3solver.cpp', 'z3s_method(const Counter &)'],
];

const clang = process.argv[2];
if (!clang) {
  console.error('usage: node scripts/z3-solver-fixtures.js <clang built with Z3>');
  process.exit(2);
}
const version = String(spawnSync(clang, ['--version'], { encoding: 'utf8' }).stdout).split('\n')[0];
const number = /version (\d+\.\d+\.\d+)/.exec(version);
if (!number) {
  console.error(`no clang version from "${clang} --version"`);
  process.exit(1);
}
// "z3" up to clang 22, "unsupported-z3" from clang 23.
const z3 = Number(number[1].split('.')[0]) >= 23 ? 'unsupported-z3' : 'z3';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-z3solver-'));
const outDir = path.join(root, 'test', 'fixtures', 'z3solver', `clang-${number[1]}`);
fs.mkdirSync(outDir, { recursive: true });
for (const [name, from] of Object.entries(SOURCES)) {
  fs.copyFileSync(path.join(root, from), path.join(work, name));
}

const runs = [version];
let failed = false;
for (const [file, fn] of FUNCTIONS) {
  for (const solver of ['range', 'z3']) {
    const name = `${solver}-${fn.replace(/\(.*$/, '')}.dot`;
    const dot = path.join(work, name);
    // The flags of the extension's exploded-graph run (ClangRunner.runExplodedGraph) with its default checkers.
    const cc1 = [
      '-analyzer-output=text',
      '-analyzer-checker=core,debug.ExprInspection,debug.Stats',
      `-analyzer-dump-egraph=${dot}`,
      '-analyzer-opt-analyze-headers',
      '-analyzer-display-progress',
      `-analyzer-constraints=${solver === 'z3' ? z3 : 'range'}`,
      `-analyze-function=${fn}`,
    ];
    const r = spawnSync(clang, ['--analyze', ...cc1.flatMap((f) => ['-Xclang', f]), '-o', path.join(work, 'out.plist'), file], { cwd: work, encoding: 'utf8' });
    const keep = String(r.stderr || '')
      .split('\n')
      .filter((l) => /warning:|error:|ANALYZE \(Path|Path exploration time/.test(l))
      .map((l) => '  ' + l.trim());
    runs.push(`${name} exit=${r.status}`, ...keep);
    if (r.status !== 0 || !fs.existsSync(dot)) {
      failed = true;
      continue;
    }
    fs.writeFileSync(path.join(outDir, name + '.gz'), zlib.gzipSync(fs.readFileSync(dot), { level: 9 }));
  }
}
fs.writeFileSync(path.join(outDir, 'runs.txt'), runs.join('\n') + '\n');
fs.rmSync(work, { recursive: true, force: true });
console.log(runs.join('\n'));
console.log(`${failed ? 'Some runs failed. ' : ''}Written to ${path.relative(root, outDir)}`);
process.exit(failed ? 1 : 0);
