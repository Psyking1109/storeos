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
const Cheque          = require('../models/Cheque');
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

// { paymentMode, cashAccount, bankAccount } → where the money is: { mode, acc, name, type }.
// With opts.cheque a received cheque is allowed: it sits in Cheques Receivable (in hand) until banked.
const RECV = 'Cheques Receivable';
async function moneyAccount(src, what, opts = {}) {
  const mode = src && src.paymentMode;
  if (mode === 'cheque' && opts.cheque) {
    const chequeNo = String(src.chequeNo || '').trim();
    if (!chequeNo) fail('Enter the cheque number');
    const chequeDate = src.chequeDate ? new Date(src.chequeDate) : null;
    if (chequeDate && isNaN(chequeDate)) fail('Cheque date is not valid');
    return { mode, acc: null, name: RECV, type: 'cheque',
      cheque: { chequeNo, chequeDate, bank: String(src.chequeBank || '').trim(), drawer: String(src.chequeDrawer || '').trim() } };
  }
  if (mode !== 'cash' && mode !== 'bank') fail(`Choose ${opts.cheque ? 'cash, bank or cheque' : 'cash or bank'} for ${what}`);
  const id = mode === 'cash' ? src.cashAccount : src.bankAccount;
  const acc = mongoose.isValidObjectId(id) ? await MODEL[mode].findById(id) : null;
  if (!acc) fail(`Select the ${mode} account for ${what}`);
  return { mode, acc, name: acc.name, type: mode };
}
// The till / bank balance follows; a cheque in hand has no balance of its own (Cheques page)
async function moveMoney(money, delta) {
  if (MODEL[money.mode] && delta) await MODEL[money.mode].updateOne({ _id: money.acc._id }, { $inc: { currentBalance: delta } });
}
const side = money => ({ account: money.name, accountType: money.type });
const moneyFields = m => !m ? { paymentMode: 'advance', accountName: 'Advance credit' }
  : m.mode === 'linked' ? { paymentMode: 'linked', accountName: m.label }
  : m.mode === 'cheque' ? { paymentMode: 'cheque', accountName: `Cheque #${m.cheque.chequeNo}` }
  : { paymentMode: m.mode, cashAccount: m.mode === 'cash' ? m.acc._id : undefined, bankAccount: m.mode === 'bank' ? m.acc._id : undefined, accountName: m.acc.name };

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
async function postInvoicePart(rc, part, money, dir, date) {
  const inv = await Invoice.findById(part.invoice);
  inv.paid = r2((inv.paid || 0) + dir * part.amount);
  await inv.save();   // pre-save recomputes balance / status
  if (!money) return;   // from advance: the customer's balance already counts the advance
  await Customer.updateOne({ _id: rc.customer }, { $inc: { balance: -dir * part.amount } });
  await moveMoney(money, dir * part.amount);
  const base = { date, reference: inv.invoiceNo, sourceType: 'invoice', sourceId: inv._id, narration: `receipt:${rc._id}`,
    description: `${dir > 0 ? 'Payment' : 'Refund'} ${inv.invoiceNo} (${rc.receiptNo})` };
  const cash = side(money);
  await Ledger.insertMany([
    { ...base, ...(dir > 0 ? cash : AR), debit: part.amount, credit: 0 },
    { ...base, ...(dir > 0 ? AR : cash), debit: 0, credit: part.amount },
  ]);
}

