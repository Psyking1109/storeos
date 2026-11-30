// Customer payments spread over several bills, and refunds (Customers → Payment).
//
// Every part is posted exactly as the older one-invoice payment was, so statements, the Daily Report,
// till statements and invoice screens treat it the same way:
//   payment on an invoice   Dr the till / bank / Cr Accounts Receivable   sourceType 'invoice', sourceId the invoice
//   refund on an invoice    Dr Accounts Receivable / Cr the till / bank   (the invoice was over-settled by a return)
//   opening balance         via utils/customerOpening.js (sourceType 'customer')
//   change given back       Dr the account it came into / Cr the account it went out of
//                           sourceType 'receipt', sourceId the receipt — never touches the customer
// Invoice rows carry narration 'receipt:<id>' so the receipt can be undone exactly.
const mongoose        = require('mongoose');
const Customer        = require('../models/Customer');
const CustomerReceipt = require('../models/CustomerReceipt');
const Invoice         = require('../models/Invoice');
const Ledger          = require('../models/Ledger');
const CashAccount     = require('../models/CashAccount');
const BankAccount     = require('../models/BankAccount');
const Counter         = require('../models/Counter');
const { addPayment, deletePayment, openingDue } = require('./customerOpening');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.004;
function fail(msg, status = 400) { const e = new Error(msg); e.status = status; throw e; }
const MODEL = { cash: CashAccount, bank: BankAccount };

async function loadCustomer(id) {
  if (!mongoose.isValidObjectId(id)) fail('Invalid ID format');
  const c = await Customer.findById(id);
  if (!c) fail('Customer not found', 404);
  return c;
}

// { paymentMode, cashAccount, bankAccount } → the account document (checked)
async function moneyAccount(src, what) {
  const mode = src && src.paymentMode;
  if (mode !== 'cash' && mode !== 'bank') fail(`Choose cash or bank for ${what}`);
  const id = mode === 'cash' ? src.cashAccount : src.bankAccount;
  const acc = mongoose.isValidObjectId(id) ? await MODEL[mode].findById(id) : null;
  if (!acc) fail(`Select the ${mode} account for ${what}`);
  return { mode, acc };
}
const moneyFields = ({ mode, acc }) => ({ paymentMode: mode, cashAccount: mode === 'cash' ? acc._id : undefined,
  bankAccount: mode === 'bank' ? acc._id : undefined, accountName: acc.name });

function parseDate(v) {
  if (!v) return new Date();
  const d = new Date(v);
  if (isNaN(d)) fail('Date is not valid');
  return d;
}

// Bills still owed (positive) and credit the customer has (negative), oldest first
async function openItems(customerId) {
  const c = await loadCustomer(customerId);
  const invs = await Invoice.find({ customer: c._id, type: 'invoice' }).sort({ date: 1, createdAt: 1 })
    .select('invoiceNo date dueDate total paid credited balance').lean();
  const row = i => ({ _id: i._id, invoiceNo: i.invoiceNo, date: i.date, dueDate: i.dueDate, total: r2(i.total),
    paid: r2(i.paid), credited: r2(i.credited), balance: r2(i.balance) });
  const due = openingDue(c);
  return {
    customer: { _id: c._id, name: c.name, balance: r2(c.balance) },
    openingDue: due,
    openingDate: c.openingBalanceDate || c.createdAt,
    owed: invs.filter(i => i.balance > EPS).map(row),
    credits: invs.filter(i => i.balance < -EPS).map(row),
  };
}

// Check the bills picked: [{ invoice: id } | { opening: true }, amount]. `side` +1 = they owe (payment), −1 = credit (refund)
async function checkAllocations(c, list, side) {
  if (!Array.isArray(list) || !list.length) fail(side > 0 ? 'Pick at least one bill to pay' : 'Pick at least one credit to refund');
  const seen = new Set(), out = [];
  for (const a of list) {
    const amount = r2(a && a.amount);
    if (!(amount > 0)) continue;   // an untouched row
    if (a.opening) {
      if (seen.has('opening')) fail('The opening balance is listed twice');
      seen.add('opening');
      const due = openingDue(c) * side;
      if (!(due > EPS)) fail(side > 0 ? 'Nothing is owed on the opening balance' : 'There is no opening credit to refund');
      if (amount > due + EPS) fail(`Only ${due.toFixed(2)} is open on the opening balance`);
      out.push({ kind: 'opening', amount });
      continue;
    }
    if (!mongoose.isValidObjectId(a.invoice)) fail('Invalid invoice');
    if (seen.has(String(a.invoice))) fail('A bill is listed twice');
    seen.add(String(a.invoice));
    const inv = await Invoice.findById(a.invoice);
    if (!inv || inv.type !== 'invoice' || String(inv.customer) !== String(c._id)) fail('That bill is not one of this customer\'s invoices');
    const open = r2(inv.balance) * side;
    if (!(open > EPS)) fail(side > 0 ? `${inv.invoiceNo} has nothing left to pay` : `${inv.invoiceNo} has no credit to refund`);
    if (amount > open + EPS) fail(`Only ${open.toFixed(2)} is ${side > 0 ? 'left to pay on' : 'credit on'} ${inv.invoiceNo}`);
    out.push({ kind: 'invoice', invoice: inv._id, invoiceNo: inv.invoiceNo, amount });
  }
  if (!out.length) fail(side > 0 ? 'Enter how much goes to each bill' : 'Enter how much to refund');
  return out;
}

