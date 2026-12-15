// Overpayments on a bill (New Invoice: Payment Received more than the total).
//
// The bill only takes its own total. The extra is either
//   kept as advance  a customer payment receipt (utils/customerReceipts.js) with nothing applied: their credit
//   held             money for something else for them (transport, labour…): a HeldMoney record (Expenses page)
//
// Held money in the books:
//   received   Dr the till / bank / Cr Customer Funds Held     sourceType 'held', narration 'held'
//   paid out   Dr Customer Funds Held / Cr the till / bank      sourceType 'held', narration 'held-out:<payout id>'
//              or by our own cheque: Cr Cheques Payable, and an issued cheque on the Cheques page
//              (postedBy 'held'); if it is cancelled / bounces the money is held again (chequeBack)
// The rows carry the bill number as their reference, so the Daily Report shows where the money came from.
const mongoose    = require('mongoose');
const HeldMoney   = require('../models/HeldMoney');
const Ledger      = require('../models/Ledger');
const CashAccount = require('../models/CashAccount');
const BankAccount = require('../models/BankAccount');
const Cheque      = require('../models/Cheque');
const Counter     = require('../models/Counter');
const LedgerAccount   = require('../models/LedgerAccount');
const CustomerReceipt = require('../models/CustomerReceipt');
const Customer        = require('../models/Customer');
const Invoice         = require('../models/Invoice');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.004;
function fail(msg, status = 400) { const e = new Error(msg); e.status = status; throw e; }
const MODEL = { cash: CashAccount, bank: BankAccount };
const HELD = { account: 'Customer Funds Held', accountType: 'liability' };
const PAYB = { account: 'Cheques Payable', accountType: 'cheque' };

async function ensureHeldAccount() {
  await LedgerAccount.updateOne({ name: HELD.account }, { $setOnInsert: { code: 'LIB-003', type: 'liability', isSystem: true,
    description: 'Money customers gave us to pay charges for them (transport, labour…), not yet paid out' } }, { upsert: true });
}

// A cash / bank part → its account (the till or bank must exist)
async function account(p) {
  const id = p.paymentMode === 'cash' ? p.cashAccount : p.bankAccount;
  const acc = MODEL[p.paymentMode] && mongoose.isValidObjectId(id) ? await MODEL[p.paymentMode].findById(id) : null;
  if (!acc) fail(`Select the ${p.paymentMode === 'bank' ? 'bank' : 'cash'} account`);
  return acc;
}
const move = (mode, id, delta) => delta && MODEL[mode] ? MODEL[mode].updateOne({ _id: id }, { $inc: { currentBalance: delta } }) : null;

// Split what was paid into the bill's part and the extra. The extra comes out of the cash / transfer
// parts, last first: a cheque can't be split between the bill and something else.
// parts: [{ paymentMode, cashAccount, bankAccount, amount, … }] → { billParts, extraParts }
function splitOverpay(parts0, total) {
  // each part is one money movement: the bill's share and the extra taken from it keep the same id (bank statement)
  const parts = parts0.map(p => ({ ...p, moneyId: p.moneyId || new mongoose.Types.ObjectId().toString() }));
  const paid = r2(parts.reduce((s, p) => s + p.amount, 0));
  let extra = r2(paid - total);
  if (!(extra > EPS)) return { billParts: parts, extraParts: [] };
  const splittable = r2(parts.filter(p => p.paymentMode === 'cash' || p.paymentMode === 'bank').reduce((s, p) => s + p.amount, 0));
  if (splittable < extra - EPS)
    fail(`The extra ${extra.toFixed(2)} has to come from the cash or transfer part of the payment: a cheque can't be split between the bill and something else. Keep the cheques to the bill amount.`);
  const billParts = parts.map(p => ({ ...p })), extraParts = [];
  for (let i = billParts.length - 1; i >= 0 && extra > EPS; i--) {
    const p = billParts[i];
    if (p.paymentMode !== 'cash' && p.paymentMode !== 'bank') continue;
    const take = r2(Math.min(p.amount, extra));
    p.amount = r2(p.amount - take); extra = r2(extra - take);
    extraParts.unshift({ paymentMode: p.paymentMode, cashAccount: p.cashAccount, bankAccount: p.bankAccount, amount: take, moneyId: p.moneyId });
  }
  return { billParts: billParts.filter(p => p.amount > EPS), extraParts };
}