// One opening-balance part (cash / bank through utils/customerOpening.js, or from advance: just recorded)
async function postOpeningPart(rc, part, money, date) {
  part.openingPaymentId = new mongoose.Types.ObjectId();
  if (money && money.mode === 'linked') {
    // Bank money linked later: Dr Bank Money to Link / Cr Accounts Receivable (no till / bank moves now)
    await Customer.updateOne({ _id: rc.customer }, { $push: { openingPayments: { _id: part.openingPaymentId, date, amount: part.amount,
      paymentMode: 'linked', accountName: money.label, reference: rc.receiptNo, note: `receipt:${rc._id}` } }, $inc: { balance: -part.amount } });
    const base = { date, reference: rc.receiptNo, sourceType: 'customer', sourceId: part.openingPaymentId, narration: 'opening-payment',
      description: `Opening balance received — ${rc.customerName} (${rc.receiptNo}, ${money.label})` };
    await Ledger.insertMany([{ ...base, ...side(money), debit: part.amount, credit: 0 }, { ...base, ...AR, debit: 0, credit: part.amount }]);
  } else if (money && money.mode === 'cheque') {
    // A cheque on the opening balance: Dr Cheques Receivable / Cr Accounts Receivable (same rows as customerOpening)
    await Customer.updateOne({ _id: rc.customer }, { $push: { openingPayments: { _id: part.openingPaymentId, date, amount: part.amount,
      paymentMode: 'cheque', accountName: RECV, reference: rc.receiptNo, note: `receipt:${rc._id}` } }, $inc: { balance: -part.amount } });
    const base = { date, reference: rc.receiptNo, sourceType: 'customer', sourceId: part.openingPaymentId, narration: 'opening-payment',
      description: `Opening balance received — ${rc.customerName} (${rc.receiptNo}, cheque #${money.cheque.chequeNo})` };
    await Ledger.insertMany([{ ...base, ...side(money), debit: part.amount, credit: 0 }, { ...base, ...AR, debit: 0, credit: part.amount }]);
  } else if (money) {
    await addPayment(rc.customer, { paymentId: part.openingPaymentId, amount: part.amount, date, paymentMode: money.mode,
      cashAccount: money.acc._id, bankAccount: money.acc._id, reference: rc.receiptNo, note: `receipt:${rc._id}` });
  } else {
    await Customer.updateOne({ _id: rc.customer }, { $push: { openingPayments: { _id: part.openingPaymentId, date, amount: part.amount,
      paymentMode: 'advance', accountName: 'Advance credit', reference: rc.receiptNo, note: `receipt:${rc._id}` } } });
  }
}

// Money between the customer's advance and a till / bank: in (kept from an overpayment) or out (paid back)
async function postAdvanceMoney(rc, money, amt, dir, date) {
  await moveMoney(money, dir * amt);
  await Customer.updateOne({ _id: rc.customer }, { $inc: { balance: -dir * amt, advance: dir * amt } });
  const base = { date, reference: rc.receiptNo, sourceType: 'receipt', sourceId: rc._id, narration: dir > 0 ? 'advance' : 'advance-refund',
    description: `${dir > 0 ? 'Advance received' : 'Advance paid back'} — ${rc.customerName} (${rc.receiptNo})` };
  const cash = side(money);
  await Ledger.insertMany([
    { ...base, ...(dir > 0 ? cash : AR), debit: amt, credit: 0 },
    { ...base, ...(dir > 0 ? AR : cash), debit: 0, credit: amt },
  ]);
}

// Money held to pay their charges: in (dir +1) or paid out / given back (dir −1)
async function postHeldMoney(rc, money, amt, dir, date, description) {
  await ensureHeldAccount();
  await moveMoney(money, dir * amt);
  await Customer.updateOne({ _id: rc.customer }, { $inc: { held: dir * amt } });
  const base = { date, reference: rc.receiptNo, sourceType: 'receipt', sourceId: rc._id, narration: dir > 0 ? 'held' : 'held-out', description };
  const cash = side(money);
  await Ledger.insertMany([
    { ...base, ...(dir > 0 ? cash : HELD), debit: amt, credit: 0 },
    { ...base, ...(dir > 0 ? HELD : cash), debit: 0, credit: amt },
  ]);
}