// Post one invoice part: payment (side +1, money in) or refund (side −1, money out)
async function postInvoicePart(rc, part, money, side, date) {
  const inv = await Invoice.findById(part.invoice);
  inv.paid = r2((inv.paid || 0) + side * part.amount);
  await inv.save();   // pre-save recomputes balance / status
  await Customer.updateOne({ _id: rc.customer }, { $inc: { balance: -side * part.amount } });
  await MODEL[money.mode].updateOne({ _id: money.acc._id }, { $inc: { currentBalance: side * part.amount } });
  const base = { date, reference: inv.invoiceNo, sourceType: 'invoice', sourceId: inv._id, narration: `receipt:${rc._id}`,
    description: `${side > 0 ? 'Payment' : 'Refund'} ${inv.invoiceNo} (${rc.receiptNo})` };
  const cash = { account: money.acc.name, accountType: money.mode };
  const ar = { account: 'Accounts Receivable', accountType: 'receivable' };
  await Ledger.insertMany([
    { ...base, ...(side > 0 ? cash : ar), debit: part.amount, credit: 0 },
    { ...base, ...(side > 0 ? ar : cash), debit: 0, credit: part.amount },
  ]);
}

async function nextNo(kind) {
  const seq = await Counter.next(kind === 'payment' ? 'customer-receipt' : 'customer-refund');
  return `${kind === 'payment' ? 'RCPT' : 'RFND'}-${String(seq).padStart(4, '0')}`;
}

// body: { date, amount, paymentMode, cashAccount, bankAccount, reference, note,
//         allocations: [{ invoice | opening: true, amount }], change: { paymentMode, cashAccount, bankAccount } }
async function recordPayment(customerId, body) {
  const c = await loadCustomer(customerId);
  const amount = r2(body.amount);
  if (!(amount > 0)) fail('Enter the amount received');
  const date = parseDate(body.date);
  const money = await moneyAccount(body, 'the payment');
  const parts = await checkAllocations(c, body.allocations, +1);
  const applied = r2(parts.reduce((s, p) => s + p.amount, 0));
  if (applied > amount + EPS) fail(`The bills add up to ${applied.toFixed(2)}, more than the ${amount.toFixed(2)} received`);
  const changeAmt = r2(amount - applied);
  const change = changeAmt > EPS ? await moneyAccount(body.change || {}, 'the change given back') : null;

  const rc = await CustomerReceipt.create({ receiptNo: await nextNo('payment'), kind: 'payment', customer: c._id, customerName: c.name,
    date, amount, ...moneyFields(money), reference: String(body.reference || '').trim(), note: String(body.note || '').trim(),
    allocations: parts, change: change ? { amount: changeAmt, ...moneyFields(change) } : { amount: 0 } });
  try {
    for (const part of parts) {
      if (part.kind === 'invoice') { await postInvoicePart(rc, part, money, +1, date); continue; }
      part.openingPaymentId = new mongoose.Types.ObjectId();
      await addPayment(c._id, { paymentId: part.openingPaymentId, amount: part.amount, date, paymentMode: money.mode,
        cashAccount: money.acc._id, bankAccount: money.acc._id, reference: rc.receiptNo, note: `receipt:${rc._id}` });
    }
    if (change) await postChange(rc, money, change, changeAmt, date);
  } catch (e) {
    // Something failed half way: take back what was posted, so nothing is left half done
    rc.allocations = parts.filter(p => p.kind === 'invoice' || p.openingPaymentId);
    await undoReceipt(rc).catch(() => {});
    throw e;
  }
  rc.allocations = parts;
  await rc.save();
  return rc;
}

