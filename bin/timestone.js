#!/usr/bin/env node
// Entry point for the `timestone` command. All the work happens in src/cli.js.
import { main } from '../src/cli.js';

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error('timestone: something went wrong that we did not expect.');
    console.error(error?.stack ?? error);
    process.exitCode = 1;
  },
);