// The overpaid part goes back out: it came into `money`, leaves from `change`. Same account → nothing moves.
async function postChange(rc, money, change, amt, date) {
  if (money.mode === change.mode && String(money.acc._id) === String(change.acc._id)) return;
  await moveMoney(money, amt);
  await moveMoney(change, -amt);
  const base = { date, reference: rc.receiptNo, sourceType: 'receipt', sourceId: rc._id, narration: 'change',
    description: `Change given back — ${rc.customerName} (${rc.receiptNo})` };
  await Ledger.insertMany([
    { ...base, ...side(money), debit: amt, credit: 0 },
    { ...base, ...side(change), debit: 0, credit: amt },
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
// paymentMode 'cheque' (chequeNo, chequeDate, chequeBank, chequeDrawer): the cheque goes to the Cheques page in
// hand; the bills are paid as with cash. If it bounces or comes back, they are unpaid again (chequeReturned).
// opts.linked: bank money recorded first (utils/bankReceipts.js) — it is already in the bank, sitting in
// Bank Money to Link; only the server passes it, never the request body
async function recordPayment(customerId, body, opts = {}) {
  const c = await loadCustomer(customerId);
  const date = parseDate(body.date);
  const fromAdvance = !opts.linked && body.paymentMode === 'advance';
  const money = opts.linked ? { mode: 'linked', acc: null, name: 'Bank Money to Link', type: 'liability', label: `Bank money ${opts.linked.receiptNo} (${opts.linked.bankName})` }
    : fromAdvance ? null : await moneyAccount(body, 'the payment', { cheque: true });
  const byCheque = money && money.mode === 'cheque';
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
    if (byCheque && leftover !== 'advance')
      fail(`A cheque can't give change or be held for charges. Keep the extra ${extra.toFixed(2)} as advance, or take it in cash on its own receipt.`);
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
    if (byCheque) {
      const ch = money.cheque;
      const chq = await Cheque.create({ chequeNo: ch.chequeNo, direction: 'received', amount, date, dueDate: ch.chequeDate || date,
        party: c.name, partyId: c._id, drawer: ch.drawer, bank: ch.bank, reference: rc.receiptNo, status: 'pending', postedBy: 'receipt',
        contraAccount: AR.account, contraType: AR.accountType, notes: `receipt:${rc._id}`,
        history: [{ date: new Date(), action: 'created', note: `Customer payment ${rc.receiptNo}` }] });
      rc.cheque = chq._id; rc.chequeNo = ch.chequeNo;
    }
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

// One payment made of several parts — e.g. two cheques and a transfer to each of two banks.
// body: { date, reference, note, tenders: [{ paymentMode: cash | bank | cheque, cashAccount, bankAccount,
//         chequeNo, chequeDate, chequeBank, chequeDrawer, amount, reference }], allocations, leftover, heldFor, change }
// Each part becomes its own receipt (same `group`), paying the bills in turn: cheques first, then
// transfers, then cash — so if a cheque bounces only the bills it paid are unpaid again, and money
// over the bills comes from cash / transfers (which can also be held for charges or given as change).
const TENDER_ORDER = { cheque: 0, bank: 1, cash: 2 };
async function recordMultiPayment(customerId, body) {
  const c = await loadCustomer(customerId);
  const list = (Array.isArray(body.tenders) ? body.tenders : []).map(t => ({ ...t, amount: r2(t && t.amount) }));
  if (list.length < 2) fail('Add at least two parts, or pay in one part');
  // Check every part before anything is written
  for (const [i, t] of list.entries()) {
    if (!(t.amount > 0)) fail(`Enter the amount of part ${i + 1}`);
    await moneyAccount(t, `part ${i + 1}`, { cheque: true });
  }
  const total = r2(list.reduce((s, t) => s + t.amount, 0));
  const parts = await checkAllocations(c, body.allocations, +1, true);
  const applied = r2(parts.reduce((s, p) => s + p.amount, 0));
  if (applied > total + EPS) fail(`The bills add up to ${applied.toFixed(2)}, more than the ${total.toFixed(2)} received`);
  const order = list.map((t, i) => ({ t, i })).sort((a, b) => (TENDER_ORDER[a.t.paymentMode] - TENDER_ORDER[b.t.paymentMode]) || (a.i - b.i));
  // Share the bills out: each part pays what it can, in that order
  const queue = parts.map(p => ({ ...p }));
  const plan = order.map(({ t }) => {
    let left = t.amount; const take = [];
    while (left > EPS && queue.length) {
      const q = queue[0], amt = r2(Math.min(left, q.amount));
      take.push(q.kind === 'opening' ? { opening: true, amount: amt } : { invoice: q.invoice, amount: amt });
      q.amount = r2(q.amount - amt); left = r2(left - amt);
      if (q.amount <= EPS) queue.shift();
    }
    return { t, take, extra: left };
  });
  const extraTotal = r2(plan.reduce((s, x) => s + x.extra, 0));
  const leftover = body.leftover || (body.change && body.change.paymentMode ? 'change' : undefined);
  if (extraTotal > EPS) {
    if (!['advance', 'held', 'change'].includes(leftover))
      fail(`${extraTotal.toFixed(2)} is more than the bills: keep it as advance, hold it for other charges, or give it back as change`);
    if (leftover !== 'advance' && plan.some(x => x.t.paymentMode === 'cheque' && x.extra > EPS))
      fail('The cheques add up to more than the bills. A cheque can\'t give change or be held for charges — keep the extra as advance.');
    if (leftover === 'change') await moneyAccount(body.change || {}, 'the change given back');
  }
  const group = String(new mongoose.Types.ObjectId());
  const done = [];
  try {
    for (const x of plan) {
      if (!x.take.length && !(x.extra > EPS)) continue;
      const rc = await recordPayment(c._id, { ...x.t, date: body.date, note: body.note, reference: x.t.reference || body.reference,
        allocations: x.take, leftover: x.extra > EPS ? leftover : undefined, heldFor: body.heldFor, change: body.change });
      rc.group = group; await rc.save();
      done.push(rc);
    }
  } catch (e) {
    for (const rc of done.reverse()) await undoReceipt(rc, { force: true }).catch(() => {});
    throw e;
  }
  return { group, receipts: done, receiptNo: done.map(r => r.receiptNo).join(', '), amount: total,
    advance: r2(done.reduce((s, r) => s + (r.advance || 0), 0)), held: r2(done.reduce((s, r) => s + (r.held || 0), 0)),
    change: { amount: r2(done.reduce((s, r) => s + ((r.change && r.change.amount) || 0), 0)) }, heldFor: body.heldFor || '',
    cheques: done.filter(r => r.chequeNo).map(r => r.chequeNo) };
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

// ── Credit notes (Accounts → Credit Notes) ──────────────────────────────────────────────────────────
// A return on a bill that was paid leaves credit on the bill (its balance below zero). That credit goes back
// to the customer one of these ways, each a refund receipt (RFND-) linked to the credit note:
//   cash / bank   Dr Accounts Receivable / Cr the till / bank                 (as a refund from Customers → Payment)
//   cheque        Dr Accounts Receivable / Cr Cheques Payable, and our cheque on the Cheques page (postedBy
//                 'refund'); it hits the bank when it clears; cancelled / bounced: the credit is back (refundChequeBack)
//   credit        kept as their credit: the bill's credit moves to Customer.advance (no money moves, nothing posted)
//   bill          used on another of their bills: that bill is paid with it (nothing posted: AR on both sides)
// A walk-in customer has no account, so only cash, bank or cheque.
const PAYB = 'Cheques Payable';

// The figures of each credit note, from its refunds and the bill it is for (two queries for the whole list)
async function creditNoteFigures(asked) {
  const billIds = [...new Set(asked.map(c => String(c.creditNoteFor || '')).filter(Boolean))];
  // every credit note on those bills counts, even ones a filter left out
  const cns = [...asked.filter(c => !c.creditNoteFor), ...(billIds.length ? await Invoice.find({ type: 'credit_note', creditNoteFor: { $in: billIds } }).lean() : [])];
  const ids = cns.map(c => c._id);
  const bills = new Map((await Invoice.find({ _id: { $in: billIds } }).select('invoiceNo total paid credited balance customer').lean()).map(b => [String(b._id), b]));
  const rcs = await CustomerReceipt.find({ creditNote: { $in: ids } }).select('creditNote amount bounced').lean();
  // Several credit notes on one bill share its credit. The newest return is the one that went past what was
  // still owed, so the credit is due on it first
  const left = new Map([...bills].map(([k, b]) => [k, Math.max(0, r2(-b.balance))]));
  const sorted = [...cns].sort((a, b) => new Date(b.date) - new Date(a.date) || String(b._id).localeCompare(String(a._id)));
  const out = new Map();
  for (const cn of sorted) {
    const refunded = r2(rcs.filter(r => String(r.creditNote) === String(cn._id) && !r.bounced).reduce((s, r) => s + r.amount, 0));
    const k = String(cn.creditNoteFor || '');
    const due = Math.max(0, r2(Math.min(r2(cn.total - refunded), left.get(k) || 0)));
    if (left.has(k)) left.set(k, r2(left.get(k) - due));
    const b = bills.get(k);
    out.set(String(cn._id), { refunded, due, offBill: Math.max(0, r2(cn.total - refunded - due)),
      bill: b ? { _id: b._id, invoiceNo: b.invoiceNo, total: r2(b.total), paid: r2(b.paid), credited: r2(b.credited), balance: r2(b.balance) } : null,
      status: due > EPS ? 'due' : refunded > EPS ? 'refunded' : 'offbill' });
  }
  return asked.map(cn => ({ ...(cn.toObject ? cn.toObject() : cn), ...out.get(String(cn._id)) }));
}

// One credit note's figures (its bill's other credit notes count)
async function creditNoteState(cn) {
  return (await creditNoteFigures([cn]))[0];
}

// body: { date, amount, paymentMode: cash | bank | cheque | credit | bill, cashAccount, bankAccount,
//         chequeNo, chequeDate (cheque), invoice (bill), reference, note }
async function refundCreditNote(cnId, body) {
  if (!mongoose.isValidObjectId(cnId)) fail('Invalid ID format');
  const cn = await Invoice.findById(cnId);
  if (!cn || cn.type !== 'credit_note') fail('Credit note not found', 404);
  const bill = cn.creditNoteFor ? await Invoice.findById(cn.creditNoteFor) : null;
  if (!bill) fail(`The bill ${cn.creditNoteForNo || ''} this credit note is for was not found`);
  const st = await creditNoteState(cn);
  if (!(st.due > EPS)) fail(`Nothing is due to refund on ${cn.invoiceNo}: ${st.refunded > EPS ? 'it has been refunded' : `it was taken off what was still owed on ${bill.invoiceNo}`}`);
  const amount = r2(body.amount);
  if (!(amount > 0)) fail('Enter the amount to refund');
  if (amount > st.due + EPS) fail(`Only ${st.due.toFixed(2)} is due to refund on ${cn.invoiceNo}`);
  const date = parseDate(body.date);
  const mode = body.paymentMode;
  const c = bill.customer ? await Customer.findById(bill.customer) : null;
  const name = c ? c.name : (bill.customerName || 'Walk-in Customer');
  if (['credit', 'bill'].includes(mode) && !c) fail('A walk-in customer has no account: refund in cash, by bank transfer or by cheque');
  let money = null, target = null, extra = {};
  if (mode === 'cash' || mode === 'bank') money = await moneyAccount(body, 'the refund');
  else if (mode === 'cheque') {
    const chequeNo = String(body.chequeNo || '').trim();
    if (!chequeNo) fail('Enter the cheque number');
    const chequeDate = body.chequeDate ? new Date(body.chequeDate) : date;
    if (isNaN(chequeDate)) fail('Cheque date is not valid');
    const bank = mongoose.isValidObjectId(body.bankAccount) ? await BankAccount.findById(body.bankAccount) : null;
    if (!bank) fail('Select the bank account the cheque is drawn on');
    money = { mode: 'cheque', acc: null, name: PAYB, type: 'cheque', cheque: { chequeNo, chequeDate, bank } };
  } else if (mode === 'bill') {
    if (!mongoose.isValidObjectId(body.invoice)) fail('Pick the bill to use it on');
    target = await Invoice.findById(body.invoice);
    if (!target || target.type !== 'invoice' || String(target.customer) !== String(c._id)) fail('That bill is not one of this customer\'s invoices');
    if (String(target._id) === String(bill._id)) fail('Pick another bill');
    if (!(r2(target.balance) > EPS)) fail(`${target.invoiceNo} has nothing left to pay`);
    if (amount > r2(target.balance) + EPS) fail(`Only ${r2(target.balance).toFixed(2)} is left to pay on ${target.invoiceNo}`);
    extra = { appliedTo: { invoice: target._id, invoiceNo: target.invoiceNo } };
  } else if (mode !== 'credit') fail('Choose how to refund: cash, bank, cheque, keep as their credit, or use on another bill');

  const how = mode === 'credit' ? { paymentMode: 'credit', accountName: 'Kept as their credit' }
    : mode === 'bill' ? { paymentMode: 'bill', accountName: `Used on ${target.invoiceNo}` }
    : mode === 'cheque' ? { paymentMode: 'cheque', bankAccount: money.cheque.bank._id, accountName: `Cheque #${money.cheque.chequeNo} (${money.cheque.bank.name})` }
    : moneyFields(money);
  const part = { kind: 'invoice', invoice: bill._id, invoiceNo: bill.invoiceNo, amount };
  const rc = await CustomerReceipt.create({ receiptNo: await nextNo('refund'), kind: 'refund', customer: c ? c._id : undefined, customerName: name,
    date, amount, ...how, reference: String(body.reference || '').trim(), note: String(body.note || '').trim(),
    allocations: [part], change: { amount: 0 }, advance: 0, creditNote: cn._id, creditNoteNo: cn.invoiceNo, ...extra });
  try {
    if (money) {
      await postInvoicePart(rc, part, money, -1, date);
      await Ledger.updateMany({ sourceType: 'invoice', sourceId: bill._id, narration: `receipt:${rc._id}` },
        { $set: { reference: cn.invoiceNo, description: `Refund ${cn.invoiceNo} (return on ${bill.invoiceNo}) — ${name} (${rc.receiptNo}${mode === 'cheque' ? ', cheque #' + money.cheque.chequeNo : ''})` } });
      if (mode === 'cheque') {
        const ch = money.cheque;
        const chq = await Cheque.create({ chequeNo: ch.chequeNo, direction: 'issued', amount, date, dueDate: ch.chequeDate, party: name, partyId: c ? c._id : undefined,
          account: ch.bank._id, accountName: ch.bank.name, reference: cn.invoiceNo, status: 'pending', postedBy: 'refund',
          contraAccount: AR.account, contraType: AR.accountType, notes: `receipt:${rc._id}`,
          history: [{ date: new Date(), action: 'created', note: `Refund ${rc.receiptNo} on credit note ${cn.invoiceNo}` }] });
        rc.cheque = chq._id; rc.chequeNo = ch.chequeNo;
      }
    } else {
      // No money moves: the credit on the bill goes to their advance, or pays the other bill
      if (mode === 'bill') { target.paid = r2((target.paid || 0) + amount); await target.save(); }
      else await Customer.updateOne({ _id: c._id }, { $inc: { advance: amount } });
      try { bill.paid = r2((bill.paid || 0) - amount); await bill.save(); }
      catch (e) {
        if (mode === 'bill') { target.paid = r2((target.paid || 0) - amount); await target.save(); }
        else await Customer.updateOne({ _id: c._id }, { $inc: { advance: -amount } });
        await CustomerReceipt.deleteOne({ _id: rc._id });
        throw e;
      }
    }
  } catch (e) {
    if (money) await undoReceipt(rc, { force: true }).catch(() => {});
    else await CustomerReceipt.deleteOne({ _id: rc._id }).catch(() => {});
    throw e;
  }
  await rc.save();
  return rc;
}

// Our refund cheque was cancelled / bounced before it cleared (routes/cheques.js has posted Dr Cheques Payable /
// Cr Accounts Receivable): the credit is back on the bill, the customer is owed it again. The receipt stays, marked.
async function refundChequeBack(chq) {
  const rc = await CustomerReceipt.findOne({ cheque: chq._id, kind: 'refund' });
  if (!rc || rc.bounced) return;
  for (const part of rc.allocations || []) {
    if (part.kind !== 'invoice') continue;
    const inv = await Invoice.findById(part.invoice);
    if (inv) { inv.paid = r2((inv.paid || 0) + part.amount); await inv.save(); }
    if (rc.customer) await Customer.updateOne({ _id: rc.customer }, { $inc: { balance: -part.amount } });
  }
  rc.bounced = true;
  await rc.save();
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
  if (rc.bankReceipt && !opts.fromLink && !opts.force) fail('This came from bank money linked to the customer. Undo it in Banking → To link.');
  if (rc.kind === 'refund' && (rc.paymentMode === 'credit' || rc.paymentMode === 'bill')) return undoMovedCredit(rc, opts);
  if (rc.kind === 'refund' && rc.bounced && !opts.force)
    fail(`Cheque #${rc.chequeNo} of this refund was cancelled or bounced, so the credit is already back on the bill. It stays in the history.`);
  const fromAdvance = rc.paymentMode === 'advance';
  if (rc.cheque && !opts.force) {
    if (rc.bounced) fail(`Cheque #${rc.chequeNo} of this receipt bounced or came back, so its bills are already unpaid again. It stays in History.`);
    const chq = await Cheque.findById(rc.cheque);
    if (chq && chq.status !== 'pending') fail(`Cheque #${chq.chequeNo} of this receipt is already ${chq.status}. Reverse it on the Cheques page first.`);
  }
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
  if (rc.cheque) await Cheque.deleteOne({ _id: rc.cheque, status: 'pending' });
  // Bills paid from advance: the advance comes back
  if (fromAdvance) {
    const used = r2((rc.allocations || []).reduce((s, p) => s + (p.amount || 0), 0));
    if (used) await Customer.updateOne({ _id: rc.customer }, { $inc: { advance: used } });
  }
  await CustomerReceipt.deleteOne({ _id: rc._id });
}

// A credit-note refund kept as their credit, or used on another bill: put the credit back on the bill
async function undoMovedCredit(rc, opts = {}) {
  const amt = r2(rc.amount);
  const part = (rc.allocations || [])[0];
  const posted = part && (await Invoice.exists({ _id: part.invoice }));
  if (rc.paymentMode === 'credit') {
    const c = rc.customer ? await Customer.findById(rc.customer) : null;
    if (c && !opts.force && r2(c.advance) < amt - EPS)
      fail(`${amt.toFixed(2)} was kept as ${c.name}'s credit and some of it has been used since. Undo the payment that used it first.`);
    if (c) await Customer.updateOne({ _id: c._id }, { $inc: { advance: -amt } });
  } else if (rc.appliedTo && rc.appliedTo.invoice) {
    const t = await Invoice.findById(rc.appliedTo.invoice);
    if (t) { t.paid = r2((t.paid || 0) - amt); await t.save(); }
  }
  if (posted) { const inv = await Invoice.findById(part.invoice); inv.paid = r2((inv.paid || 0) + amt); await inv.save(); }
  await CustomerReceipt.deleteOne({ _id: rc._id });
}

async function deleteReceipt(customerId, receiptId) {
  if (!mongoose.isValidObjectId(receiptId)) fail('Invalid ID format');
  const rc = await CustomerReceipt.findById(receiptId);
  if (!rc || String(rc.customer) !== String(customerId)) fail('Receipt not found', 404);
  await undoReceipt(rc);
}

// A cheque from a customer payment bounced, was cancelled / returned, or an endorsed one was dishonoured
// (routes/cheques.js has already put the money back on what the customer owes): the bills, opening
// balance and advance it paid are unpaid again. The receipt stays in History, marked bounced.
async function chequeReturned(chq) {
  const rc = await CustomerReceipt.findOne({ cheque: chq._id });
  if (!rc || rc.bounced) return;
  for (const part of rc.allocations || []) {
    if (part.kind === 'invoice') {
      const inv = await Invoice.findById(part.invoice);
      if (inv) { inv.paid = r2((inv.paid || 0) - part.amount); await inv.save(); }
    } else if (part.kind === 'opening' && part.openingPaymentId) {
      const c = await Customer.findById(rc.customer);
      if (c) await Customer.updateOne({ _id: c._id }, { $set: { openingPayments: (c.openingPayments || []).map(p =>
        String(p._id) === String(part.openingPaymentId) ? { ...(p.toObject ? p.toObject() : p), bounced: true } : p) } });
    }
  }
  if (r2(rc.advance) > 0) await Customer.updateOne({ _id: rc.customer }, { $inc: { advance: -r2(rc.advance) } });
  rc.bounced = true;
  await rc.save();
}

const listReceipts = customerId => CustomerReceipt.find({ customer: customerId }).sort({ date: -1, createdAt: -1 }).lean();

module.exports = { creditNoteFigures, creditNoteState, refundCreditNote, refundChequeBack, undoReceipt, openItems, recordPayment, recordMultiPayment, recordRefund, recordPayout, deleteReceipt, listReceipts, chequeReturned };
