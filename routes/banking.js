const router = require('express').Router();
const { requireAuth, hasPermission, noAccess } = require('../middleware/auth');
const mongoose = require('mongoose');
const BankAccount = require('../models/BankAccount');
const BankTx = require('../models/BankTx');
const CashEntry = require('../models/CashEntry');
const Ledger = require('../models/Ledger');
const CashAccount = require('../models/CashAccount');
const LedgerAccount = require('../models/LedgerAccount');
const Cheque = require('../models/Cheque');
const CustomerReceipt = require('../models/CustomerReceipt');
const BankStatementLine = require('../models/BankStatementLine');
const escapeRegex = require('../utils/escapeRegex');
const { postJournal, deleteJournal } = require('../utils/journal');
const { requireSwitch: sw } = require('../middleware/auth');

// ── BANK ACCOUNTS ──────────────────────────────────────────────

// Opening balance: Dr Bank / Cr Opening Balance Equity (reversed for an overdraft)
async function postOpening(acc) {
  const ob = Number(acc.openingBalance) || 0;
  if (!ob) return;
  const base = { date: acc.createdAt || new Date(), description: `Opening balance — ${acc.name}`, reference: '',
    sourceType: 'bank', sourceId: acc._id, narration: 'opening' };
  await Ledger.insertMany([
    { ...base, account: acc.name, accountType: 'bank', debit: ob > 0 ? ob : 0, credit: ob < 0 ? -ob : 0 },
    { ...base, account: 'Opening Balance Equity', accountType: 'equity', debit: ob < 0 ? -ob : 0, credit: ob > 0 ? ob : 0 },
  ]);
}

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const OPENING_ROWS = acc => ({ sourceType: 'bank', sourceId: acc._id, narration: { $in: ['opening', ''] }, description: /^Opening balance/ });
// Fields worked out on the server: never taken from a form
const COMPUTED = ['_id', 'currentBalance', 'availableBalance', 'overdraftUsed', 'unclearedCheques', 'heldFunds', 'active', 'createdAt', 'updatedAt'];

function badRequest(msg) { const e = new Error(msg); e.status = 400; return e; }
// '' / null / undefined → undefined (not given); anything else must be a number
function optNumber(v, label) {
  if (v === '' || v === null || v === undefined) return undefined;
  const x = Number(v);
  if (!Number.isFinite(x)) throw badRequest(`${label} must be a number`);
  return r2(x);
}
function checkOverdraft(v) {
  const x = optNumber(v, 'Overdraft approved');
  if (x !== undefined && x < 0) throw badRequest('Overdraft approved can\'t be negative');
  return x;
}
function checkHolds(v) {
  const x = optNumber(v, 'Total holds');
  if (x !== undefined && x < 0) throw badRequest('Total holds can\'t be negative');
  return x;
}
// The ledger finds bank accounts by name, so two accounts may never share one (closed ones included)
async function checkName(name, exceptId) {
  const clean = String(name || '').trim();
  if (!clean) throw badRequest('Account name is required');
  const rx = new RegExp('^' + escapeRegex(clean) + '$', 'i');
  const other = await BankAccount.findOne({ name: rx, ...(exceptId ? { _id: { $ne: exceptId } } : {}) });
  if (other) throw badRequest(`There is already a bank account called "${other.name}"${other.active ? '' : ' (closed)'}. Choose another name.`);
}

// Received cheques deposited to each account and not cleared yet (unrealized): in the current balance, not available
async function unclearedByAccount(ids) {
  const rows = await Cheque.aggregate([
    { $match: { direction: 'received', status: 'deposited', account: { $in: ids } } },
    { $group: { _id: '$account', total: { $sum: '$amount' } } },
  ]);
  return new Map(rows.map(r => [String(r._id), r.total]));
}
// The bank's own figures: available = current + overdraft approved − holds − unrealized cheques.
// A negative current balance is overdraft used; a negative available means over the overdraft limit.
function withAvailability(acc, uncleared) {
  const o = acc.toObject ? acc.toObject() : { ...acc };
  delete o.heldFunds;   // left by an earlier version that worked available out differently
  o.currentBalance = r2(o.currentBalance);
  o.overdraftLimit = r2(o.overdraftLimit);
  o.holds = r2(o.holds);
  o.unclearedCheques = r2(uncleared.get(String(o._id)) || 0);
  o.overdraftUsed = o.currentBalance < 0 ? r2(-o.currentBalance) : 0;
  o.availableBalance = r2(o.currentBalance + o.overdraftLimit - o.holds - o.unclearedCheques);
  return o;
}
async function present(acc) { return withAvailability(acc, await unclearedByAccount([acc._id])); }

