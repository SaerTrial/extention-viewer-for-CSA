// Writes test/fixtures/compile_commands.json with absolute paths for this checkout.
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, 'src');
const entries = fs
  .readdirSync(dir)
  .filter((f) => /\.(c|cpp)$/.test(f))
  .map((f) => ({
    directory: dir,
    file: f,
    command: `${f.endsWith('.cpp') ? 'c++ -std=c++17' : 'cc -std=c11'} -DCSA_FIXTURE=1 -Iinclude -c ${f} -o ${f}.o`,
  }));
const out = process.argv[2] || path.join(__dirname, 'compile_commands.json');
fs.writeFileSync(out, JSON.stringify(entries, null, 2) + '\n');
console.log('wrote', out);
