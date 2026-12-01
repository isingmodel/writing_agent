import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const warning = process.emitWarning;
if (process.stderr.isTTY) {
  process.emitWarning = function (text, ...args) {
    if (!String(text).startsWith('SQLite is an experimental feature')) return warning.call(this, text, ...args);
  };
}
let database;
try { database = require('node:sqlite'); }
finally { process.emitWarning = warning; }
export const { DatabaseSync } = database;