router.get('/accounts', async (req, res) => {
  try {
    const accounts = await BankAccount.find({ active: true }).sort({ name: 1 });
    const uncleared = await unclearedByAccount(accounts.map(a => a._id));
    res.json(accounts.map(a => withAvailability(a, uncleared)));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// body: the account's details, openingBalance (the current balance at the start, negative if overdrawn),
// overdraftLimit (overdraft approved) and holds (total holds the bank shows)
router.post('/accounts', async (req, res) => {
  try {
    const body = { ...req.body };
    const opening = optNumber(body.openingBalance, 'Opening current balance') || 0;
    const overdraft = checkOverdraft(body.overdraftLimit);
    const holds = checkHolds(body.holds);
    for (const k of COMPUTED) delete body[k];
    await checkName(body.name);
    const acc = new BankAccount({ ...body, name: String(body.name).trim(), openingBalance: opening, overdraftLimit: overdraft || 0, holds: holds || 0 });
    acc.currentBalance = opening;
    await acc.save();
    await postOpening(acc);
    res.status(201).json(await present(acc));
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

// body may change the details, overdraftLimit and holds; the current balance moves only through transactions
router.put('/accounts/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const acc = await BankAccount.findById(req.params.id);
    if (!acc) return res.status(404).json({ error: 'Not found' });
    const body = { ...req.body };
    // Check everything before anything is saved
    const overdraft = checkOverdraft(body.overdraftLimit);
    const holds = checkHolds(body.holds);
    const newOpeningIn = optNumber(body.openingBalance, 'Opening balance');
    if (body.name !== undefined && String(body.name).trim() !== acc.name) await checkName(body.name, acc._id);
    for (const k of COMPUTED) delete body[k];
    delete body.openingBalance; delete body.overdraftLimit; delete body.holds;
    if (body.name !== undefined) body.name = String(body.name).trim();

    const oldName = acc.name, oldOpening = r2(acc.openingBalance);
    if (newOpeningIn !== undefined && Math.abs(newOpeningIn - oldOpening) > 0.004 && !hasPermission(req, 'editOpeningBalances'))
      return res.status(403).json({ error: noAccess('editOpeningBalances') });
    Object.assign(acc, body);
    if (overdraft !== undefined) acc.overdraftLimit = overdraft;
    if (holds !== undefined) acc.holds = holds;
    const newOpening = newOpeningIn === undefined ? oldOpening : newOpeningIn;
    acc.openingBalance = newOpening;
    if (newOpening !== oldOpening) acc.currentBalance = r2(acc.currentBalance + newOpening - oldOpening);
    await acc.save();
    // The ledger identifies bank accounts by name: keep their history attached
    if (acc.name !== oldName)
      await Ledger.updateMany({ account: oldName, accountType: 'bank' }, { $set: { account: acc.name } });
    if (newOpening !== oldOpening) {
      await Ledger.deleteMany(OPENING_ROWS(acc));
      await postOpening(acc);
    }
    res.json(await present(acc));
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

// Delete an account. Never used (nothing but its opening balance): removed, with its opening entry.
// Used: closed (hidden, history kept for the books) once its balance is zero and no cheque is still open on it.
router.delete('/accounts/:id', sw('deleteMasterData'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const acc = await BankAccount.findById(req.params.id);
    if (!acc) return res.status(404).json({ error: 'Not found' });
    const used = await Ledger.exists({ account: acc.name, accountType: 'bank', $nor: [OPENING_ROWS(acc)] })
      || await BankTx.exists({ $or: [{ account: acc._id }, { toAccount: acc._id }] })
      || await Cheque.exists({ account: acc._id })
      || await BankStatementLine.exists({ bankAccount: acc._id });
    if (!used) {
      await Ledger.deleteMany(OPENING_ROWS(acc));
      await BankAccount.deleteOne({ _id: acc._id });
      return res.json({ message: 'Bank account deleted', deleted: true });
    }
    const open = await Cheque.findOne({ account: acc._id, status: { $in: ['pending', 'deposited'] } });
    if (open) return res.status(400).json({ error: `Cheque #${open.chequeNo} on this account is still ${open.status}. Clear, bounce or cancel it first.` });
    if (Math.abs(r2(acc.currentBalance)) >= 0.01)
      return res.status(400).json({ error: `This account has transactions and a balance of ${r2(acc.currentBalance).toFixed(2)}. Move the balance out (a transfer or withdrawal) so it is 0.00, then delete it. Its history stays in the books.` });
    acc.active = false;
    await acc.save();
    res.json({ message: 'Bank account closed — its history stays in the books', deleted: false });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST money in / out of a bank account for any other reason: a loan paid in, owner's money, bank
// charges, a payment for something else… body: { direction: 'in' | 'out', amount, date, ledgerAccount
// (Chart of Accounts id), description, reference }. Posted as a journal (utils/journal.js): the bank
// balance, the books and the bank's statement all follow.
router.post('/accounts/:id/entry', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const acc = await BankAccount.findById(req.params.id);
    if (!acc) return res.status(404).json({ error: 'Bank account not found' });
    const { direction, amount, date, ledgerAccount, description, reference } = req.body;
    if (!['in', 'out'].includes(direction)) return res.status(400).json({ error: 'Choose money in or money out' });
    if (!ledgerAccount) return res.status(400).json({ error: direction === 'in' ? 'Choose where the money is from' : 'Choose what the money was for' });
    const bank = { bankAccount: acc._id }, other = { ledgerAccount };
    const rows = await postJournal({ amount, date, reference, description: String(description || '').trim(),
      debit: direction === 'in' ? bank : other, credit: direction === 'in' ? other : bank });
    res.status(201).json({ rows });
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

// DELETE a money in / out entry from a bank's statement: both sides go and the bank balance is put back
router.delete('/entries/:entryId', async (req, res) => {
  try {
    if (!hasPermission(req, 'canDeleteRecords')) return res.status(403).json({ error: noAccess('canDeleteRecords') });
    if (!mongoose.isValidObjectId(req.params.entryId)) return res.status(400).json({ error: 'Invalid ID' });
    const entry = await Ledger.findById(req.params.entryId);
    if (!entry) return res.status(404).json({ error: 'Entry not found' });
    if (entry.sourceType !== 'journal' || entry.accountType !== 'bank')
      return res.status(400).json({ error: 'Only money in / out entries can be deleted here' });
    await deleteJournal(req.params.entryId);
    res.json({ message: 'Deleted' });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// ── TRANSACTIONS ────────────────────────────────────────────────

router.get('/transactions', async (req, res) => {
  try {
    const { account, from, to, type, cleared } = req.query;
    let query = {};
    if (account) query.account = account;
    if (type) query.type = type;
    if (cleared !== undefined && cleared !== '') query.cleared = cleared === 'true';
    if (from || to) {
      query.date = {};
      if (from) query.date.$gte = new Date(from);
      if (to) { const d = new Date(to); d.setHours(23,59,59); query.date.$lte = d; }
    }
    const txs = await BankTx.find(query)
      .populate('account', 'name')
      .populate('toAccount', 'name')
      .sort({ date: -1, createdAt: -1 });
    res.json(txs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/transactions', async (req, res) => {
  try {
    const data = { ...req.body };
    const amount = Number(data.amount);
    if (!(amount > 0)) return res.status(400).json({ error: 'Amount must be greater than 0' });
    if (!['deposit', 'withdrawal', 'transfer'].includes(data.type)) return res.status(400).json({ error: 'Choose deposit, withdrawal or transfer' });
    if (!data.description) return res.status(400).json({ error: 'Description required' });
    // Check every account BEFORE anything is written
    const acc = mongoose.isValidObjectId(data.account) ? await BankAccount.findById(data.account) : null;
    if (!acc) return res.status(400).json({ error: 'Select the bank account' });

    let toAcc = null, cashAcc = null, contra = null;
    if (data.type === 'transfer') {
      toAcc = mongoose.isValidObjectId(data.toAccount) ? await BankAccount.findById(data.toAccount) : null;
      if (!toAcc) return res.status(400).json({ error: 'Select the destination bank account' });
      if (String(toAcc._id) === String(acc._id)) return res.status(400).json({ error: 'Choose two different accounts' });
    } else if (data.cashAccount) {
      cashAcc = mongoose.isValidObjectId(data.cashAccount) ? await CashAccount.findById(data.cashAccount) : null;
      if (!cashAcc) return res.status(400).json({ error: 'Cash account not found' });
    } else if (data.contraAccount) {
      const la = await LedgerAccount.findOne({ name: data.contraAccount });
      contra = { account: data.contraAccount, accountType: la ? la.type : (data.type === 'deposit' ? 'income' : 'expense') };
    } else {
      return res.status(400).json({ error: data.type === 'deposit'
        ? 'Choose where the money came from (a cash account or a ledger account)'
        : 'Choose where the money went (a cash account or a ledger account)' });
    }

    const tx = new BankTx({ ...data, amount, accountName: acc.name, toAccountName: toAcc ? toAcc.name : '',
      cashAccount: cashAcc ? cashAcc._id : undefined, cashAccountName: cashAcc ? cashAcc.name : '',
      contraAccount: contra ? contra.account : '' });
    await tx.save();
    const base = { date: data.date || new Date(), description: data.description, reference: data.reference || '', sourceType: 'bank', sourceId: tx._id };
    const other = cashAcc ? { account: cashAcc.name, accountType: 'cash' } : contra;

    if (data.type === 'deposit') {
      await BankAccount.findByIdAndUpdate(acc._id, { $inc: { currentBalance: amount } });
      if (cashAcc) {
        await CashAccount.findByIdAndUpdate(cashAcc._id, { $inc: { currentBalance: -amount } });
        await CashEntry.create({ date: base.date, type: 'out', category: 'Bank Deposit', description: `Cash deposited to ${acc.name}`,
          reference: data.reference || tx._id.toString(), amount, paymentMode: 'cash', cashAccount: cashAcc._id, cashAccountName: cashAcc.name, notes: `banktx:${tx._id}` });
      }
      await Ledger.insertMany([
        { ...base, account: acc.name, accountType: 'bank', debit: amount, credit: 0 },
        { ...base, ...other, debit: 0, credit: amount },
      ]);
    } else if (data.type === 'withdrawal') {
      await BankAccount.findByIdAndUpdate(acc._id, { $inc: { currentBalance: -amount } });
      if (cashAcc) {
        await CashAccount.findByIdAndUpdate(cashAcc._id, { $inc: { currentBalance: amount } });
        await CashEntry.create({ date: base.date, type: 'in', category: 'Bank Withdrawal', description: `Cash withdrawn from ${acc.name}`,
          reference: data.reference || tx._id.toString(), amount, paymentMode: 'bank', cashAccount: cashAcc._id, cashAccountName: cashAcc.name, notes: `banktx:${tx._id}` });
      }
      await Ledger.insertMany([
        { ...base, ...other, debit: amount, credit: 0 },
        { ...base, account: acc.name, accountType: 'bank', debit: 0, credit: amount },
      ]);
    } else {
      await BankAccount.findByIdAndUpdate(acc._id,   { $inc: { currentBalance: -amount } });
      await BankAccount.findByIdAndUpdate(toAcc._id, { $inc: { currentBalance:  amount } });
      await Ledger.insertMany([
        { ...base, account: toAcc.name, accountType: 'bank', debit: amount, credit: 0, description: `Transfer from ${acc.name}: ${data.description}` },
        { ...base, account: acc.name,   accountType: 'bank', debit: 0, credit: amount, description: `Transfer to ${toAcc.name}: ${data.description}` },
      ]);
    }

    res.status(201).json(tx);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.delete('/transactions/:id', sw('canDeleteRecords'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const tx = await BankTx.findById(req.params.id);
    if (!tx) return res.status(404).json({ error: 'Not found' });
    if (tx.source === 'cheque' || (tx.chequeNo && !(await Ledger.exists({ sourceId: tx._id }))))
      return res.status(400).json({ error: 'This was posted by a cheque. Reverse it from the Cheques page (bounce/cancel) instead.' });
    const linkedPO = await require('../models/Purchase').findOne({ 'paymentStages.linked.rows.sourceId': tx._id }).select('purchaseNo');
    if (linkedPO) return res.status(400).json({ error: `This payment is linked to ${linkedPO.purchaseNo}. Undo the link there first (Purchases → ${linkedPO.purchaseNo} → What happened).` });
    if (tx.cashAccount) {
      if (tx.type === 'deposit')    await CashAccount.findByIdAndUpdate(tx.cashAccount, { $inc: { currentBalance:  tx.amount } });
      if (tx.type === 'withdrawal') await CashAccount.findByIdAndUpdate(tx.cashAccount, { $inc: { currentBalance: -tx.amount } });
      // ...and its line in the till's cash book (older ones aren't tagged: match them by their details)
      const tagged = await CashEntry.findOneAndDelete({ notes: `banktx:${tx._id}` });
      if (!tagged) await CashEntry.findOneAndDelete({ cashAccount: tx.cashAccount, amount: tx.amount, date: tx.date,
        category: tx.type === 'deposit' ? 'Bank Deposit' : 'Bank Withdrawal', reference: tx.reference || tx._id.toString() });
    }
    // Reverse balance
    if (tx.type === 'deposit')    await BankAccount.findByIdAndUpdate(tx.account, { $inc: { currentBalance: -tx.amount } });
    if (tx.type === 'withdrawal') await BankAccount.findByIdAndUpdate(tx.account, { $inc: { currentBalance:  tx.amount } });
    if (tx.type === 'transfer') {
      await BankAccount.findByIdAndUpdate(tx.account,   { $inc: { currentBalance:  tx.amount } });
      await BankAccount.findByIdAndUpdate(tx.toAccount, { $inc: { currentBalance: -tx.amount } });
    }
    await Ledger.deleteMany({ sourceId: tx._id });
    await BankTx.findByIdAndDelete(req.params.id);
    res.json({ message: 'Deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── STATEMENT per account ────────────────────────────────────────

// Statement as the books see it: every ledger row on this bank account.
// Debit = money in, Credit = money out (the bank's own statement uses the opposite words).
router.get('/accounts/:id/statement', async (req, res) => {
  try {
    const { from, to } = req.query;
    const acc = await BankAccount.findById(req.params.id);
    if (!acc) return res.status(404).json({ error: 'Not found' });
    const q = { account: acc.name, accountType: 'bank' };
    let opening = 0;
    if (from) {
      const before = await Ledger.aggregate([
        { $match: { ...q, date: { $lt: new Date(from) } } },
        { $group: { _id: null, dr: { $sum: '$debit' }, cr: { $sum: '$credit' } } },
      ]);
      opening = before.length ? before[0].dr - before[0].cr : 0;
    }
    if (from || to) {
      q.date = {};
      if (from) q.date.$gte = new Date(from);
      if (to) { const d = new Date(to); d.setHours(23,59,59); q.date.$lte = d; }
    }
    const entries = await Ledger.find(q).sort({ date: 1, createdAt: 1 }).lean();
    // One line per real money movement, as the bank's own statement shows it. A movement split over several
    // things (a bill and money held / kept as advance from the same transfer, a receipt over several bills, one
    // transfer paying several POs) is one line; its parts open under it. Separate transfers are never added
    // together, even for the same bill on the same day.
    //   moneyId    every part of one movement carries it (payments saved from now on)
    //   receipt    a customer receipt is one movement (each part of a split payment is its own receipt)
    //   older rows a bill's held / advance extra joins the bill payment saved with it (same bill, same save);
    //              one supplier transfer over several POs: saved together (same description, within 3 s)
    const at = e => new Date(e.createdAt || e.date).getTime();
    const isOverpayAdv = e => e.sourceType === 'receipt' && /^Overpayment on /.test(e.description || '');
    // A receipt's opening-balance part is saved under the receipt's number (utils/customerOpening.js): same receipt
    const openRefs = [...new Set(entries.filter(e => e.sourceType === 'customer' && e.narration === 'opening-payment' && e.reference).map(e => e.reference))];
    const rcByNo = new Map(openRefs.length ? (await CustomerReceipt.find({ receiptNo: { $in: openRefs } }).select('receiptNo').lean()).map(r => [r.receiptNo, String(r._id)]) : []);
    const groupKey = e => {
      const nar = e.narration || '', dir = (e.debit || 0) > 0 ? 'in' : 'out';
      if (e.moneyId) return dir + '|m:' + e.moneyId;
      if (e.sourceType === 'customer' && nar === 'opening-payment' && rcByNo.has(e.reference)) return dir + '|rc:' + rcByNo.get(e.reference);
      if (e.sourceType === 'invoice' && /^receipt:/.test(nar)) return dir + '|rc:' + nar.slice(8);
      if (e.sourceType === 'receipt' && !isOverpayAdv(e)) return dir + '|rc:' + e.sourceId;
      if (e.sourceType === 'purchase' && /^stage:/.test(nar) && e.createdAt)
        return dir + '|po:' + String(e.description || '').replace(/^Payment \S+/, '') + ':' + Math.floor(at(e) / 3000);
      return null;
    };
    const isBillPay = e => e.sourceType === 'invoice' && !e.narration && !e.moneyId && (e.debit || 0) > 0;
    const isExtra = e => !e.moneyId && (e.debit || 0) > 0 && ((e.sourceType === 'held' && e.narration === 'held') || isOverpayAdv(e));
    const part = e => ({ _id: e._id, date: e.date, description: e.description, reference: e.reference, sourceType: e.sourceType, debit: e.debit || 0, credit: e.credit || 0 });
    const lines = [], byKey = new Map(), lastPay = new Map();
    const join = (g, e) => { g.parts.push(part(e)); g.debit += e.debit || 0; g.credit += e.credit || 0; };
    for (const e of entries) {
      const k = groupKey(e);
      if (k && byKey.has(k)) { join(byKey.get(k), e); continue; }
      if (isExtra(e)) {   // older rows: the extra paid with a bill came in with that bill's payment
        const lp = lastPay.get(e.reference);
        if (lp && Math.abs(at(e) - lp.t) <= 10000) { join(lp.line, e); continue; }
      }
      const line = { ...part(e), parts: [part(e)] };
      if (k) byKey.set(k, line);
      if (isBillPay(e)) lastPay.set(e.reference, { line, t: at(e) });
      lines.push(line);
    }
    let bal = opening;
    const rows = lines.map(l => {
      if (l.parts.length > 1) {
        const refs = [...new Set(l.parts.map(x => x.sourceType === 'customer' ? 'opening balance' : x.reference).filter(Boolean))];
        l.description = `${l.debit > 0 ? 'Received' : 'Paid'} — ${refs.join(', ') || l.parts[0].description} (${l.parts.length} parts)`;
        l.reference = refs.join(', '); l.grouped = true;
      } else delete l.parts;
      l.debit = Math.round(l.debit * 100) / 100; l.credit = Math.round(l.credit * 100) / 100;
      bal += l.debit - l.credit;
      return { ...l, runningBalance: bal };
    });
    res.json({ account: acc, opening, rows, closing: bal, bookBalance: acc.currentBalance });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/accounts/:id/adjust', requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID' });
    const amt = Number(req.body.amount) || 0;
    if (!amt) return res.status(400).json({ error: 'Adjustment amount required' });
    const acc = await BankAccount.findByIdAndUpdate(req.params.id, { $inc: { currentBalance: amt } }, { new: true });
    if (!acc) return res.status(404).json({ error: 'Account not found' });
    // Keep the books in step with the balance: the difference goes to Bank Adjustments
    const base = { date: new Date(), description: req.body.description || `Balance adjustment — ${acc.name}`, reference: '', sourceType: 'adjustment', sourceId: acc._id };
    await Ledger.insertMany([
      { ...base, account: acc.name, accountType: 'bank', debit: amt > 0 ? amt : 0, credit: amt < 0 ? -amt : 0 },
      { ...base, account: 'Bank Adjustments', accountType: 'expense', debit: amt < 0 ? -amt : 0, credit: amt > 0 ? amt : 0 },
    ]);
    res.json(acc);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
