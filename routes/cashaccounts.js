const router = require('express').Router();
const { requireAuth, requirePermission, hasPermission, noAccess } = require('../middleware/auth');
const manage = requirePermission('cashAccounts');
const mongoose = require('mongoose');
const CashAccount  = require('../models/CashAccount');
const CashTransfer = require('../models/CashTransfer');
const BankAccount  = require('../models/BankAccount');
const Ledger       = require('../models/Ledger');
const Expense      = require('../models/Expense');
const CashEntry    = require('../models/CashEntry');
const Invoice      = require('../models/Invoice');
const Purchase     = require('../models/Purchase');
const { deleteJournal, updateJournal, postJournal } = require('../utils/journal');
const { requireSwitch: sw } = require('../middleware/auth');

// Opening balance in the books: Dr the till / Cr Opening Balance Equity (same as bank accounts)
async function postCashOpening(acc) {
  const ob = Number(acc.openingBalance) || 0;
  if (!ob) return;
  const base = { date: acc.createdAt || new Date(), description: `Opening balance — ${acc.name}`, reference: '',
    sourceType: 'cash', sourceId: acc._id, narration: 'opening' };
  await Ledger.insertMany([
    { ...base, account: acc.name, accountType: 'cash', debit: ob > 0 ? ob : 0, credit: ob < 0 ? -ob : 0 },
    { ...base, account: 'Opening Balance Equity', accountType: 'equity', debit: ob < 0 ? -ob : 0, credit: ob > 0 ? ob : 0 },
  ]);
}

