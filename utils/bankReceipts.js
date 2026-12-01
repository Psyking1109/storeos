// Money that came into a bank before there was a bill for it (Banking → "+ Money to link").
// No customer needed: often a walk-in or one-time customer. Linked later, all at once or bit by bit,
// to one or more bills (any customer, new or old) and/or a customer expense (transport, labour…).
//
// In the books:
//   received          Dr the bank / Cr Bank Money to Link            sourceType 'bankrcpt', narration 'in'
//   linked to a bill  Dr Bank Money to Link / Cr Accounts Receivable sourceType 'invoice' (the bill),
//                                                                     narration 'bankrcpt:<receipt>:<link>'
//                     → the bill is paid; a named customer's balance comes down; their statement shows it
//   linked to a customer  their opening balance first (Dr Bank Money to Link / Cr AR, sourceType 'customer'),
//                     the rest kept as their advance credit (sourceType 'receipt', narration 'advance'):
//                     a customer payment receipt (paymentMode 'linked') in Customers → Payment, undone from here
//   linked to an expense  Dr Bank Money to Link / Cr Customer Funds Held   sourceType 'held', narration 'held-link'
//                     → a HeldMoney record (Expenses → Customer money held), paid out from there
const mongoose    = require('mongoose');
const BankReceipt = require('../models/BankReceipt');
const BankAccount = require('../models/BankAccount');
const Invoice     = require('../models/Invoice');
const Customer    = require('../models/Customer');
const HeldMoney   = require('../models/HeldMoney');
const Ledger      = require('../models/Ledger');
const Counter     = require('../models/Counter');
const LedgerAccount = require('../models/LedgerAccount');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.004;
function fail(msg, status = 400) { const e = new Error(msg); e.status = status; throw e; }
const TO_LINK = { account: 'Bank Money to Link', accountType: 'liability' };
const AR = { account: 'Accounts Receivable', accountType: 'receivable' };
const HELD = { account: 'Customer Funds Held', accountType: 'liability' };

async function ensureAccounts() {
  await LedgerAccount.updateOne({ name: TO_LINK.account }, { $setOnInsert: { code: 'LIB-004', type: 'liability', isSystem: true,
    description: 'Money customers paid into the bank before there was a bill for it, not yet linked to bills' } }, { upsert: true });
  await LedgerAccount.updateOne({ name: HELD.account }, { $setOnInsert: { code: 'LIB-003', type: 'liability', isSystem: true,
    description: 'Money customers gave us to pay charges for them (transport, labour…), not yet paid out' } }, { upsert: true });
}
function parseDate(v, what = 'Date') {
  if (!v) return new Date();
  const d = new Date(v);
  if (isNaN(d)) fail(`${what} is not valid`);
  return d;
}
async function load(id) {
  if (!mongoose.isValidObjectId(id)) fail('Invalid ID format');
  const rc = await BankReceipt.findById(id);
  if (!rc) fail('Not found', 404);
  return rc;
}
const recount = rc => { rc.linked = r2((rc.links || []).reduce((s, l) => s + l.amount, 0)); };

// body: { bankAccount, date, amount, from, reference, note }
async function record(body) {
  const amount = r2(body.amount);
  if (!(amount > 0)) fail('Enter the amount received');
  const bank = mongoose.isValidObjectId(body.bankAccount) ? await BankAccount.findById(body.bankAccount) : null;
  if (!bank) fail('Select the bank account the money came into');
  const from = String(body.from || '').trim();
  if (!from) fail('Enter who paid it (a name, or what the bank statement says)');
  const date = parseDate(body.date);
  await ensureAccounts();
  const rc = await BankReceipt.create({ receiptNo: `BREC-${String(await Counter.next('bank-receipt')).padStart(4, '0')}`, date,
    bankAccount: bank._id, bankName: bank.name, amount, from, reference: String(body.reference || '').trim(), note: String(body.note || '').trim(), links: [], linked: 0 });
  const base = { date, reference: rc.receiptNo, sourceType: 'bankrcpt', sourceId: rc._id, narration: 'in',
    description: `Money in to link later — ${from}${rc.reference ? ' · ' + rc.reference : ''} (${rc.receiptNo})` };
  await Ledger.insertMany([{ ...base, account: bank.name, accountType: 'bank', debit: amount, credit: 0 }, { ...base, ...TO_LINK, debit: 0, credit: amount }]);
  await BankAccount.updateOne({ _id: bank._id }, { $inc: { currentBalance: amount } });
  return rc;
}

