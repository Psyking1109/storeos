// Customer opening balances: what a customer owed us (positive) or we owed them (negative, an
// advance or credit) before they were in StoreOS.
//
// In the books (Accounts Receivable is the customer side, like invoices):
//   opening  +X  Dr Accounts Receivable / Cr Opening Balance Equity   (reversed for −X)
//            rows: sourceType 'customer', sourceId = customer._id, narration 'opening'
//   receipt      Dr the till / bank  / Cr Accounts Receivable          (they paid what they owed)
//   refund       Dr Accounts Receivable / Cr the till / bank           (we paid back their credit)
//            rows: sourceType 'customer', sourceId = the payment's _id, narration 'opening-payment'
//
// Customer.balance (what the Customers list shows) = unpaid invoices + what is left of the opening balance.
const mongoose    = require('mongoose');
const Customer    = require('../models/Customer');
const Ledger      = require('../models/Ledger');
const CashAccount = require('../models/CashAccount');
const BankAccount = require('../models/BankAccount');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
function fail(msg) { const e = new Error(msg); e.status = 400; throw e; }

// (a payment by a cheque that bounced no longer counts)
const paidTotal = c => r2((c.openingPayments || []).filter(p => !p.bounced).reduce((s, p) => s + (p.amount || 0), 0));
// What is still open of the opening balance, with its sign (+ they owe us, − we owe them)
function openingDue(c) {
  const ob = r2(c.openingBalance), paid = paidTotal(c);
  return ob >= 0 ? r2(ob - paid) : r2(ob + paid);
}

// Read and check an amount typed in a form ('' / null → 0)
function parseOpening(v) {
  if (v === '' || v === null || v === undefined) return 0;
  const x = Number(v);
  if (!Number.isFinite(x)) fail('Opening balance must be a number');
  return r2(x);
}
function parseDate(v, fallback) {
  if (!v) return fallback;
  const d = new Date(v);
  if (isNaN(d)) fail('Opening balance date is not a valid date');
  return d;
}

async function postOpening(c) {
  await Ledger.deleteMany({ sourceType: 'customer', sourceId: c._id, narration: 'opening' });
  const ob = r2(c.openingBalance);
  if (!ob) return;
  const base = { date: c.openingBalanceDate || c.createdAt || new Date(), description: `Opening balance — ${c.name}`,
    reference: '', sourceType: 'customer', sourceId: c._id, narration: 'opening' };
  await Ledger.insertMany([
    { ...base, account: 'Accounts Receivable', accountType: 'receivable', debit: ob > 0 ? ob : 0, credit: ob < 0 ? -ob : 0 },
    { ...base, account: 'Opening Balance Equity', accountType: 'equity', debit: ob < 0 ? -ob : 0, credit: ob > 0 ? ob : 0 },
  ]);
}

// Check a new opening balance against what has already been received / paid on it
function checkOpening(c, ob) {
  const paid = paidTotal(c);
  if (paid <= 0) return;
  const old = r2(c.openingBalance);
  if (ob === 0 || Math.sign(ob) !== Math.sign(old))
    fail(`${(c.openingPayments || []).length} payment(s) of ${paid.toFixed(2)} are recorded against this opening balance. Delete them first to change it to this amount.`);
  if (Math.abs(ob) < paid - 0.004)
    fail(`${paid.toFixed(2)} has already been ${old > 0 ? 'received' : 'paid back'} on this opening balance, so it can't be less than that.`);
}

// Set (or change) a customer's opening balance and its date. `c` is the saved customer document.
async function setOpening(c, value, dateValue) {
  const ob = parseOpening(value);
  const date = parseDate(dateValue, c.openingBalanceDate || c.createdAt || new Date());
  checkOpening(c, ob);
  const old = r2(c.openingBalance);
  const delta = r2(ob - old);
  // Nothing changed (or still no opening balance at all): leave the books alone
  const sameDate = !!c.openingBalanceDate && +new Date(c.openingBalanceDate) === +date;
  if (!delta && (ob === 0 || sameDate)) return c;
  const updated = await Customer.findByIdAndUpdate(c._id,
    { $set: { openingBalance: ob, openingBalanceDate: date }, $inc: { balance: delta } }, { new: true });
  await postOpening(updated);
  return updated;
}