// GET all cash accounts
router.get('/', requireAuth, async (req, res) => {
  try { res.json(await CashAccount.find({ active: true }).sort({ sortOrder: 1, name: 1 })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// POST create cash account
router.post('/', requireAuth, manage, async (req, res) => {
  try {
    const acc = new CashAccount(req.body);
    acc.currentBalance = acc.openingBalance || 0;
    await acc.save();
    await postCashOpening(acc);
    res.status(201).json(acc);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// PUT update
router.put('/:id', requireAuth, manage, async (req, res) => {
  try {
    const acc = await CashAccount.findById(req.params.id);
    if (!acc) return res.status(404).json({ error: 'Not found' });
    const body = { ...req.body };
    delete body.currentBalance; delete body._id; // the balance moves only through transactions
    const oldName = acc.name, oldOpening = Number(acc.openingBalance) || 0;
    if (body.openingBalance !== undefined && body.openingBalance !== '' && body.openingBalance !== null) {
      const ob = Number(body.openingBalance);
      if (!Number.isFinite(ob)) return res.status(400).json({ error: 'Opening balance must be a number' });
      body.openingBalance = Math.round(ob * 100) / 100;
      if (Math.abs(body.openingBalance - oldOpening) > 0.004 && !hasPermission(req, 'editOpeningBalances'))
        return res.status(403).json({ error: noAccess('editOpeningBalances') });
    } else delete body.openingBalance;
    Object.assign(acc, body);
    const newOpening = Number(acc.openingBalance) || 0;
    acc.currentBalance += newOpening - oldOpening;
    await acc.save();
    // The ledger identifies tills by name: keep their history attached
    if (acc.name !== oldName) {
      await Ledger.updateMany({ account: oldName, accountType: 'cash' }, { $set: { account: acc.name } });
      await Ledger.updateMany({ account: 'Cash - ' + oldName }, { $set: { account: 'Cash - ' + acc.name } });
    }
    if (newOpening !== oldOpening) {
      await Ledger.deleteMany({ sourceType: 'cash', sourceId: acc._id, narration: 'opening' });
      await postCashOpening(acc);
    }
    res.json(acc);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// POST money in / out of a till for any other reason: an expense paid, income or money from elsewhere.
// body: { direction: 'in' | 'out', amount, date, ledgerAccount (Chart of Accounts id), description, reference }
// Posted as a journal (utils/journal.js): the till balance, the books, the till's statement and the Daily
// Report all follow, and it can be edited / deleted from the till's statement like any journal.
router.post('/:id/entry', requireAuth, manage, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const acc = await CashAccount.findById(req.params.id);
    if (!acc) return res.status(404).json({ error: 'Cash account not found' });
    const { direction, amount, date, ledgerAccount, description, reference } = req.body;
    if (!['in', 'out'].includes(direction)) return res.status(400).json({ error: 'Choose money in or money out' });
    if (!ledgerAccount) return res.status(400).json({ error: direction === 'in' ? 'Choose what the money is from' : 'Choose what the money was for' });
    const till = { cashAccount: acc._id }, other = { ledgerAccount };
    const rows = await postJournal({ amount, date, reference, description: String(description || '').trim(),
      debit: direction === 'in' ? till : other, credit: direction === 'in' ? other : till });
    res.status(201).json({ rows });
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

// DELETE (soft)
router.delete('/:id', requireAuth, manage, sw('deleteMasterData'), async (req, res) => {
  try { await CashAccount.findByIdAndUpdate(req.params.id, { active: false }); res.json({ message: 'Deactivated' }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// POST transfer between accounts (every till and bank is its own ledger account, so every transfer is posted)
// cash->bank or bank->cash: update balances + create ledger entries
router.post('/transfer', requireAuth, manage, async (req, res) => {
  try {
    const { date, fromType, fromId, toType, toId, amount, description, reference } = req.body;
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Amount must be positive' });
    if (!['cash', 'bank'].includes(fromType) || !['cash', 'bank'].includes(toType))
      return res.status(400).json({ error: 'Choose cash or bank for both sides' });
    const Model = t => t === 'cash' ? CashAccount : BankAccount;
    const okId = id => mongoose.isValidObjectId(id);
    if (!okId(fromId) || !(await Model(fromType).exists({ _id: fromId }))) return res.status(400).json({ error: 'Select the account the money comes from' });
    if (!okId(toId)   || !(await Model(toType).exists({ _id: toId })))     return res.status(400).json({ error: 'Select the account the money goes to' });
    if (fromType === toType && String(fromId) === String(toId)) return res.status(400).json({ error: 'Choose two different accounts' });

    let fromName = '', toName = '';

    // Deduct from source
    if (fromType === 'cash') {
      const acc = await CashAccount.findByIdAndUpdate(fromId, { $inc: { currentBalance: -amount } }, { new: true });
      if (!acc) return res.status(404).json({ error: 'Source account not found' });
      fromName = acc.name;
    } else {
      const acc = await BankAccount.findByIdAndUpdate(fromId, { $inc: { currentBalance: -amount } }, { new: true });
      if (!acc) return res.status(404).json({ error: 'Source bank account not found' });
      fromName = acc.name;
    }

    // Add to destination
    if (toType === 'cash') {
      const acc = await CashAccount.findByIdAndUpdate(toId, { $inc: { currentBalance: amount } }, { new: true });
      if (!acc) return res.status(404).json({ error: 'Destination account not found' });
      toName = acc.name;
    } else {
      const acc = await BankAccount.findByIdAndUpdate(toId, { $inc: { currentBalance: amount } }, { new: true });
      if (!acc) return res.status(404).json({ error: 'Destination bank account not found' });
      toName = acc.name;
    }

    const transfer = await CashTransfer.create({
      date, fromType, fromAccount: fromId, fromAccountName: fromName,
      toType, toAccount: toId, toAccountName: toName,
      amount, description: description || `Transfer: ${fromName} → ${toName}`,
      reference, ledgered: true
    });
    const desc = description || `Transfer ${fromName} → ${toName}`;
    await Ledger.insertMany([
      { date, account: toName,   accountType: toType,   debit: amount, credit: 0, description: desc, reference, sourceType: 'transfer', sourceId: transfer._id },
      { date, account: fromName, accountType: fromType, debit: 0, credit: amount, description: desc, reference, sourceType: 'transfer', sourceId: transfer._id }
    ]);

    res.status(201).json(transfer);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// Undo a transfer between our own accounts (Cash Accounts → Transfer): both balances go back and its
// two ledger rows go. Not if a bank statement line was reconciled against it.
async function undoTransfer(id) {
  const fail = (m, st = 400) => { const e = new Error(m); e.status = st; throw e; };
  if (!mongoose.isValidObjectId(id)) fail('Invalid ID');
  const t = await CashTransfer.findById(id);
  if (!t) fail('Transfer not found', 404);
  const BankStatementLine = require('../models/BankStatementLine');
  if (await BankStatementLine.exists({ 'matches.refId': t._id })) fail('This transfer is matched to a bank statement line. Undo that reconciliation first.');
  const Model = type => (type === 'cash' ? CashAccount : BankAccount);
  const move = async (type, accId, name, delta) => {
    const r = accId && mongoose.isValidObjectId(accId) ? await Model(type).findByIdAndUpdate(accId, { $inc: { currentBalance: delta } }) : null;
    if (!r && name) await Model(type).findOneAndUpdate({ name }, { $inc: { currentBalance: delta } });
  };
  await move(t.fromType, t.fromAccount, t.fromAccountName, t.amount);    // back where it came from
  await move(t.toType, t.toAccount, t.toAccountName, -t.amount);
  await Ledger.deleteMany({ sourceType: 'transfer', sourceId: t._id });
  await CashTransfer.deleteOne({ _id: t._id });
  return t;
}
router.delete('/transfers/:id', requireAuth, manage, async (req, res) => {
  try {
    if (!hasPermission(req, 'undoPayments')) return res.status(403).json({ error: noAccess('undoPayments') });
    const t = await undoTransfer(req.params.id);
    res.json({ message: `Transfer of ${t.amount} undone: ${t.fromAccountName} got it back` });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// GET transfer history
router.get('/transfers', requireAuth, manage, async (req, res) => {
  try {
    const { from, to } = req.query;
    let q = {};
    if (from || to) { q.date = {}; if (from) q.date.$gte = new Date(from); if (to) { const d = new Date(to); d.setHours(23,59,59); q.date.$lte = d; } }
    res.json(await CashTransfer.find(q).sort({ date: -1 }).limit(100));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/:id/adjust', requireAuth, requirePermission('cashAccounts', 'chartOfAccounts', 'ledger'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID' });
    const { description } = req.body;
    const amt = Number(req.body.amount) || 0;
    if (!amt) return res.status(400).json({ error: 'Adjustment amount required' });
    const acc = await CashAccount.findByIdAndUpdate(req.params.id, { $inc: { currentBalance: amt } }, { new: true });
    if (!acc) return res.status(404).json({ error: 'Account not found' });
    // Till over/short goes to Cash Over/Short so the ledger matches the balance
    const base = { date: new Date(), description: description || `Cash count adjustment — ${acc.name}`, reference: '', sourceType: 'adjustment', sourceId: acc._id };
    await Ledger.insertMany([
      { ...base, account: acc.name, accountType: 'cash', debit: amt > 0 ? amt : 0, credit: amt < 0 ? -amt : 0 },
      { ...base, account: 'Cash Over/Short', accountType: 'expense', debit: amt < 0 ? -amt : 0, credit: amt > 0 ? amt : 0 },
    ]);
    res.json(acc);
  } catch(e) { res.status(500).json({ error: e.message }); }
});


// DELETE a cash account entry - syncs balance across all accounts
router.delete('/:id/entries/:source/:sourceId', requireAuth, manage, async (req, res) => {
  try {
    if (!hasPermission(req, 'canDeleteRecords')) return res.status(403).json({ error: noAccess('canDeleteRecords') });
    const { id, source, sourceId } = req.params;
    if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(sourceId))
      return res.status(400).json({ error: 'Invalid ID' });

    const acc = await CashAccount.findById(id);
    if (!acc) return res.status(404).json({ error: 'Account not found' });

    if (source === 'expense') {
      const exp = await Expense.findById(sourceId);
      if (!exp) return res.status(404).json({ error: 'Expense not found' });
      // Restore cash balance
      await CashAccount.findByIdAndUpdate(id, { $inc: { currentBalance: exp.amount } });
      // Remove ledger entries
      await Ledger.deleteMany({ sourceId: exp._id, sourceType: 'expense' });
      await Expense.findByIdAndDelete(sourceId);
      res.json({ message: 'Expense deleted, balance restored' });

    } else if (source === 'transfer') {
      // a transfer between our own accounts: both sides go back
      await undoTransfer(sourceId);
      res.json({ message: 'Transfer undone, both balances restored' });

    } else if (source === 'journal') {
      // Both sides go, and the till balance moves back (utils/journal.js)
      await deleteJournal(sourceId);
      res.json({ message: 'Journal entry deleted, balance restored' });

    } else {
      res.status(400).json({ error: 'Cannot delete ' + source + ' entries from here. Go to ' + source + 's page.' });
    }
  } catch(e) { res.status(e.status || 500).json({ error: e.message }); }
});

// PUT update a cash account entry amount/description
router.put('/:id/entries/:source/:sourceId', requireAuth, manage, async (req, res) => {
  try {
    if (!hasPermission(req, 'canEditPastEntries')) return res.status(403).json({ error: noAccess('canEditPastEntries') });
    const { id, source, sourceId } = req.params;
    const { amount, description, date } = req.body;
    if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(sourceId))
      return res.status(400).json({ error: 'Invalid ID' });

    const acc = await CashAccount.findById(id);
    if (!acc) return res.status(404).json({ error: 'Account not found' });

    if (source === 'expense') {
      const exp = await Expense.findById(sourceId);
      if (!exp) return res.status(404).json({ error: 'Expense not found' });
      const oldAmount = exp.amount;
      const newAmount = Number(amount) || oldAmount;
      const diff = newAmount - oldAmount;
      // Update expense
      if (description) exp.description = description;
      if (date) exp.date = new Date(date);
      exp.amount = newAmount;
      await exp.save();
      // Adjust cash balance for difference
      await CashAccount.findByIdAndUpdate(id, { $inc: { currentBalance: -diff } });
      // Update ledger entry
      await Ledger.updateMany({ sourceId: exp._id, sourceType: 'expense' }, { $set: { debit: newAmount, description: description||exp.description } });
      res.json({ message: 'Updated' });

    } else if (source === 'journal') {
      // Both sides change together and the till balance follows (utils/journal.js)
      await updateJournal(sourceId, { amount, description, date });
      res.json({ message: 'Updated' });
    } else {
      res.status(400).json({ error: 'Cannot edit ' + source + ' entries from here' });
    }
  } catch(e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;

// GET ledger/statement for a specific cash account
router.get('/:id/ledger', requireAuth, manage, async (req, res) => {
  try {
    const { from, to } = req.query;
    const acc = await CashAccount.findById(req.params.id);
    if (!acc) return res.status(404).json({ error: 'Account not found' });

    let dateFilter = {};
    if (from || to) {
      dateFilter = {};
      if (from) dateFilter.$gte = new Date(from + 'T00:00:00.000Z');
      if (to) dateFilter.$lte = new Date(to + 'T23:59:59.999Z');
    }

    const Invoice  = require('../models/Invoice');
    // Purchase imported at top
    const Expense  = require('../models/Expense');
    const CashEntry= require('../models/CashEntry');

    const rows = [];

    // Invoice payments received into this till: each payment's own ledger row (its date and amount).
    // Older payments were posted to a generic "Cash" account; those count here when the invoice names this till.
    const legacyInvIds = (await Invoice.find({ cashAccount: req.params.id }).select('_id').lean()).map(i => i._id);
    const payRows = await Ledger.find({ sourceType: 'invoice', accountType: 'cash',
      $or: [{ account: acc.name }, { account: 'Cash', sourceId: { $in: legacyInvIds } }],
      ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) }).lean();
    for (const r of payRows) {
      if (r.debit > 0) rows.push({ date: r.date, description: r.description, reference: r.reference || '', type: 'credit', amount: r.debit, source: 'invoice', sourceId: r.sourceId, editable: false });
      else if (r.credit > 0) rows.push({ date: r.date, description: r.description, reference: r.reference || '', type: 'debit', amount: r.credit, source: 'invoice', sourceId: r.sourceId, editable: false });
    }

    // Money received on / paid back for customers' opening balances in this till
    const custRows = await Ledger.find({ sourceType: 'customer', narration: 'opening-payment', accountType: 'cash', account: acc.name,
      ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) }).lean();
    for (const r of custRows) {
      if (r.debit > 0) rows.push({ date: r.date, description: r.description, reference: r.reference || '', type: 'credit', amount: r.debit, source: 'customer', sourceId: r.sourceId, editable: false });
      else if (r.credit > 0) rows.push({ date: r.date, description: r.description, reference: r.reference || '', type: 'debit', amount: r.credit, source: 'customer', sourceId: r.sourceId, editable: false });
    }

    // Customer receipts' own cash rows: change given back, advances kept / paid back (utils/customerReceipts.js)
    const changeRows = await Ledger.find({ sourceType: 'receipt', accountType: 'cash', account: acc.name,
      ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) }).lean();
    for (const r of changeRows) {
      if (r.debit > 0) rows.push({ date: r.date, description: r.description, reference: r.reference || '', type: 'credit', amount: r.debit, source: 'receipt', sourceId: r.sourceId, editable: false });
      else if (r.credit > 0) rows.push({ date: r.date, description: r.description, reference: r.reference || '', type: 'debit', amount: r.credit, source: 'receipt', sourceId: r.sourceId, editable: false });
    }

    // Customer money held for expenses (overpaid bills): received into / paid out of this till; and cash-count
    // adjustments. Their ledger rows are the only record of the cash moving, so they are listed from there.
    const heldRows = await Ledger.find({ sourceType: { $in: ['held', 'adjustment'] }, accountType: 'cash', account: acc.name,
      ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) }).lean();
    for (const r of heldRows) {
      if (r.debit > 0) rows.push({ date: r.date, description: r.description, reference: r.reference || '', type: 'credit', amount: r.debit, source: r.sourceType, sourceId: r.sourceId, editable: false });
      else if (r.credit > 0) rows.push({ date: r.date, description: r.description, reference: r.reference || '', type: 'debit', amount: r.credit, source: r.sourceType, sourceId: r.sourceId, editable: false });
    }

    // Expenses paid FROM this account
    const expQ = { cashAccount: req.params.id };
    if (Object.keys(dateFilter).length) expQ.date = dateFilter;
    const exps = await Expense.find(expQ).select('description category amount date reference');
    for (const exp of exps) {
      rows.push({ date: exp.date, description: (exp.ledgerAccountName||exp.category||'Expense') + ' — ' + exp.description, reference: exp.reference || '', type: 'debit', amount: exp.amount, source: 'expense', sourceId: exp._id, editable: true, vendor: exp.vendor||'' });
    }

    // Transfers TO this account
    const xferIn = await CashTransfer.find({ toAccount: req.params.id, toType: 'cash', ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) });
    for (const x of xferIn) {
      rows.push({ date: x.date, description: 'Transfer from ' + (x.fromAccountName || 'other'), reference: x.reference || '', type: 'credit', amount: x.amount, source: 'transfer', sourceId: x._id, editable: false });
    }

    // Transfers FROM this account
    const xferOut = await CashTransfer.find({ fromAccount: req.params.id, fromType: 'cash', ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) });
    for (const x of xferOut) {
      rows.push({ date: x.date, description: 'Transfer to ' + (x.toAccountName || 'other'), reference: x.reference || '', type: 'debit', amount: x.amount, source: 'transfer', sourceId: x._id, editable: false });
    }

    // Manual cash entries for this account
    const ceQ = { cashAccount: req.params.id };
    if (Object.keys(dateFilter).length) ceQ.date = dateFilter;
    const ces = await CashEntry.find(ceQ).select('date type category description amount reference');
    for (const ce of ces) {
      rows.push({ date: ce.date, description: ce.category + (ce.description ? ' — ' + ce.description : ''), reference: ce.reference || '', type: ce.type === 'in' ? 'credit' : 'debit', amount: ce.amount, source: 'manual' });
    }

    // Journal entries paid from/to this cash account: the journal's cash side, by exact account name
    // (older journals wrote it as "Cash - <name>"). Never by description — that picked up other accounts.
    const journalRows = await Ledger.find({
      sourceType: 'journal',
      $or: [{ account: acc.name, accountType: 'cash' }, { account: 'Cash - ' + acc.name }],
      ...(Object.keys(dateFilter).length ? { date: dateFilter } : {})
    });
    for (const j of journalRows) {
      // Double-entry for CASH account:
      // Credit on cash = cash went OUT (expense paid) → show as DEBIT (OUT) column, red
      // Debit  on cash = cash came IN (income received) → show as CREDIT (IN) column, green
      if (j.credit > 0) {
        rows.push({ date: j.date, description: j.description, reference: j.reference||'', type: 'debit', amount: j.credit, source: 'journal', sourceId: j._id, editable: true });
      } else if (j.debit > 0) {
        rows.push({ date: j.date, description: j.description, reference: j.reference||'', type: 'credit', amount: j.debit, source: 'journal', sourceId: j._id, editable: true });
      }
    }

    // Sort by date
    rows.sort((a, b) => new Date(a.date) - new Date(b.date));

    // Compute TRUE opening balance at start of date range
    // = currentBalance - sum of all transactions within the date range
    // This way: openingBalance + periodCredits - periodDebits = currentBalance ✓
    const periodCredits = rows.filter(r=>r.type==='credit').reduce((s,r)=>s+r.amount,0);
    const periodDebits  = rows.filter(r=>r.type==='debit').reduce((s,r)=>s+r.amount,0);
    let balance = acc.currentBalance - periodCredits + periodDebits;

    const withBalance = rows.map(row => {
      if (row.type === 'credit') balance += row.amount;
      else balance -= row.amount;
      return { ...row, runningBalance: balance };
    });

    const periodTotal = periodCredits - periodDebits;
    res.json({ account: acc, rows: withBalance, periodCredits, periodDebits, periodTotal, closingBalance: acc.currentBalance });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
