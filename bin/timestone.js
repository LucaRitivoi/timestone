#!/usr/bin/env node
// Entry point for the `timestone` command. All the work happens in src/cli.js.
// node:sqlite still prints an "ExperimentalWarning" on some Node versions. That one message is hidden so
// people don't think something is wrong; every other warning is passed through untouched.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...args) {
  const type = typeof args[0] === 'string' ? args[0] : args[0]?.type;
  const text = typeof warning === 'string' ? warning : (warning?.message ?? '');
  if ((type === 'ExperimentalWarning' || warning?.name === 'ExperimentalWarning') && /SQLite/i.test(text)) return;
  return emitWarning.call(this, warning, ...args);
};

try {
  const { main } = await import('../src/cli.js');
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error('timestone: something went wrong that we did not expect.');
  console.error(error?.stack ?? error);
  process.exitCode = 1;
}
