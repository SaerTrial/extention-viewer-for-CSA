// Dumps the exploded graph of functions with the range solver and with Z3 as the solver,
// and writes them as one compressed, base64 bundle with a check per line.
// usage: node z3cm-fixtures2.js CLANG SOURCE_DIR FILE:FUNCTION...
const { spawnSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const [clang, srcDir, ...specs] = process.argv.slice(2);
const W = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-z3cm-'));
const files = {};
const runs = [];
for (const spec of specs) {
  const file = spec.slice(0, spec.indexOf(':'));
  const fn = spec.slice(spec.indexOf(':') + 1);
  fs.copyFileSync(path.join(srcDir, file), path.join(W, file));
  for (const solver of (process.env.SOLVERS || 'range,z3').split(',')) {
    const name = `${solver}-${fn.replace(/\(.*$/, '')}.dot`;
    const dot = path.join(W, name);
    const cc1 = ['-analyzer-output=text', '-analyzer-checker=core,debug.ExprInspection,debug.Stats', `-analyzer-dump-egraph=${dot}`,
      '-analyzer-opt-analyze-headers', '-analyzer-display-progress', `-analyzer-constraints=${solver}`, `-analyze-function=${fn}`];
    const r = spawnSync(clang, ['--analyze', ...cc1.flatMap((f) => ['-Xclang', f]), '-o', path.join(W, 'out.plist'), file], { cwd: W, encoding: 'utf8' });
    const text = fs.existsSync(dot) ? fs.readFileSync(dot, 'utf8') : '';
    const keep = String(r.stderr || '').split('\n').filter((l) => /warning:|error:|ANALYZE \(Path|Path exploration time/.test(l)).map((l) => l.trim());
    runs.push(`${name} exit=${r.status} bytes=${text.length} boxes=${(text.match(/^\s*Node0x[0-9a-f]+ \[/gm) || []).length} sha256=${crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)}\n  ${keep.join('\n  ')}`);
    files[name] = text;
  }
}
files['runs.txt'] = runs.join('\n');
files['clang.txt'] = String(spawnSync(clang, ['--version'], { encoding: 'utf8' }).stdout).split('\n')[0];
const raw = Buffer.from(JSON.stringify(files));
const packed = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_LGWIN]: 24, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
const lines = packed.toString('base64').match(/.{1,76}/g);
const out = [`BUNDLE lines=${lines.length} bytes=${packed.length} sha256=${crypto.createHash('sha256').update(packed).digest('hex')}`];
lines.forEach((l, i) => out.push(`${String(i + 1).padStart(3, '0')} ${crypto.createHash('sha1').update(l).digest('hex').slice(0, 4)} ${l}`));
out.push('END');
fs.writeFileSync(path.join(W, 'bundle.txt'), out.join('\n') + '\n');
console.log(files['clang.txt']);
console.log(files['runs.txt']);
console.log(`bundle: ${path.join(W, 'bundle.txt')} (${out.length} lines)`);