// Check an overpay choice before anything is saved
function checkOverpay(overpay, customer) {
  const use = overpay && overpay.use;
  if (use !== 'advance' && use !== 'held') fail('Say what the extra money is for: keep it in the customer\'s name, or hold it for another expense of theirs');
  if (use === 'advance' && !customer) fail('Pick the customer to keep the extra in their name (a walk-in customer has no account)');
  const purpose = String((overpay && overpay.purpose) || '').trim();
  if (use === 'held' && !purpose) fail('Enter what the extra money is for (transport, labour…)');
  return { use, purpose };
}

async function nextNo() { return `HOLD-${String(await Counter.next('held-money')).padStart(4, '0')}`; }

// Hold the extra paid on a bill for another expense of the customer's
async function holdFromInvoice(inv, extraParts, purpose, date) {
  await ensureHeldAccount();
  const received = [];
  for (const p of extraParts) { const acc = await account(p); received.push({ paymentMode: p.paymentMode, cashAccount: p.paymentMode === 'cash' ? acc._id : undefined,
    bankAccount: p.paymentMode === 'bank' ? acc._id : undefined, accountName: acc.name, amount: p.amount, moneyId: p.moneyId }); }
  const amount = r2(received.reduce((s, p) => s + p.amount, 0));
  const h = await HeldMoney.create({ heldNo: await nextNo(), invoice: inv._id, invoiceNo: inv.invoiceNo, customer: inv.customer || undefined,
    customerName: inv.customerName || 'Walk-in Customer', date, amount, purpose, received, payouts: [], paidOut: 0 });
  const base = { date, reference: inv.invoiceNo, sourceType: 'held', sourceId: h._id, narration: 'held',
    description: `Overpayment on ${inv.invoiceNo} — held for ${purpose} (${h.customerName})` };
  for (const p of received) {
    await move(p.paymentMode, p.cashAccount || p.bankAccount, p.amount);
    const mid = p.moneyId ? { moneyId: p.moneyId } : {};
    await Ledger.insertMany([{ ...base, ...mid, account: p.accountName, accountType: p.paymentMode, debit: p.amount, credit: 0 },
      { ...base, ...mid, ...HELD, debit: 0, credit: p.amount }]);
  }
  return h;
}

// Keep the extra paid on a bill in the customer's name (advance credit, Customers → Payment)
async function advanceFromInvoice(inv, extraParts, date) {
  const { recordPayment } = require('./customerReceipts');
  const done = [];
  for (const p of extraParts) {
    const rc = await recordPayment(inv.customer, { date, amount: p.amount, paymentMode: p.paymentMode, cashAccount: p.cashAccount, bankAccount: p.bankAccount,
      allocations: [], leftover: 'advance', reference: inv.invoiceNo, note: `Overpayment on ${inv.invoiceNo}` });
    rc.overpayOf = inv._id; await rc.save();
    // the Daily Report lists it with the bill it was paid on
    await Ledger.updateMany({ sourceType: 'receipt', sourceId: rc._id, narration: 'advance' },
      { $set: { reference: inv.invoiceNo, description: `Overpayment on ${inv.invoiceNo} — kept as advance for ${rc.customerName} (${rc.receiptNo})`, ...(p.moneyId ? { moneyId: p.moneyId } : {}) } });
    done.push(rc);
  }
  return done;
}

