#!/usr/bin/env node
import { main } from '../src/cli.mjs';

main().catch((err) => {
  console.error(`STOP: ${err?.message || err}`);
  console.error('No automatic reset, clean, push, destructive rollback, or duplicate launch was performed.');
  process.exitCode = 1;
});
