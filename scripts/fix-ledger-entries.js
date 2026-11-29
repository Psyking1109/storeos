#!/usr/bin/env node
/*
 * Repairs ledger / cash-book rows written by older versions of StoreOS.
 *
 *   node scripts/fix-ledger-entries.js                  preview only (default, writes nothing)
 *   node scripts/fix-ledger-entries.js --apply          make the changes (saves a backup first)
 *   node scripts/fix-ledger-entries.js --restore <file> undo an --apply using its backup file
 *
 * No till or bank balance is changed by any of this: the balances were right, the books weren't.
 *
 * 1. Journal entries (Chart of Accounts "Post Entry", Daily Report "+ Journal Entry")
 *    The cash/bank side was saved under a made-up "Cash - <till>" / "Bank - <bank>" account and the
 *    money was then posted a second time through the adjust route (to the till/bank and to
 *    Cash Over/Short / Bank Adjustments). Each one becomes a linked pair on the real till/bank and
 *    the duplicate rows are removed. Journals with no other side at all (older "Cheque" /
 *    "Credit / Not paid yet" saves) are only listed — fix those by hand.
 * 2. Till opening balances were never posted (bank ones are). Adds Dr till / Cr Opening Balance Equity.
 * 3. Transfers between two tills or two banks were never posted. Adds both rows.
 * 4. Cash-book lines left behind when a bank deposit/withdrawal or a purchase payment was deleted
 *    (the till balance was already put back, but the line still showed on the till's statement).
 * 5. Tills renamed before renames carried their ledger history along: rows still under the old name
 *    are moved to the till (matched through transfers, expenses and cash-book lines that saved both
 *    the till and its name at the time).
 * Finally it lists every till and bank whose balance doesn't match its ledger. Those are only
 * reported (e.g. a balance overwritten by the old cash-account edit form) — check and adjust by hand.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Ledger = require('../models/Ledger');
const CashAccount = require('../models/CashAccount');
const CashTransfer = require('../models/CashTransfer');
const CashEntry = require('../models/CashEntry');
const BankTx = require('../models/BankTx');
const Purchase = require('../models/Purchase');
const Expense = require('../models/Expense');
const BankAccount = require('../models/BankAccount');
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
  if (b.inserted.length) await Ledger.deleteMany({ _id: { $in: b.inserted } });
  if (b.removedCash.length) await CashEntry.insertMany(b.removedCash);
  if (b.transfers.length) await CashTransfer.updateMany({ _id: { $in: b.transfers } }, { $set: { ledgered: false } });
  console.log(`Restored ${b.changed.length} changed rows, put back ${b.removed.length} ledger rows and ${b.removedCash.length} cash-book lines, removed ${b.inserted.length} added rows.`);
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set (.env)');
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Connected to ${mongoose.connection.host}/${mongoose.connection.name}\n`);
  if (RESTORE) { await restore(RESTORE); return; }

  // ── 1. Journals ──
  const legacy = await Ledger.find({ sourceType: { $in: ['journal', 'manual'] }, account: LEGACY_MONEY, sourceId: { $exists: false } }).sort({ date: 1, createdAt: 1 });
  const fixable = [], unmatched = [];
  for (const row of legacy) {
    const g = await legacyGroup(row);
    if (g.moneyRow && g.counterpart) fixable.push(g); else unmatched.push(row);
  }
  console.log(`1. Journals with a "Cash - …" / "Bank - …" side: ${fixable.length} to repair`);
  for (const g of fixable) {
    console.log('   ' + line(g.counterpart));
    console.log('   ' + line(g.moneyRow) + '   → ' + g.moneyRow.account.match(LEGACY_MONEY)[2]);
    for (const a of g.adjustments) console.log('     remove duplicate: ' + line(a));
  }
  if (unmatched.length) {
    console.log(`   "Cash - …" / "Bank - …" rows whose other side wasn't found (left as they are): ${unmatched.length}`);
    for (const r of unmatched) console.log('     ' + line(r));
  }
  const loose = await Ledger.find({ sourceType: { $in: ['journal', 'manual'] }, sourceId: { $exists: false }, account: { $not: LEGACY_MONEY } }).sort({ date: 1 });
  const inFix = new Set(fixable.map(g => String(g.counterpart._id)));
  const oneSided = [];
  for (const r of loose) {
    if (inFix.has(String(r._id))) continue;
    const g = await legacyGroup(r);
    if (!g.counterpart && !g.moneyRow) oneSided.push(r);
  }
  if (oneSided.length) {
    console.log(`   One-sided journal rows (no other side was ever saved — fix by hand): ${oneSided.length}`);
    for (const r of oneSided) console.log('     ' + line(r));
  }
  console.log('');

  // ── 2. Till opening balances ──
  const tills = await CashAccount.find({ openingBalance: { $nin: [0, null] } });
  const openings = [];
  for (const t of tills)
    if (!(await Ledger.exists({ sourceType: 'cash', sourceId: t._id, narration: 'opening' }))) openings.push(t);
  console.log(`2. Till opening balances missing from the ledger: ${openings.length}`);
  for (const t of openings) console.log(`   ${t.name.padEnd(24)} ${money(t.openingBalance)}`);
  console.log('');

  // ── 3. Same-type transfers ──
  const xfers = [];
  for (const x of await CashTransfer.find({ $expr: { $eq: ['$fromType', '$toType'] } }).sort({ date: 1 }))
    if (!(await Ledger.exists({ sourceType: 'transfer', sourceId: x._id }))) xfers.push(x);
  console.log(`3. Transfers between two tills / two banks never posted: ${xfers.length}`);
  for (const x of xfers) console.log(`   ${day(x.date)}  ${x.fromAccountName} → ${x.toAccountName}  ${money(x.amount)}`);
  console.log('');

  // ── 4. Cash-book lines whose bank transaction / purchase payment was deleted ──
  const orphans = [];
  for (const ce of await CashEntry.find({ category: { $in: ['Bank Deposit', 'Bank Withdrawal'] } })) {
    const tagged = /^banktx:/.test(ce.notes || '') ? ce.notes.slice(7) : null;
    const alive = tagged ? await BankTx.exists({ _id: tagged })
      : await BankTx.exists({ cashAccount: ce.cashAccount, amount: ce.amount, type: ce.category === 'Bank Deposit' ? 'deposit' : 'withdrawal', date: ce.date });
    if (!alive) orphans.push(ce);
  }
  for (const ce of await CashEntry.find({ category: 'Purchase Payment' })) {
    const po = await Purchase.findOne({ purchaseNo: ce.reference });
    const tagged = /^stage:/.test(ce.notes || '') ? ce.notes.slice(6) : null;
    const alive = po && po.paymentStages.some(s => tagged ? String(s._id) === tagged
      : String(s.cashAccount) === String(ce.cashAccount) && Math.abs(s.amount - ce.amount) < 0.005 && +new Date(s.date) === +new Date(ce.date));
    if (!alive) orphans.push(ce);
  }
  console.log(`4. Cash-book lines left behind by deleted bank transactions / purchase payments: ${orphans.length}`);
  for (const ce of orphans) console.log(`   ${day(ce.date)}  ${(ce.cashAccountName || '').padEnd(16)} ${ce.type.padEnd(4)} ${money(ce.amount).padStart(12)}  ${ce.category} — ${ce.description}`);
  console.log('');

  // ── 5. Renamed tills ──
  const allTills = await CashAccount.find();
  const tillById = new Map(allTills.map(t => [String(t._id), t]));
  const current = new Set(allTills.map(t => t.name));
  const seen = {};   // old name -> Set of till ids it was used for
  const note = (id, name) => { if (id && name && !current.has(name) && tillById.has(String(id))) (seen[name] = seen[name] || new Set()).add(String(id)); };
  for (const x of await CashTransfer.find().lean()) { if (x.fromType === 'cash') note(x.fromAccount, x.fromAccountName); if (x.toType === 'cash') note(x.toAccount, x.toAccountName); }
  for (const e of await Expense.find({ cashAccount: { $ne: null } }).lean()) note(e.cashAccount, e.cashAccountName);
  for (const c of await CashEntry.find({ cashAccount: { $ne: null } }).lean()) note(c.cashAccount, c.cashAccountName);
  const renames = [];
  for (const [name, ids] of Object.entries(seen)) {
    const rows = await Ledger.countDocuments({ account: name, accountType: 'cash' });
    if (!rows) continue;
    if (ids.size === 1) renames.push({ from: name, to: tillById.get([...ids][0]).name, rows });
    else console.log(`   "${name}" was used for more than one till — left as it is`);
  }
  console.log(`5. Ledger rows still under a till's old name: ${renames.length} name(s)`);
  for (const r of renames) console.log(`   "${r.from}" → "${r.to}"  (${r.rows} rows)`);
  console.log('');

  // ── Balance check (report only) ──
  const sumOf = async (name, type) => {
    const a = await Ledger.aggregate([{ $match: { account: name, accountType: type } }, { $group: { _id: null, n: { $sum: { $subtract: ['$debit', '$credit'] } } } }]);
    return a.length ? a[0].n : 0;
  };
  const renamedTo = {}; for (const r of renames) renamedTo[r.to] = (renamedTo[r.to] || 0) + await sumOf(r.from, 'cash');
  const pendingOpen = Object.fromEntries(openings.map(t => [t.name, t.openingBalance]));
  const pendingXfer = {}; for (const x of xfers) { if (x.toType === 'cash') pendingXfer[x.toAccountName] = (pendingXfer[x.toAccountName] || 0) + x.amount; if (x.fromType === 'cash') pendingXfer[x.fromAccountName] = (pendingXfer[x.fromAccountName] || 0) - x.amount; }
  const off = [];
  for (const t of allTills.filter(t => t.active !== false)) {
    const books = await sumOf(t.name, 'cash') + (renamedTo[t.name] || 0) + (pendingOpen[t.name] || 0) + (pendingXfer[t.name] || 0);
    if (Math.abs(books - (t.currentBalance || 0)) > 0.005) off.push(`   till ${t.name.padEnd(22)} balance ${money(t.currentBalance).padStart(14)}   books ${money(books).padStart(14)}   difference ${money((t.currentBalance || 0) - books)}`);
  }
  for (const b of await BankAccount.find({ active: { $ne: false } })) {
    const books = await sumOf(b.name, 'bank');
    if (Math.abs(books - (b.currentBalance || 0)) > 0.005) off.push(`   bank ${b.name.padEnd(22)} balance ${money(b.currentBalance).padStart(14)}   books ${money(books).padStart(14)}   difference ${money((b.currentBalance || 0) - books)}`);
  }
  console.log(`Balances that don't match the books after these repairs (not changed — check by hand): ${off.length}`);
  off.forEach(l => console.log(l));
  console.log('');

  if (!APPLY) { console.log('Preview only. Run with --apply to make the changes.'); return; }
  if (!fixable.length && !openings.length && !xfers.length && !orphans.length && !renames.length) { console.log('Nothing to repair.'); return; }

  const renamedRows = renames.length ? await Ledger.find({ accountType: 'cash', account: { $in: renames.map(r => r.from) } }).lean() : [];
  const backup = { createdAt: new Date().toISOString(), changed: [...renamedRows], removed: [], inserted: [], removedCash: orphans.map(c => c.toObject()), transfers: xfers.map(x => x._id) };
  for (const g of fixable) {
    backup.changed.push(g.moneyRow.toObject(), g.counterpart.toObject());
    backup.removed.push(...g.adjustments.map(a => a.toObject()));
  }
  const add = [];
  for (const t of openings) {
    const ob = t.openingBalance, base = { date: t.createdAt || new Date(), description: `Opening balance — ${t.name}`, reference: '', sourceType: 'cash', sourceId: t._id, narration: 'opening' };
    add.push({ ...base, account: t.name, accountType: 'cash', debit: ob > 0 ? ob : 0, credit: ob < 0 ? -ob : 0 },
             { ...base, account: 'Opening Balance Equity', accountType: 'equity', debit: ob < 0 ? -ob : 0, credit: ob > 0 ? ob : 0 });
  }
  for (const x of xfers) {
    const base = { date: x.date, description: x.description || `Transfer ${x.fromAccountName} → ${x.toAccountName}`, reference: x.reference || '', sourceType: 'transfer', sourceId: x._id };
    add.push({ ...base, account: x.toAccountName, accountType: x.toType, debit: x.amount, credit: 0 },
             { ...base, account: x.fromAccountName, accountType: x.fromType, debit: 0, credit: x.amount });
  }
  const preIds = add.map(() => new mongoose.Types.ObjectId());
  add.forEach((r, i) => { r._id = preIds[i]; });
  backup.inserted = preIds;
  const file = path.join(__dirname, `ledger-fix-backup-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(backup, null, 1));
  console.log(`Backup saved: ${file}`);

  let n = 0;
  for (const g of fixable) if (await normalizeLegacy(g)) n++;
  if (add.length) await Ledger.insertMany(add);
  if (xfers.length) await CashTransfer.updateMany({ _id: { $in: xfers.map(x => x._id) } }, { $set: { ledgered: true } });
  if (orphans.length) await CashEntry.deleteMany({ _id: { $in: orphans.map(c => c._id) } });
  for (const r of renames) await Ledger.updateMany({ account: r.from, accountType: 'cash' }, { $set: { account: r.to } });
  console.log(`Done: ${n} journals repaired, ${openings.length} till openings and ${xfers.length} transfers posted, ${orphans.length} leftover cash-book lines removed, ${renames.length} old till names moved.`);
  console.log(`Undo with: node scripts/fix-ledger-entries.js --restore "${file}"`);
}

main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => mongoose.disconnect());