// Held money goes: the money comes back out of the till / bank it came into, and its ledger rows go
async function removeHeld(h) {
  for (const p of h.received) await move(p.paymentMode, p.cashAccount || p.bankAccount, -p.amount);
  await Ledger.deleteMany({ sourceType: 'held', sourceId: h._id });
  await HeldMoney.deleteOne({ _id: h._id });
}

// Deleting a bill: its held money goes too, if none of it was paid out
async function removeForInvoice(inv) {
  const list = await HeldMoney.find({ invoice: inv._id });
  if (list.some(h => (h.payouts || []).length)) fail(`Money held from this bill (${list.find(h => h.payouts.length).heldNo}) has been paid out. Undo those pay-outs first (Expenses → Customer money held).`);
  const kept = await CustomerReceipt.findOne({ overpayOf: inv._id }).select('receiptNo');
  if (kept) fail(`The extra paid on this bill was kept as advance on receipt ${kept.receiptNo}. Undo it first (Customers → Payment → History).`);
  for (const h of list) await removeHeld(h);
}

// The extra paid on top of the bill with one payment (the invoice's cash / bank ledger row): money held
// or kept as advance from the same bill, on the same day, that came into the same till / bank.
// A cheque is never split, so a cheque payment has no extra.
const dayOf = d => new Date(d).toISOString().slice(0, 10);
// Which payment an extra came with. It is saved in the same go, just after its payment, into the same account:
//   both tagged with one moneyId (since Dec 2026) → that decides;
//   else saved within 2 minutes after the payment row (a payment undone and taken again the same day is a
//   different row, saved later, so money held with the undone one is not counted as the new one's);
//   records with no save times: the same day.
const t = d => (d ? new Date(d).getTime() : NaN);
// pays: the bill's payment rows into that account (the nearest one saved before the extra is the one)
function cameWith(x, xMoneyIds, row, pays = []) {
  if (xMoneyIds.length) return !!row.moneyId && xMoneyIds.includes(row.moneyId);
  const gap = t(x.createdAt) - t(row.createdAt);
  if (!isNaN(gap)) return gap >= -1000 && gap <= 120000
    && !pays.some(o => String(o._id) !== String(row._id) && t(o.createdAt) > t(row.createdAt) && t(o.createdAt) - t(x.createdAt) <= 1000);
  return dayOf(x.date) === dayOf(row.date);
}
const heldMoneyIds = async ids => {
  const by = {};
  for (const r of await Ledger.find({ sourceType: 'held', sourceId: { $in: ids }, narration: 'held' }).select('sourceId moneyId').lean())
    if (r.moneyId) (by[String(r.sourceId)] = by[String(r.sourceId)] || []).push(r.moneyId);
  return by;
};
async function extrasOfPayment(inv, row) {
  const out = { held: [], kept: [] };
  if (!['cash', 'bank'].includes(row.accountType)) return out;
  const helds = (await HeldMoney.find({ invoice: inv._id })).filter(h => !h.bankReceipt && (h.received || []).some(p => p.accountName === row.account));
  const mids = await heldMoneyIds(helds.map(h => h._id));
  const pays = (await Ledger.find({ sourceType: 'invoice', sourceId: inv._id, account: row.account, debit: { $gt: 0 } }).select('createdAt accountType narration debit').lean()).filter(isPayRow);
  for (const h of helds) if (cameWith(h, mids[String(h._id)] || [], row, pays)) out.held.push(h);
  for (const rc of await CustomerReceipt.find({ overpayOf: inv._id })) {
    const rows = await Ledger.find({ sourceType: 'receipt', sourceId: rc._id, account: row.account }).select('moneyId').lean();
    if (rows.length && cameWith(rc, rows.map(r => r.moneyId).filter(Boolean), row, pays)) out.kept.push(rc);
  }
  return out;
}
// Undoing that payment: refuse (changing nothing) if any of the extra was paid out / used; otherwise it goes too
async function checkExtrasRemovable(ex) {
  const paid = ex.held.find(h => (h.payouts || []).length);
  if (paid) fail(`${r2(paid.amount).toFixed(2)} of this payment is held for ${paid.purpose} (${paid.heldNo}) and some of it has been paid out. Undo those pay-outs first (Expenses → Customer money held).`);
  for (const rc of ex.kept) {
    const c = await Customer.findById(rc.customer);
    if (c && r2(c.advance) < r2(rc.advance) - EPS) fail(`${r2(rc.advance).toFixed(2)} of this payment was kept as advance (${rc.receiptNo}) and some of it has been used since. Undo the payment that used it first (Customers → Payment → History).`);
  }
}
async function removeExtras(ex) {
  const { undoReceipt } = require('./customerReceipts');
  for (const rc of ex.kept) await undoReceipt(rc);
  for (const h of ex.held) await removeHeld(h);
}

