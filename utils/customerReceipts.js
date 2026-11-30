// Customer payments spread over several bills, advances, change and refunds (Customers → Payment).
//
// Every part is posted exactly as the older one-invoice payment was, so statements, the Daily Report,
// till statements and invoice screens treat it the same way:
//   payment on an invoice   Dr the till / bank / Cr Accounts Receivable   sourceType 'invoice', sourceId the invoice
//   refund on an invoice    Dr Accounts Receivable / Cr the till / bank   (the invoice was over-settled by a return)
//   opening balance         via utils/customerOpening.js (sourceType 'customer')
//   overpayment kept        Dr the till / bank / Cr Accounts Receivable   sourceType 'receipt', narration 'advance'
//                           → Customer.advance goes up and the customer's balance goes below zero (credit)
//   advance paid back       Dr Accounts Receivable / Cr the till / bank   sourceType 'receipt', narration 'advance-refund'
//   held for charges        Dr the till / bank / Cr Customer Funds Held   sourceType 'receipt', narration 'held'
//                           → Customer.held goes up; it is their money we will spend for them, not for their bills
//   held money paid out     Dr Customer Funds Held / Cr the till / bank   sourceType 'receipt', narration 'held-out'
//                           (paid for the charge — a payout — or given back to them — a refund)
//   change given back       Dr the account it came into / Cr the account it went out of
//                           sourceType 'receipt', narration 'change' — never touches the customer
//   bills paid from advance no money moves and Accounts Receivable is on both sides, so nothing is posted:
//                           the bills' paid amount goes up and Customer.advance comes down
// Invoice rows carry narration 'receipt:<id>' so the receipt can be undone exactly.
const mongoose        = require('mongoose');
const Customer        = require('../models/Customer');
const CustomerReceipt = require('../models/CustomerReceipt');
const Invoice         = require('../models/Invoice');
const Ledger          = require('../models/Ledger');
const CashAccount     = require('../models/CashAccount');
const BankAccount     = require('../models/BankAccount');
const Counter         = require('../models/Counter');
const LedgerAccount   = require('../models/LedgerAccount');
const { addPayment, deletePayment, openingDue } = require('./customerOpening');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.004;
function fail(msg, status = 400) { const e = new Error(msg); e.status = status; throw e; }
const MODEL = { cash: CashAccount, bank: BankAccount };
const AR = { account: 'Accounts Receivable', accountType: 'receivable' };
const HELD = { account: 'Customer Funds Held', accountType: 'liability' };
// Listed in the Chart of Accounts the first time it is used
async function ensureHeldAccount() {
  await LedgerAccount.updateOne({ name: HELD.account }, { $setOnInsert: { code: 'LIB-003', type: 'liability', isSystem: true,
    description: 'Money customers gave us to pay charges for them (transport, labour…), not yet paid out' } }, { upsert: true });
}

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
const moneyFields = m => m ? { paymentMode: m.mode, cashAccount: m.mode === 'cash' ? m.acc._id : undefined,
  bankAccount: m.mode === 'bank' ? m.acc._id : undefined, accountName: m.acc.name }
  : { paymentMode: 'advance', accountName: 'Advance credit' };

function parseDate(v) {
  if (!v) return new Date();
  const d = new Date(v);
  if (isNaN(d)) fail('Date is not valid');
  return d;
}

// Bills still owed (positive), credit the customer has (negative), and unused advance — oldest first
async function openItems(customerId) {
  const c = await loadCustomer(customerId);
  const invs = await Invoice.find({ customer: c._id, type: 'invoice' }).sort({ date: 1, createdAt: 1 })
    .select('invoiceNo date dueDate total paid credited balance').lean();
  const row = i => ({ _id: i._id, invoiceNo: i.invoiceNo, date: i.date, dueDate: i.dueDate, total: r2(i.total),
    paid: r2(i.paid), credited: r2(i.credited), balance: r2(i.balance) });
  return {
    customer: { _id: c._id, name: c.name, balance: r2(c.balance) },
    openingDue: openingDue(c),
    openingDate: c.openingBalanceDate || c.createdAt,
    advance: r2(c.advance),
    held: r2(c.held),
    owed: invs.filter(i => i.balance > EPS).map(row),
    credits: invs.filter(i => i.balance < -EPS).map(row),
  };
}

