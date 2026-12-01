#!/usr/bin/env node
// Packs the extension into csa-inspector.vsix (or the file named as argument).
//
// Each commit gets a version of its own: 0.1.<number of commits>. VS Code then
// installs an update next to the running version and asks for a reload, instead
// of replacing the files under an open window. Outside a git checkout the
// version of package.json is used as it is.
const { execFileSync } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');
const out = process.argv[2] || 'csa-inspector.vsix';

/** package.json's version with the number of commits as its last part. */
function buildVersion(base, commits) {
  const [major, minor] = base.split('.');
  return Number.isInteger(commits) && commits > 0 ? `${major}.${minor}.${commits}` : base;
}

function commitCount() {
  try {
    return Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim());
  } catch {
    return NaN; // no git, or not a checkout
  }
}

if (require.main === module) {
  const version = buildVersion(require(path.join(root, 'package.json')).version, commitCount());
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  execFileSync(
    npx,
    ['--yes', '@vscode/vsce@3', 'package', version, '--no-git-tag-version', '--no-update-package-json', '--no-dependencies', '-o', out],
    { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' },
  );
  console.log(`CSA Inspector ${version}: ${out}`);
}

module.exports = { buildVersion };