// Held money left behind: its bill was deleted, or the payment it came with was undone (before undo took
// the held money with it). Held money always comes in with a payment on the bill (cameWith); a payment
// taken again afterwards, even the same day, has its own held money.
const isPayRow = r => r.debit > 0 && ['cash', 'bank', 'cheque'].includes(r.accountType) && !/^(receipt|bankrcpt):/.test(r.narration || '');
async function markLeftovers(list) {
  const fromBills = list.filter(h => h.invoice && !h.bankReceipt);
  if (!fromBills.length) return new Set();
  const ids = [...new Set(fromBills.map(h => String(h.invoice)))];
  const [bills, rows, mids] = await Promise.all([
    Invoice.find({ _id: { $in: ids } }).select('_id').lean(),
    Ledger.find({ sourceType: 'invoice', sourceId: { $in: ids }, debit: { $gt: 0 } }).select('sourceId date debit accountType account narration createdAt moneyId').lean(),
    heldMoneyIds(fromBills.map(h => h._id))
  ]);
  const alive = new Set(bills.map(b => String(b._id)));
  const pays = rows.filter(isPayRow);
  return new Set(fromBills.filter(h => {
    if (!alive.has(String(h.invoice))) return true;
    return !(h.received || []).some(p => {
      const same = pays.filter(r => String(r.sourceId) === String(h.invoice) && r.account === p.accountName);
      return same.some(r => cameWith(h, mids[String(h._id)] || [], r, same));
    });
  }).map(h => String(h._id)));
}
// Remove left-behind held money: the money comes back out of the till / bank, the books follow
async function removeLeftover(id) {
  const h = await load(id);
  if (!(await markLeftovers([h])).has(String(h._id))) fail(`The payment ${h.heldNo} came with is still on ${h.invoiceNo}. Undo that payment instead (open the bill → Payments → Undo).`);
  if ((h.payouts || []).some(p => !p.returned)) fail(`Some of ${h.heldNo} has been paid out. Undo those pay-outs first.`);
  await removeHeld(h);
  return { removed: h.heldNo };
}

async function load(id) {
  if (!mongoose.isValidObjectId(id)) fail('Invalid ID format');
  const h = await HeldMoney.findById(id);
  if (!h) fail('Not found', 404);
  return h;
}
const recount = h => { h.paidOut = r2((h.payouts || []).filter(p => !p.returned).reduce((s, p) => s + p.amount, 0)); };