// The overpaid part goes back out: it came into `money`, leaves from `change`. Same account → nothing moves.
async function postChange(rc, money, change, amt, date) {
  if (money.mode === change.mode && String(money.acc._id) === String(change.acc._id)) return;
  await MODEL[money.mode].updateOne({ _id: money.acc._id }, { $inc: { currentBalance: amt } });
  await MODEL[change.mode].updateOne({ _id: change.acc._id }, { $inc: { currentBalance: -amt } });
  const base = { date, reference: rc.receiptNo, sourceType: 'receipt', sourceId: rc._id, narration: 'change',
    description: `Change given back — ${rc.customerName} (${rc.receiptNo})` };
  await Ledger.insertMany([
    { ...base, account: money.acc.name, accountType: money.mode, debit: amt, credit: 0 },
    { ...base, account: change.acc.name, accountType: change.mode, debit: 0, credit: amt },
  ]);
}

// body: { date, paymentMode, cashAccount, bankAccount, reference, note, allocations: [{ invoice | opening: true, amount }] }
async function recordRefund(customerId, body) {
  const c = await loadCustomer(customerId);
  const date = parseDate(body.date);
  const money = await moneyAccount(body, 'the refund');
  const parts = await checkAllocations(c, body.allocations, -1);
  const amount = r2(parts.reduce((s, p) => s + p.amount, 0));
  const rc = await CustomerReceipt.create({ receiptNo: await nextNo('refund'), kind: 'refund', customer: c._id, customerName: c.name,
    date, amount, ...moneyFields(money), reference: String(body.reference || '').trim(), note: String(body.note || '').trim(),
    allocations: parts, change: { amount: 0 } });
  try {
    for (const part of parts) {
      if (part.kind === 'invoice') { await postInvoicePart(rc, part, money, -1, date); continue; }
      part.openingPaymentId = new mongoose.Types.ObjectId();
      await addPayment(c._id, { paymentId: part.openingPaymentId, amount: part.amount, date, paymentMode: money.mode,
        cashAccount: money.acc._id, bankAccount: money.acc._id, reference: rc.receiptNo, note: `receipt:${rc._id}` });
    }
  } catch (e) {
    rc.allocations = parts.filter(p => p.kind === 'invoice' || p.openingPaymentId);
    await undoReceipt(rc).catch(() => {});
    throw e;
  }
  rc.allocations = parts;
  await rc.save();
  return rc;
}

// Move cash / bank balances back for ledger rows that are about to be deleted
async function reverseMoney(rows) {
  for (const r of rows) {
    if (r.accountType !== 'cash' && r.accountType !== 'bank') continue;
    const delta = -((r.debit || 0) - (r.credit || 0));
    if (delta) await MODEL[r.accountType].updateOne({ name: r.account }, { $inc: { currentBalance: delta } });
  }
}

// Undo a receipt: bills, customer balance, tills / banks and the books all go back
async function undoReceipt(rc) {
  const side = rc.kind === 'payment' ? 1 : -1;
  for (const part of rc.allocations || []) {
    if (part.kind === 'opening') {
      if (part.openingPaymentId) await deletePayment(rc.customer, part.openingPaymentId, { fromReceipt: true }).catch(e => { if (e.status !== 404) throw e; });
      continue;
    }
    const rows = await Ledger.find({ sourceType: 'invoice', sourceId: part.invoice, narration: `receipt:${rc._id}` });
    if (!rows.length) continue;   // never posted
    await reverseMoney(rows);
    await Ledger.deleteMany({ _id: { $in: rows.map(r => r._id) } });
    const inv = await Invoice.findById(part.invoice);
    if (inv) { inv.paid = r2((inv.paid || 0) - side * part.amount); await inv.save(); }
    await Customer.updateOne({ _id: rc.customer }, { $inc: { balance: side * part.amount } });
  }
  const changeRows = await Ledger.find({ sourceType: 'receipt', sourceId: rc._id });
  await reverseMoney(changeRows);
  await Ledger.deleteMany({ sourceType: 'receipt', sourceId: rc._id });
  await CustomerReceipt.deleteOne({ _id: rc._id });
}

async function deleteReceipt(customerId, receiptId) {
  if (!mongoose.isValidObjectId(receiptId)) fail('Invalid ID format');
  const rc = await CustomerReceipt.findById(receiptId);
  if (!rc || String(rc.customer) !== String(customerId)) fail('Receipt not found', 404);
  await undoReceipt(rc);
}

const listReceipts = customerId => CustomerReceipt.find({ customer: customerId }).sort({ date: -1, createdAt: -1 }).lean();

module.exports = { openItems, recordPayment, recordRefund, deleteReceipt, listReceipts };