// body: { date, bills: [{ invoice, amount }], expense: { amount, purpose, customerName }, customer: { customer, amount } }
async function link(id, body) {
  const rc = await load(id);
  const date = parseDate(body.date);
  const bills = (Array.isArray(body.bills) ? body.bills : []).map(b => ({ invoice: b && b.invoice, amount: r2(b && b.amount) })).filter(b => b.amount > 0);
  const ex = body.expense && r2(body.expense.amount) > 0 ? { amount: r2(body.expense.amount), purpose: String(body.expense.purpose || '').trim(), customerName: String(body.expense.customerName || '').trim() } : null;
  const cu = body.customer && r2(body.customer.amount) > 0 ? { id: body.customer.customer, amount: r2(body.customer.amount) } : null;
  if (!bills.length && !ex && !cu) fail('Choose the bills, a customer or a customer expense to link');
  const total = r2(bills.reduce((s, b) => s + b.amount, 0) + (ex ? ex.amount : 0) + (cu ? cu.amount : 0));
  if (total > rc.left + EPS) fail(`Only ${rc.left.toFixed(2)} of ${rc.receiptNo} is left to link; this adds up to ${total.toFixed(2)}`);
  // check every bill first: nothing is written unless all of it can be
  const invs = [];
  const seen = new Set();
  for (const b of bills) {
    if (!mongoose.isValidObjectId(b.invoice)) fail('Bill not found');
    if (seen.has(String(b.invoice))) fail('A bill is listed twice'); seen.add(String(b.invoice));
    const inv = await Invoice.findById(b.invoice);
    if (!inv || inv.type !== 'invoice') fail('Bill not found');
    if (b.amount > r2(inv.balance) + EPS) fail(`${inv.invoiceNo} has only ${r2(inv.balance).toFixed(2)} left to pay`);
    invs.push([inv, b.amount]);
  }
  if (ex && !ex.purpose) fail('Enter what the customer expense is for (transport, labour…)');
  const cust = cu ? (mongoose.isValidObjectId(cu.id) ? await Customer.findById(cu.id) : null) : null;
  if (cu && !cust) fail('Pick the customer');
  await ensureAccounts();
  for (const [inv, amount] of invs) {
    const l = { _id: new mongoose.Types.ObjectId(), kind: 'invoice', date, amount, invoice: inv._id, invoiceNo: inv.invoiceNo, customerName: inv.customerName || '' };
    inv.paid = r2((inv.paid || 0) + amount);
    await inv.save();   // pre-save recomputes balance / status
    if (inv.customer) await Customer.updateOne({ _id: inv.customer }, { $inc: { balance: -amount } });
    const base = { date, reference: inv.invoiceNo, sourceType: 'invoice', sourceId: inv._id, narration: `bankrcpt:${rc._id}:${l._id}`,
      description: `Payment ${inv.invoiceNo} — bank money ${rc.receiptNo} (${rc.bankName}, ${rc.from})` };
    await Ledger.insertMany([{ ...base, ...TO_LINK, debit: amount, credit: 0 }, { ...base, ...AR, debit: 0, credit: amount }]);
    rc.links.push(l); recount(rc); await rc.save();
  }
  if (ex) {
    const name = ex.customerName || rc.from;
    const h = await HeldMoney.create({ heldNo: `HOLD-${String(await Counter.next('held-money')).padStart(4, '0')}`, invoiceNo: rc.receiptNo,
      bankReceipt: rc._id, customerName: name, date, amount: ex.amount, purpose: ex.purpose,
      received: [{ paymentMode: 'bank', bankAccount: rc.bankAccount, accountName: `${rc.bankName} (${rc.receiptNo})`, amount: ex.amount }], payouts: [], paidOut: 0 });
    const base = { date, reference: rc.receiptNo, sourceType: 'held', sourceId: h._id, narration: 'held-link',
      description: `Bank money ${rc.receiptNo} — held for ${ex.purpose} (${name})` };
    await Ledger.insertMany([{ ...base, ...TO_LINK, debit: ex.amount, credit: 0 }, { ...base, ...HELD, debit: 0, credit: ex.amount }]);
    rc.links.push({ _id: new mongoose.Types.ObjectId(), kind: 'held', date, amount: ex.amount, held: h._id, purpose: ex.purpose, customerName: name });
    recount(rc); await rc.save();
  }
  if (cu) {
    const { recordPayment } = require('./customerReceipts');
    const { openingDue } = require('./customerOpening');
    const due = Math.max(0, r2(openingDue(cust)));
    const opening = r2(Math.min(due, cu.amount)), advance = r2(cu.amount - opening);
    const rcp = await recordPayment(cust._id, { date, amount: cu.amount, allocations: opening > EPS ? [{ opening: true, amount: opening }] : [],
      leftover: 'advance', reference: rc.receiptNo, note: `Bank money ${rc.receiptNo} — ${rc.from}` }, { linked: rc });
    rcp.bankReceipt = rc._id; await rcp.save();
    rc.links.push({ _id: new mongoose.Types.ObjectId(), kind: 'customer', date, amount: cu.amount, customer: cust._id, customerName: cust.name,
      receipt: rcp._id, receiptNo: rcp.receiptNo, opening, advance });
    recount(rc); await rc.save();
  }
  return rc;
}

