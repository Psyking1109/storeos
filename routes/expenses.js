const router = require('express').Router();
const mongoose = require('mongoose');
const Expense     = require('../models/Expense');
const CashAccount = require('../models/CashAccount');
const BankAccount = require('../models/BankAccount');
const Ledger      = require('../models/Ledger');
const Cheque      = require('../models/Cheque');
const { requireAuth, requireRole, hasPermission, noAccess } = require('../middleware/auth');
const { deleteJournal, LEGACY_MONEY } = require('../utils/journal');
const { requireSwitch: sw } = require('../middleware/auth');

// Expenses paid with "− Out" on a till / bank (or a journal, or a bank transaction against an expense account):
// they are journal entries, not Expense records. Listed with the expenses so the page shows every expense.
async function journalExpenses(dateQ, accountName) {
  const q = { accountType: 'expense', debit: { $gt: 0 }, sourceType: { $in: ['journal', 'bank', 'manual'] } };
  if (dateQ) q.date = dateQ;
  if (accountName) q.account = accountName;
  const rows = await Ledger.find(q).lean();
  const out = [];
  for (const r of rows) {
    let method, accName;
    if (r.sourceId) {
      const money = await Ledger.findOne({ sourceType: r.sourceType, sourceId: r.sourceId, _id: { $ne: r._id }, credit: r.debit,
        accountType: { $in: ['cash', 'bank', 'cheque'] } }).lean();
      if (money) { method = money.accountType; accName = money.account; }
    } else {
      // older entries (before the till / bank screens were reworked): the money side is "Cash - <till>" /
      // "Bank - <bank>" with nothing tying the two rows together but description, date and amount
      const twins = await Ledger.find({ sourceType: r.sourceType, description: r.description, date: r.date, credit: r.debit, _id: { $ne: r._id } }).lean();
      const m = twins.find(x => LEGACY_MONEY.test(x.account || '') || ['cash', 'bank', 'cheque'].includes(x.accountType));
      if (m) { const lg = LEGACY_MONEY.exec(m.account || ''); method = lg ? lg[1].toLowerCase() : m.accountType; accName = lg ? lg[2] : m.account; }
    }
    if (!method) continue;   // not paid (e.g. on credit)
    out.push({ _id: r._id, source: r.sourceType === 'bank' ? 'banktx' : 'journal', sourceId: r.sourceId, date: r.date,
      ledgerAccountName: r.account, description: r.description, vendor: '', reference: r.reference || '', amount: r.debit,
      paymentMethod: method, accountName: accName, chequeNo: method === 'cheque' ? (r.reference || '') : '' });
  }
  return out;
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const { from, to, category, ledgerAccount } = req.query;
    let q = {};
    if (category) q.category = category;
    if (ledgerAccount) q.ledgerAccountName = ledgerAccount;   // the account filter (by name)
    if (from || to) { q.date = {}; if (from) q.date.$gte = new Date(from); if (to) { const d = new Date(to); d.setHours(23,59,59); q.date.$lte = d; } }
    const docs = (await Expense.find(q).sort({ date: -1 })).map(e => ({ ...(e.toObject ? e.toObject() : e), source: 'expense' }));
    const viaOut = category ? [] : await journalExpenses(q.date, ledgerAccount);
    res.json([...docs, ...viaOut].sort((a, b) => new Date(b.date) - new Date(a.date)));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/categories', requireAuth, async (req, res) => {
  try { res.json(await Expense.distinct('category')); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/summary', requireAuth, requireRole('admin','manager'), async (req, res) => {
  try {
    const { from, to } = req.query;
    let q = {};
    if (from || to) { q.date = {}; if (from) q.date.$gte = new Date(from); if (to) { const d = new Date(to); d.setHours(23,59,59); q.date.$lte = d; } }
    const summary = await Expense.aggregate([
      { $match: q },
      { $group: { _id: '$category', total: { $sum: '$amount' }, count: { $sum: 1 } } },
      { $sort: { total: -1 } }
    ]);
    res.json({ categories: summary, total: summary.reduce((s, r) => s + r.total, 0) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/', requireAuth, async (req, res) => {
  try {
    const data = { ...req.body };
    // Keep account IDs only if they are valid non-empty strings
    if (!data.cashAccount || data.cashAccount === '') delete data.cashAccount;
    if (!data.bankAccount  || data.bankAccount  === '') delete data.bankAccount;

    // Resolve account names BEFORE saving
    let sourceAccountName = '';
    if (data.paymentMethod === 'cash' && data.cashAccount) {
      const acc = await CashAccount.findByIdAndUpdate(
        data.cashAccount,
        { $inc: { currentBalance: -Number(data.amount) } },
        { new: true }
      );
      if (!acc) return res.status(404).json({ error: 'Cash account not found' });
      sourceAccountName = acc.name;
      data.cashAccountName = acc.name;
    } else if (data.paymentMethod === 'bank' && data.bankAccount) {
      const acc = await BankAccount.findByIdAndUpdate(
        data.bankAccount,
        { $inc: { currentBalance: -Number(data.amount) } },
        { new: true }
      );
      if (!acc) return res.status(404).json({ error: 'Bank account not found' });
      sourceAccountName = acc.name;
      data.bankAccountName = acc.name;
    } else if (data.paymentMethod === 'bank') {
      return res.status(400).json({ error: 'Select the bank account this was paid from' });
    } else if (data.paymentMethod === 'cash') {
      return res.status(400).json({ error: 'Select the cash account this was paid from' });
    } else if (data.paymentMethod === 'cheque' && !data.chequeNo) {
      return res.status(400).json({ error: 'Enter the cheque number' });
    } else {
      sourceAccountName = data.paymentMethod === 'cheque' ? 'Cheques Payable' : 'Accounts Payable';
    }
    const sourceAccountType = { bank: 'bank', cash: 'cash', cheque: 'cheque' }[data.paymentMethod] || 'payable';

    const expense = new Expense(data);
    await expense.save();

    // Ledger entries
    await Ledger.insertMany([
      { date: data.date, account: data.ledgerAccountName||data.category||'Expenses', accountType: 'expense', debit: Number(data.amount), credit: 0,
        description: data.description, reference: data.reference || '', sourceType: 'expense', sourceId: expense._id,
        narration: data.vendor || '' },
      { date: data.date, account: sourceAccountName, accountType: sourceAccountType,
        debit: 0, credit: Number(data.amount), description: data.description, reference: data.reference || '',
        sourceType: 'expense', sourceId: expense._id }
    ]);

    // A cheque we wrote: it leaves the bank when marked cleared on the Cheques page
    if (data.paymentMethod === 'cheque') {
      await Cheque.create({ chequeNo: data.chequeNo, direction: 'issued', amount: Number(data.amount), date: data.date || new Date(),
        dueDate: data.chequeDate || data.date || new Date(), party: data.vendor || data.description, reference: data.reference || '',
        status: 'pending', postedBy: 'expense', contraAccount: data.ledgerAccountName || data.category || 'Expenses', contraType: 'expense',
        notes: `Expense ${expense._id}` });
    }
    res.status(201).json(expense);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// DELETE an expense paid with "− Out" (a journal entry): both sides go and the till / bank gets the money back
router.delete('/entry/:ledgerId', requireAuth, async (req, res) => {
  try {
    if (!hasPermission(req, 'canDeleteRecords')) return res.status(403).json({ error: noAccess('canDeleteRecords') });
    if (!mongoose.isValidObjectId(req.params.ledgerId)) return res.status(400).json({ error: 'Invalid ID format' });
    const row = await Ledger.findById(req.params.ledgerId);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.sourceType === 'bank') return res.status(400).json({ error: 'This was a bank transaction. Delete it from Banking → Transactions.' });
    await deleteJournal(row._id);
    res.json({ message: 'Deleted, money put back' });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

router.delete('/:id', requireAuth, sw('canDeleteRecords'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const exp = await Expense.findById(req.params.id);
    if (!exp) return res.status(404).json({ error: 'Not found' });
    // Created by bank reconciliation: its ledger rows belong to the statement line,
    // and a reimbursement is money IN, so reversing it here would move the bank the wrong way
    if ((exp.reference || '').startsWith('RECON-'))
      return res.status(400).json({ error: 'This entry was booked from a bank statement line. Undo it from Bank Reconciliation instead.' });
    if (exp.paymentMethod === 'cheque' && exp.chequeNo) {
      const chq = await Cheque.findOne({ notes: `Expense ${exp._id}` });
      if (chq && chq.status !== 'pending')
        return res.status(400).json({ error: `Cheque #${chq.chequeNo} is already ${chq.status}. Cancel or reverse it from Cheques first.` });
      if (chq) await Cheque.findByIdAndDelete(chq._id);
    }
    // Reverse the balance deduction
    if (exp.cashAccount) await CashAccount.findByIdAndUpdate(exp.cashAccount, { $inc: { currentBalance: exp.amount } });
    if (exp.bankAccount)  await BankAccount.findByIdAndUpdate(exp.bankAccount,  { $inc: { currentBalance: exp.amount } });
    await Ledger.deleteMany({ sourceId: exp._id, sourceType: 'expense' });
    await Expense.findByIdAndDelete(req.params.id);
    res.json({ message: 'Deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
