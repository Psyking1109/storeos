#!/usr/bin/env node
/*
 * Repairs journal entries saved by older versions of the Chart of Accounts "Post Entry" and
 * Daily Report "+ Journal Entry" screens.
 *
 *   node scripts/fix-journal-entries.js                  preview only (default, writes nothing)
 *   node scripts/fix-journal-entries.js --apply          make the changes (saves a backup first)
 *   node scripts/fix-journal-entries.js --restore <file> undo an --apply using its backup file
 *
 * What was wrong
 *   The cash/bank side was saved under a made-up account "Cash - <till>" / "Bank - <bank>", and the
 *   balance was then moved through the adjust route, which posted the same money again: to the
 *   till/bank itself and to Cash Over/Short / Bank Adjustments. So the trial balance showed the
 *   money twice and the expense (or income) twice.
 *
 * What it does, per journal
 *   - the "Cash - <till>" row becomes a row on the till itself (same for banks)
 *   - that row and the expense/income row are linked (shared sourceId) so edit/delete keep them together
 *   - the duplicate adjust rows (till/bank + Cash Over/Short / Bank Adjustments) are removed
 *   Balances are not touched: the money already moved once, which is correct.
 * It also lists journal rows that have no other side at all (saved with "Cheque" or
 * "Credit / Not paid yet"); those can't be repaired automatically.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Ledger = require('../models/Ledger');
const { legacyGroup, normalizeLegacy, LEGACY_MONEY } = require('../utils/journal');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const ri = args.indexOf('--restore');
const RESTORE = ri >= 0 ? args[ri + 1] : null;
const money = n => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = d => d ? new Date(d).toISOString().slice(0, 10) : '';
const line = r => `${day(r.date)}  ${r.account.padEnd(24)} ${(r.debit ? 'Dr ' + money(r.debit) : 'Cr ' + money(r.credit)).padStart(16)}  ${r.description}`;

async function restore(file) {
  const b = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log(`Restoring from ${file} (made ${b.createdAt})`);
  for (const r of b.changed) await Ledger.replaceOne({ _id: r._id }, r);
  if (b.removed.length) await Ledger.insertMany(b.removed);
  console.log(`Restored ${b.changed.length} rows and put back ${b.removed.length} removed rows.`);
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set (.env)');
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected to ${mongoose.connection.host}/${mongoose.connection.name}\n`);
  if (RESTORE) { await restore(RESTORE); return; }

  const legacy = await Ledger.find({ sourceType: { $in: ['journal', 'manual'] }, account: LEGACY_MONEY, sourceId: { $exists: false } }).sort({ date: 1, createdAt: 1 });
  const fixable = [], unmatched = [];
  for (const row of legacy) {
    const g = await legacyGroup(row);
    if (g.moneyRow && g.counterpart) fixable.push(g); else unmatched.push(row);
  }

  console.log(`1. Journals with a "Cash - …" / "Bank - …" side: ${fixable.length} can be repaired`);
  let dup = 0;
  for (const g of fixable) {
    console.log('   ' + line(g.counterpart));
    console.log('   ' + line(g.moneyRow) + '   → ' + g.moneyRow.account.match(LEGACY_MONEY)[2]);
    if (g.adjustments.length) { dup++; for (const a of g.adjustments) console.log('     remove duplicate: ' + line(a)); }
  }
  console.log(`   (${dup} of them had the money posted a second time through the adjust route)\n`);

  if (unmatched.length) {
    console.log(`2. "Cash - …" / "Bank - …" rows whose other side wasn't found (left as they are): ${unmatched.length}`);
    for (const r of unmatched) console.log('   ' + line(r));
    console.log('');
  }

  // Journal rows with no partner at all (older "Cheque" / "Credit / Not paid yet" saves)
  const loose = await Ledger.find({ sourceType: { $in: ['journal', 'manual'] }, sourceId: { $exists: false }, account: { $not: LEGACY_MONEY } }).sort({ date: 1 });
  const inFix = new Set(fixable.map(g => String(g.counterpart._id)));
  const oneSided = [];
  for (const r of loose) {
    if (inFix.has(String(r._id))) continue;
    const g = await legacyGroup(r);
    if (!g.counterpart && !g.moneyRow) oneSided.push(r);
  }
  if (oneSided.length) {
    console.log(`3. One-sided journal rows (no other side was ever saved — fix by hand): ${oneSided.length}`);
    for (const r of oneSided) console.log('   ' + line(r));
    console.log('');
  }

  if (!APPLY) { console.log('Preview only. Run with --apply to make the changes.'); return; }
  if (!fixable.length) { console.log('Nothing to repair.'); return; }

  const backup = { createdAt: new Date().toISOString(), changed: [], removed: [] };
  for (const g of fixable) {
    backup.changed.push(g.moneyRow.toObject(), g.counterpart.toObject());
    backup.removed.push(...g.adjustments.map(a => a.toObject()));
  }
  const file = path.join(__dirname, `journal-fix-backup-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(backup, null, 1));
  console.log(`Backup saved: ${file}`);
  let n = 0;
  for (const g of fixable) if (await normalizeLegacy(g)) n++;
  console.log(`Repaired ${n} journals. Undo with: node scripts/fix-journal-entries.js --restore "${file}"`);
}

main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => mongoose.disconnect());