// Undo one link: the bill owes it again / the held money goes (only if none of it was paid out)
async function unlink(id, linkId) {
  const rc = await load(id);
  const l = (rc.links || []).find(x => String(x._id) === String(linkId));
  if (!l) fail('Link not found', 404);
  if (l.kind === 'invoice') {
    const inv = await Invoice.findById(l.invoice);
    if (inv) {
      inv.paid = r2(Math.max(0, (inv.paid || 0) - l.amount));
      await inv.save();
      if (inv.customer) await Customer.updateOne({ _id: inv.customer }, { $inc: { balance: l.amount } });
    }
    await Ledger.deleteMany({ sourceType: 'invoice', narration: `bankrcpt:${rc._id}:${l._id}` });
  } else if (l.kind === 'customer') {
    const CustomerReceipt = require('../models/CustomerReceipt');
    const { undoReceipt } = require('./customerReceipts');
    const rcp = await CustomerReceipt.findById(l.receipt);
    if (rcp) await undoReceipt(rcp, { fromLink: true });   // refuses if their advance from it has been used since
  } else {
    const h = await HeldMoney.findById(l.held);
    if (h && (h.payouts || []).length) fail(`Some of this money has been paid out (Expenses → Customer money held). Undo those pay-outs first.`);
    if (h) { await Ledger.deleteMany({ sourceType: 'held', sourceId: h._id }); await HeldMoney.deleteOne({ _id: h._id }); }
  }
  rc.links = rc.links.filter(x => String(x._id) !== String(l._id)); recount(rc);
  await rc.save();
  return rc;
}

// Delete the money-in itself (entered by mistake): only once nothing is linked
async function remove(id) {
  const rc = await load(id);
  if ((rc.links || []).length) fail('Undo its links first');
  await Ledger.deleteMany({ sourceType: 'bankrcpt', sourceId: rc._id });
  await BankAccount.updateOne({ _id: rc.bankAccount }, { $inc: { currentBalance: -rc.amount } });
  await BankReceipt.deleteOne({ _id: rc._id });
}

module.exports = { record, link, unlink, remove, TO_LINK };
