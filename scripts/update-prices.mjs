// Refreshes src/prices-snapshot.json, the price list that ships with the app.
// The running app also refreshes its own copy daily; this keeps the fallback current.
//   npm run update-prices
//   node scripts/update-prices.mjs --if-changed   leave the file alone when no price moved
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { fetchPrices } = require('../src/pricing.js');

const table = await fetchPrices();
const file = path.resolve(import.meta.dirname, '..', 'src', 'prices-snapshot.json');
if (process.argv.includes('--if-changed')) {
  let old = null;
  try {
    old = JSON.parse(fs.readFileSync(file, 'utf8')).models;
  } catch {
    /* no snapshot yet */
  }
  const sorted = (models) => JSON.stringify(Object.entries(models || {}).sort(([a], [b]) => (a < b ? -1 : 1)));
  if (sorted(old) === sorted(table.models)) {
    console.log('No price changed; snapshot left as it is.');
    process.exit(0);
  }
}
fs.writeFileSync(file, `${JSON.stringify(table)}\n`);
console.log(`Saved ${Object.keys(table.models).length} models from ${table.source} to ${path.relative(process.cwd(), file)}`);