// Check the lines picked: [{ invoice: id } | { opening: true } | { advance: true }, amount].
// `side` +1 = what they owe (payment), −1 = credit they have (refund). Empty is allowed when `allowNone`.
async function checkAllocations(c, list, side, allowNone) {
  const seen = new Set(), out = [];
  for (const a of Array.isArray(list) ? list : []) {
    const amount = r2(a && a.amount);
    if (!(amount > 0)) continue;   // an untouched row
    if (a.opening || a.advance || a.held) {
      const key = a.opening ? 'opening' : a.advance ? 'advance' : 'held';
      const what = { opening: 'opening balance', advance: 'advance credit', held: 'money held for charges' }[key];
      if (seen.has(key)) fail(`The ${what} line is listed twice`);
      seen.add(key);
      if (key !== 'opening' && side > 0) fail(`The ${what} can't be paid for like a bill`);
      const open = key === 'opening' ? openingDue(c) * side : r2(c[key]);
      if (!(open > EPS)) fail(key === 'opening' ? (side > 0 ? 'Nothing is owed on the opening balance' : 'There is no opening credit to refund') : `There is no ${what} to refund`);
      if (amount > open + EPS) fail(`Only ${open.toFixed(2)} is open on the ${what}`);
      out.push({ kind: key, amount });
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
  if (!out.length && !allowNone) fail(side > 0 ? 'Tick the bills this payment is for' : 'Enter how much to refund');
  return out;
}

// One invoice part. money = { mode, acc } moves money (side +1 in, −1 out); money = null: paid from advance
async function postInvoicePart(rc, part, money, side, date) {
  const inv = await Invoice.findById(part.invoice);
  inv.paid = r2((inv.paid || 0) + side * part.amount);
  await inv.save();   // pre-save recomputes balance / status
  if (!money) return;   // from advance: the customer's balance already counts the advance
  await Customer.updateOne({ _id: rc.customer }, { $inc: { balance: -side * part.amount } });
  await MODEL[money.mode].updateOne({ _id: money.acc._id }, { $inc: { currentBalance: side * part.amount } });
  const base = { date, reference: inv.invoiceNo, sourceType: 'invoice', sourceId: inv._id, narration: `receipt:${rc._id}`,
    description: `${side > 0 ? 'Payment' : 'Refund'} ${inv.invoiceNo} (${rc.receiptNo})` };
  const cash = { account: money.acc.name, accountType: money.mode };
  await Ledger.insertMany([
    { ...base, ...(side > 0 ? cash : AR), debit: part.amount, credit: 0 },
    { ...base, ...(side > 0 ? AR : cash), debit: 0, credit: part.amount },
  ]);
}

// One opening-balance part (cash / bank through utils/customerOpening.js, or from advance: just recorded)
async function postOpeningPart(rc, part, money, date) {
  part.openingPaymentId = new mongoose.Types.ObjectId();
  if (money) {
    await addPayment(rc.customer, { paymentId: part.openingPaymentId, amount: part.amount, date, paymentMode: money.mode,
      cashAccount: money.acc._id, bankAccount: money.acc._id, reference: rc.receiptNo, note: `receipt:${rc._id}` });
  } else {
    await Customer.updateOne({ _id: rc.customer }, { $push: { openingPayments: { _id: part.openingPaymentId, date, amount: part.amount,
      paymentMode: 'advance', accountName: 'Advance credit', reference: rc.receiptNo, note: `receipt:${rc._id}` } } });
  }
}

// Money between the customer's advance and a till / bank: in (kept from an overpayment) or out (paid back)
async function postAdvanceMoney(rc, money, amt, dir, date) {
  await MODEL[money.mode].updateOne({ _id: money.acc._id }, { $inc: { currentBalance: dir * amt } });
  await Customer.updateOne({ _id: rc.customer }, { $inc: { balance: -dir * amt, advance: dir * amt } });
  const base = { date, reference: rc.receiptNo, sourceType: 'receipt', sourceId: rc._id, narration: dir > 0 ? 'advance' : 'advance-refund',
    description: `${dir > 0 ? 'Advance received' : 'Advance paid back'} — ${rc.customerName} (${rc.receiptNo})` };
  const cash = { account: money.acc.name, accountType: money.mode };
  await Ledger.insertMany([
    { ...base, ...(dir > 0 ? cash : AR), debit: amt, credit: 0 },
    { ...base, ...(dir > 0 ? AR : cash), debit: 0, credit: amt },
  ]);
}

// Money held to pay their charges: in (dir +1) or paid out / given back (dir −1)
async function postHeldMoney(rc, money, amt, dir, date, description) {
  await ensureHeldAccount();
  await MODEL[money.mode].updateOne({ _id: money.acc._id }, { $inc: { currentBalance: dir * amt } });
  await Customer.updateOne({ _id: rc.customer }, { $inc: { held: dir * amt } });
  const base = { date, reference: rc.receiptNo, sourceType: 'receipt', sourceId: rc._id, narration: dir > 0 ? 'held' : 'held-out', description };
  const cash = { account: money.acc.name, accountType: money.mode };
  await Ledger.insertMany([
    { ...base, ...(dir > 0 ? cash : HELD), debit: amt, credit: 0 },
    { ...base, ...(dir > 0 ? HELD : cash), debit: 0, credit: amt },
  ]);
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

const NUMBERING = { payment: ['customer-receipt', 'RCPT'], refund: ['customer-refund', 'RFND'], payout: ['customer-payout', 'HPAY'] };
async function nextNo(kind) {
  const [key, prefix] = NUMBERING[kind];
  return `${prefix}-${String(await Counter.next(key)).padStart(4, '0')}`;
}

// body: { date, amount, paymentMode: cash | bank | advance, cashAccount, bankAccount, reference, note,
//         allocations: [{ invoice | opening: true, amount }],
//         leftover: 'advance' (keep it) | 'held' (hold it to pay charges for them: heldFor says what)
//                 | 'change' (give it back), change: { paymentMode, cashAccount, bankAccount } }
async function recordPayment(customerId, body) {
  const c = await loadCustomer(customerId);
  const date = parseDate(body.date);
  const fromAdvance = body.paymentMode === 'advance';
  const money = fromAdvance ? null : await moneyAccount(body, 'the payment');
  const parts = await checkAllocations(c, body.allocations, +1, !fromAdvance);
  const applied = r2(parts.reduce((s, p) => s + p.amount, 0));
  // Paid from advance: exactly what the bills take (the rest simply stays as advance)
  const amount = fromAdvance ? applied : r2(body.amount);
  if (!(amount > 0)) fail('Enter the amount received');
  if (fromAdvance && amount > r2(c.advance) + EPS) fail(`Only ${r2(c.advance).toFixed(2)} of advance credit is available`);
  if (applied > amount + EPS) fail(`The bills add up to ${applied.toFixed(2)}, more than the ${amount.toFixed(2)} received`);
  const extra = r2(amount - applied);
  let keep = 0, hold = 0, change = null, changeAmt = 0;
  const heldFor = String(body.heldFor || '').trim() || 'other charges';
  // Change details on their own also mean "give it back"
  const leftover = body.leftover || (body.change && body.change.paymentMode ? 'change' : undefined);
  if (extra > EPS) {
    if (leftover === 'change') { change = await moneyAccount(body.change || {}, 'the change given back'); changeAmt = extra; }
    else if (leftover === 'advance') keep = extra;
    else if (leftover === 'held') { if (fromAdvance) fail('Advance credit can\'t be held for charges'); hold = extra; }
    else fail(`${extra.toFixed(2)} is more than the bills: keep it as advance, hold it for other charges, or give it back as change`);
  }

  const rc = await CustomerReceipt.create({ receiptNo: await nextNo('payment'), kind: 'payment', customer: c._id, customerName: c.name,
    date, amount, ...moneyFields(money), reference: String(body.reference || '').trim(), note: String(body.note || '').trim(),
    allocations: parts, change: change ? { amount: changeAmt, ...moneyFields(change) } : { amount: 0 }, advance: 0, held: 0, heldFor: hold ? heldFor : '' });
  try {
    for (const part of parts) {
      if (part.kind === 'invoice') await postInvoicePart(rc, part, money, +1, date);
      else await postOpeningPart(rc, part, money, date);
      // from advance: it comes off part by part, so a half-done receipt gives back exactly what it took
      if (fromAdvance) await Customer.updateOne({ _id: c._id }, { $inc: { advance: -part.amount } });
      part.posted = true;
    }
    if (keep) { await postAdvanceMoney(rc, money, keep, +1, date); rc.advance = keep; }
    if (hold) { await postHeldMoney(rc, money, hold, +1, date, `Held for ${heldFor} — ${c.name} (${rc.receiptNo})`); rc.held = hold; }
    if (change) await postChange(rc, money, change, changeAmt, date);
  } catch (e) {
    // Something failed half way: take back what was posted, so nothing is left half done
    rc.allocations = parts.filter(p => p.posted);
    await undoReceipt(rc, { force: true }).catch(() => {});
    throw e;
  }
  rc.allocations = parts.map(({ posted, ...p }) => p);
  await rc.save();
  return rc;
}

// body: { date, paymentMode, cashAccount, bankAccount, reference, note, allocations: [{ invoice | opening | advance, amount }] }
async function recordRefund(customerId, body) {
  const c = await loadCustomer(customerId);
  const date = parseDate(body.date);
  const money = await moneyAccount(body, 'the refund');
  const parts = await checkAllocations(c, body.allocations, -1, false);
  const amount = r2(parts.reduce((s, p) => s + p.amount, 0));
  const rc = await CustomerReceipt.create({ receiptNo: await nextNo('refund'), kind: 'refund', customer: c._id, customerName: c.name,
    date, amount, ...moneyFields(money), reference: String(body.reference || '').trim(), note: String(body.note || '').trim(),
    allocations: parts, change: { amount: 0 }, advance: 0 });
  try {
    for (const part of parts) {
      if (part.kind === 'invoice') await postInvoicePart(rc, part, money, -1, date);
      else if (part.kind === 'opening') await postOpeningPart(rc, part, money, date);
      else if (part.kind === 'held') await postHeldMoney(rc, money, part.amount, -1, date, `Held money given back — ${c.name} (${rc.receiptNo})`);
      else await postAdvanceMoney(rc, money, part.amount, -1, date);
      part.posted = true;
    }
  } catch (e) {
    rc.allocations = parts.filter(p => p.posted);
    await undoReceipt(rc, { force: true }).catch(() => {});
    throw e;
  }
  rc.allocations = parts.map(({ posted, ...p }) => p);
  await rc.save();
  return rc;
}

// Money held for their charges, paid out for that use.
// body: { date, amount, paymentMode, cashAccount, bankAccount, paidTo, heldFor (what for), reference, note }
async function recordPayout(customerId, body) {
  const c = await loadCustomer(customerId);
  const date = parseDate(body.date);
  const amount = r2(body.amount);
  if (!(amount > 0)) fail('Enter the amount paid out');
  if (!(r2(c.held) > EPS)) fail('No money is held for this customer\'s charges');
  if (amount > r2(c.held) + EPS) fail(`Only ${r2(c.held).toFixed(2)} is held for this customer's charges`);
  const money = await moneyAccount(body, 'the payment');
  const paidTo = String(body.paidTo || '').trim(), heldFor = String(body.heldFor || '').trim() || 'charges';
  const rc = await CustomerReceipt.create({ receiptNo: await nextNo('payout'), kind: 'payout', customer: c._id, customerName: c.name,
    date, amount, ...moneyFields(money), reference: String(body.reference || '').trim(), note: String(body.note || '').trim(),
    allocations: [{ kind: 'held', amount }], change: { amount: 0 }, advance: 0, held: 0, heldFor, paidTo });
  try {
    await postHeldMoney(rc, money, amount, -1, date, `Paid ${heldFor}${paidTo ? ' to ' + paidTo : ''} for ${c.name} (${rc.receiptNo})`);
  } catch (e) { await undoReceipt(rc, { force: true }).catch(() => {}); throw e; }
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

// Undo a receipt: bills, customer balance and advance, tills / banks and the books all go back
async function undoReceipt(rc, opts = {}) {
  const fromAdvance = rc.paymentMode === 'advance';
  const kept = r2(rc.advance), heldIn = r2(rc.held);
  if ((kept > EPS || heldIn > EPS) && !opts.force) {
    const c = await Customer.findById(rc.customer);
    if (c && kept > EPS && r2(c.advance) < kept - EPS)
      fail(`${kept.toFixed(2)} of this receipt was kept as advance and some of it has been used since. Undo the receipt that used it first.`);
    if (c && heldIn > EPS && r2(c.held) < heldIn - EPS)
      fail(`${heldIn.toFixed(2)} of this receipt was held for charges and some of it has been paid out since. Undo that pay-out first.`);
  }
  const side = rc.kind === 'payment' ? 1 : -1;
  for (const part of rc.allocations || []) {
    if (part.kind === 'opening') {
      if (part.openingPaymentId) await deletePayment(rc.customer, part.openingPaymentId, { fromReceipt: true }).catch(e => { if (e.status !== 404) throw e; });
      continue;
    }
    if (part.kind === 'advance' || part.kind === 'held') continue;   // its rows are the receipt's own, reversed below
    const inv = await Invoice.findById(part.invoice);
    if (fromAdvance) { if (inv) { inv.paid = r2((inv.paid || 0) - part.amount); await inv.save(); } continue; }
    const rows = await Ledger.find({ sourceType: 'invoice', sourceId: part.invoice, narration: `receipt:${rc._id}` });
    if (!rows.length) continue;   // never posted
    await reverseMoney(rows);
    await Ledger.deleteMany({ _id: { $in: rows.map(r => r._id) } });
    if (inv) { inv.paid = r2((inv.paid || 0) - side * part.amount); await inv.save(); }
    await Customer.updateOne({ _id: rc.customer }, { $inc: { balance: side * part.amount } });
  }
  // The receipt's own rows: change, advance kept / paid back, money held / paid out
  const own = await Ledger.find({ sourceType: 'receipt', sourceId: rc._id });
  await reverseMoney(own);
  for (const r of own) {
    const net = (r.debit || 0) - (r.credit || 0);
    // advance kept: Cr AR (−); advance paid back: Dr AR (+)
    if (r.account === AR.account) await Customer.updateOne({ _id: rc.customer }, { $inc: { balance: -net, advance: net } });
    // held: Cr Customer Funds Held (−); paid out / given back: Dr (+)
    if (r.account === HELD.account) await Customer.updateOne({ _id: rc.customer }, { $inc: { held: net } });
  }
  await Ledger.deleteMany({ sourceType: 'receipt', sourceId: rc._id });
  // Bills paid from advance: the advance comes back
  if (fromAdvance) {
    const used = r2((rc.allocations || []).reduce((s, p) => s + (p.amount || 0), 0));
    if (used) await Customer.updateOne({ _id: rc.customer }, { $inc: { advance: used } });
  }
  await CustomerReceipt.deleteOne({ _id: rc._id });
}

async function deleteReceipt(customerId, receiptId) {
  if (!mongoose.isValidObjectId(receiptId)) fail('Invalid ID format');
  const rc = await CustomerReceipt.findById(receiptId);
  if (!rc || String(rc.customer) !== String(customerId)) fail('Receipt not found', 404);
  await undoReceipt(rc);
}

const listReceipts = customerId => CustomerReceipt.find({ customer: customerId }).sort({ date: -1, createdAt: -1 }).lean();

module.exports = { openItems, recordPayment, recordRefund, recordPayout, deleteReceipt, listReceipts };