// Pay (part of) the held money out: body { date, amount, paymentMode: cash | bank | cheque, cashAccount, bankAccount,
// chequeNo, chequeDate, paidTo, note }
async function payout(id, body) {
  const h = await load(id);
  const amount = r2(body.amount);
  if (!(amount > 0)) fail('Enter the amount paid out');
  const left = r2(h.amount - h.paidOut);
  if (amount > left + EPS) fail(`Only ${left.toFixed(2)} of this money is still held`);
  const date = body.date ? new Date(body.date) : new Date();
  if (isNaN(date)) fail('Date is not valid');
  const mode = body.paymentMode;
  if (!['cash', 'bank', 'cheque'].includes(mode)) fail('Choose cash, bank transfer or cheque');
  const paidTo = String(body.paidTo || '').trim(), note = String(body.note || '').trim();
  const p = { _id: new mongoose.Types.ObjectId(), date, amount, paymentMode: mode, paidTo, note };
  let moneySide;
  if (mode === 'cheque') {
    const chequeNo = String(body.chequeNo || '').trim();
    if (!chequeNo) fail('Enter the cheque number');
    const due = body.chequeDate ? new Date(body.chequeDate) : date;
    if (isNaN(due)) fail('Cheque date is not valid');
    const chq = await Cheque.create({ chequeNo, direction: 'issued', amount, date, dueDate: due, party: paidTo || `${h.purpose} for ${h.customerName}`,
      reference: h.invoiceNo, status: 'pending', postedBy: 'held', contraAccount: HELD.account, contraType: HELD.accountType,
      notes: `held:${h._id}:${p._id}`, history: [{ date: new Date(), action: 'created', note: `${h.purpose} for ${h.customerName} (${h.invoiceNo})` }] });
    Object.assign(p, { cheque: chq._id, chequeNo, accountName: `Cheque #${chequeNo}` });
    moneySide = PAYB;
  } else {
    const acc = await account({ ...body, paymentMode: mode });
    Object.assign(p, { cashAccount: mode === 'cash' ? acc._id : undefined, bankAccount: mode === 'bank' ? acc._id : undefined, accountName: acc.name });
    moneySide = { account: acc.name, accountType: mode };
    await move(mode, acc._id, -amount);
  }
  await ensureHeldAccount();
  const base = { date, reference: h.invoiceNo, sourceType: 'held', sourceId: h._id, narration: `held-out:${p._id}`,
    description: `${h.purpose} paid${paidTo ? ' to ' + paidTo : ''} for ${h.customerName} (from ${h.invoiceNo})` };
  await Ledger.insertMany([{ ...base, ...HELD, debit: amount, credit: 0 }, { ...base, ...moneySide, debit: 0, credit: amount }]);
  h.payouts.push(p); recount(h);
  await h.save();
  return h;
}

// Undo a pay-out (a cheque only while it hasn't cleared)
async function deletePayout(id, payoutId) {
  const h = await load(id);
  const p = (h.payouts || []).find(x => String(x._id) === String(payoutId));
  if (!p) fail('Pay-out not found', 404);
  if (p.returned) fail(`Cheque #${p.chequeNo} was cancelled / bounced, so this money is already held again. It stays on the list as a record.`);
  if (p.cheque) {
    const chq = await Cheque.findById(p.cheque);
    if (chq && chq.status !== 'pending') fail(`Cheque #${chq.chequeNo} is already ${chq.status}. It can't be undone here.`);
    if (chq) await Cheque.deleteOne({ _id: chq._id });
  } else await move(p.paymentMode, p.cashAccount || p.bankAccount, p.amount);
  await Ledger.deleteMany({ sourceType: 'held', sourceId: h._id, narration: `held-out:${p._id}` });
  h.payouts = h.payouts.filter(x => String(x._id) !== String(p._id)); recount(h);
  await h.save();
  return h;
}

// Our cheque for a pay-out was cancelled / bounced: the money is held again
async function chequeBack(chq) {
  const m = /^held:([a-f0-9]{24}):([a-f0-9]{24})$/.exec(chq.notes || '');
  if (!m) return;
  const h = await HeldMoney.findById(m[1]);
  const p = h && (h.payouts || []).find(x => String(x._id) === m[2]);
  if (!p) return;
  p.returned = true; recount(h);
  if (h.markModified) h.markModified('payouts');
  await h.save();
}

module.exports = { splitOverpay, checkOverpay, holdFromInvoice, advanceFromInvoice, removeForInvoice, extrasOfPayment, checkExtrasRemovable, removeExtras, markLeftovers, removeLeftover, payout, deletePayout, chequeBack };
