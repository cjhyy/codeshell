#!/usr/bin/env node
const REQUIRED_MAJOR = 22;
const REQUIRED_MINOR = 13;

const [major, minor] = process.versions.node.split('.').map(Number);

if (major < REQUIRED_MAJOR || (major === REQUIRED_MAJOR && minor < REQUIRED_MINOR)) {
  const red = (s) => `\x1b[31m${s}\x1b[0m`;
  const bold = (s) => `\x1b[1m${s}\x1b[0m`;
  console.error('');
  console.error(red(bold('✖ @cjhyy/code-shell requires Node.js >= 22.13')));
  console.error(`  current: ${process.versions.node}`);
  console.error('');
  console.error('  CodeShell uses built-ins that older releases lack, such as node:sqlite');
  console.error('  without a flag and Promise.withResolvers.');
  console.error('');
  console.error('  Fix: install Node 22.13+ or 24 LTS via nvm:');
  console.error('    nvm install 24 && nvm use 24');
  console.error('');
  process.exit(1);
}
