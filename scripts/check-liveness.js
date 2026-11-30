#!/usr/bin/env node
// Check the derived liveness facts (src/liveness.ts) against clang on real code.
// For every function of every translation unit:
//   - the derived IN of each block's successors must add up to clang's OUT
//     (debug.DumpLiveVars), and
//   - IN = use ∪ (OUT − def) must hold for every block and statement row.
// Prints the functions and blocks that fail; exits with 1 if any did.
//
//   npm run compile
//   node scripts/check-liveness.js -p build/compile_commands.json [--clang clang] [-j 8] [-v] [file...]
//
// Without files, every TU in compile_commands.json is checked. Use it after
// changing the CFG parser or the liveness rules, on a project with code the
// fixtures don't have.
'use strict';
const os = require('os');
const path = require('path');
const out = path.join(__dirname, '..', 'out', 'src');
const { ClangRunner, readCompileCommands } = require(path.join(out, 'clangRunner.js'));
const { parseCfgDump, parseLivenessDump } = require(path.join(out, 'parsers.js'));
const { deriveLiveness } = require(path.join(out, 'liveness.js'));

const args = process.argv.slice(2);
let ccPath;
let clang = process.env.CSA_CLANG || 'clang';
let jobs = os.cpus().length;
let verbose = false;
const files = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-p') ccPath = path.resolve(args[++i]);
  else if (a === '--clang') clang = args[++i];
  else if (a === '-j') jobs = Math.max(1, Number(args[++i]) || 1);
  else if (a === '-v') verbose = true;
  else if (a === '-h' || a === '--help') {
    console.log('usage: check-liveness.js [-p compile_commands.json] [--clang clang] [-j N] [-v] [file...]');
    process.exit(0);
  } else files.push(path.resolve(a));
}
if (!ccPath && !files.length) {
  console.error('Give -p compile_commands.json, or source files (analyzed without flags).');
  process.exit(2);
}
if (!files.length) {
  for (const e of readCompileCommands(ccPath)) {
    const f = path.resolve(e.directory, e.file);
    if (/\.(c|cc|cpp|cxx|c\+\+|m|mm)$/i.test(f) && !files.includes(f)) files.push(f);
  }
}

const runner = new ClangRunner({
  clangPath: clang,
  extraArgs: ['-w'],
  pathCheckers: ['core'],
  compileCommands: ccPath,
  workspaceRoots: [process.cwd()],
  timeoutMs: 600_000,
});

const total = { files: 0, functions: 0, blocks: 0, bad: 0, failed: 0 };
const text = (r) => r.stdout + '\n' + r.stderr;
const set = (xs) => '{' + xs.join(', ') + '}';

async function check(file) {
  const [cfg, lv] = await Promise.all([
    runner.runDebugChecker(file, 'debug.DumpCFG'),
    runner.runDebugChecker(file, 'debug.DumpLiveVars'),
  ]);
  const lines = [];
  const fns = parseCfgDump(text(cfg));
  const live = parseLivenessDump(text(lv));
  if (cfg.code !== 0 && !fns.length) {
    total.failed++;
    lines.push(`${file}: clang failed (exit ${cfg.code}): ${cfg.stderr.split('\n')[0]}`);
    return lines;
  }
  if (fns.length !== live.length) {
    lines.push(`${file}: ${fns.length} CFGs but ${live.length} liveness dumps; matching them by position`);
  }
  total.files++;
  fns.forEach((fn, i) => {
    total.functions++;
    const facts = deriveLiveness(fn, live[i]);
    total.blocks += facts.blocks.length;
    const bad = [];
    for (const b of facts.blocks) {
      if (b.mismatch) {
        bad.push(`  B${b.block}: ∪ IN[succ] − OUT = ${set(b.mismatch.extra)}, OUT − ∪ IN[succ] = ${set(b.mismatch.missing)}`);
      }
      for (const row of [b, ...b.stmts]) {
        const expect = new Set([...row.use, ...row.out.filter((v) => !row.def.includes(v))]);
        if (expect.size !== row.in.length || !row.in.every((v) => expect.has(v))) {
          bad.push(`  B${b.block} ${'text' in row ? row.text : ''}: IN ${set(row.in)} ≠ use ∪ (OUT − def)`);
        }
      }
    }
    total.bad += bad.length;
    if (bad.length || verbose) {
      lines.push(`${path.relative(process.cwd(), file)} ${fn.signature}: ${facts.blocks.length} blocks, ${bad.length} problems`);
      lines.push(...bad);
    }
  });
  return lines;
}

(async () => {
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++];
      for (const l of await check(f)) console.log(l);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, files.length) }, worker));
  runner.dispose();
  console.log(
    `${total.files} files, ${total.functions} functions, ${total.blocks} blocks: ${total.bad} problems` +
      (total.failed ? `, ${total.failed} files clang could not analyze` : ''),
  );
  process.exit(total.bad ? 1 : 0);
})();