// Receive money on a positive opening balance, or pay back a negative one
async function addPayment(customerId, body) {
  if (!mongoose.isValidObjectId(customerId)) fail('Invalid ID format');
  const c = await Customer.findById(customerId);
  if (!c) { const e = new Error('Not found'); e.status = 404; throw e; }
  const due = openingDue(c);
  if (!due) fail('Nothing is left open on this customer\'s opening balance');
  const amount = r2(body.amount);
  if (!(amount > 0)) fail('Amount must be greater than 0');
  if (amount > Math.abs(due) + 0.004) fail(`Only ${Math.abs(due).toFixed(2)} is left open on the opening balance`);
  const date = parseDate(body.date, new Date());
  const mode = body.paymentMode === 'bank' ? 'bank' : body.paymentMode === 'cash' ? 'cash' : fail('Choose cash or bank');
  const Model = mode === 'cash' ? CashAccount : BankAccount;
  const accId = mode === 'cash' ? body.cashAccount : body.bankAccount;
  const acc = mongoose.isValidObjectId(accId) ? await Model.findById(accId) : null;
  if (!acc) fail(`Select the ${mode} account`);

  const moneyIn = due > 0;   // they pay us; otherwise we pay them back
  // A customer receipt passes the id it will remember (utils/customerReceipts.js)
  const payment = { _id: body.paymentId || new mongoose.Types.ObjectId(), date, amount, paymentMode: mode,
    cashAccount: mode === 'cash' ? acc._id : undefined, bankAccount: mode === 'bank' ? acc._id : undefined,
    accountName: acc.name, reference: String(body.reference || '').trim(), note: String(body.note || '').trim() };
  const updated = await Customer.findByIdAndUpdate(c._id,
    { $push: { openingPayments: payment }, $inc: { balance: moneyIn ? -amount : amount } }, { new: true });
  await Model.updateOne({ _id: acc._id }, { $inc: { currentBalance: moneyIn ? amount : -amount } });
  const base = { date, description: `${moneyIn ? 'Opening balance received' : 'Opening credit paid back'} — ${c.name}`,
    reference: payment.reference, sourceType: 'customer', sourceId: payment._id, narration: 'opening-payment' };
  const money = { account: acc.name, accountType: mode };
  const ar = { account: 'Accounts Receivable', accountType: 'receivable' };
  await Ledger.insertMany([
    { ...base, ...(moneyIn ? money : ar), debit: amount, credit: 0 },
    { ...base, ...(moneyIn ? ar : money), debit: 0, credit: amount },
  ]);
  return updated;
}

// Undo one of those payments: the till / bank, the customer's balance and the ledger all go back
// A payment made by a customer receipt is undone with that receipt (opts.fromReceipt), not on its own
async function deletePayment(customerId, paymentId, opts = {}) {
  if (!mongoose.isValidObjectId(customerId) || !mongoose.isValidObjectId(paymentId)) fail('Invalid ID format');
  const c = await Customer.findById(customerId);
  if (!c) { const e = new Error('Not found'); e.status = 404; throw e; }
  const p = (c.openingPayments || []).find(x => String(x._id) === String(paymentId));
  if (!p) { const e = new Error('Payment not found'); e.status = 404; throw e; }
  if (/^receipt:/.test(p.note || '') && !opts.fromReceipt)
    fail(`This was part of receipt ${p.reference || ''}. Undo that receipt from the customer's Payment history instead.`);
  // Paid from advance credit (utils/customerReceipts.js): no money and no balance moved, nothing posted
  if (p.paymentMode === 'advance')
    return Customer.findByIdAndUpdate(c._id, { $pull: { openingPayments: { _id: p._id } } }, { new: true });
  // Which way the money went is in its ledger rows (the opening balance's sign may differ by now)
  const rows = await Ledger.find({ sourceType: 'customer', sourceId: p._id });
  const moneyRow = rows.find(r => r.accountType === 'cash' || r.accountType === 'bank');
  const moneyIn = moneyRow ? moneyRow.debit > 0 : r2(c.openingBalance) > 0;
  const Model = p.paymentMode === 'cash' ? CashAccount : BankAccount;
  const accId = p.paymentMode === 'cash' ? p.cashAccount : p.bankAccount;
  const acc = (accId && await Model.findById(accId)) || (p.accountName && await Model.findOne({ name: p.accountName }));
  if (acc) await Model.updateOne({ _id: acc._id }, { $inc: { currentBalance: moneyIn ? -p.amount : p.amount } });
  await Ledger.deleteMany({ sourceType: 'customer', sourceId: p._id });
  return Customer.findByIdAndUpdate(c._id,
    { $pull: { openingPayments: { _id: p._id } }, $inc: { balance: moneyIn ? p.amount : -p.amount } }, { new: true });
}

// What the customer screens need: the saved fields plus what is still open
function withOpening(c) {
  const o = c.toObject ? c.toObject() : { ...c };
  o.openingBalance = r2(o.openingBalance);
  o.openingDue = openingDue(o);
  o.advance = r2(o.advance);
  o.held = r2(o.held);
  return o;
}

module.exports = { setOpening, addPayment, deletePayment, openingDue, withOpening, parseOpening, parseDate, checkOpening };
