// Statement of account for one customer or supplier, built from the ledger so every
// payment, credit note, bounced cheque and endorsement appears on its own date.
//
// Only rows we can positively tie to the party are used:
//   Customer — Accounts Receivable rows of their invoices / credit notes (raise, payments),
//              and of cheques received from them (partyId) or against their invoices.
//   Supplier — Accounts Payable rows of their purchases (raise, payment stages),
//              of cheques issued to them (partyId) or against their purchases,
//              and of received cheques endorsed to them.
// Expenses posted to Accounts Payable carry only a free-text vendor, so they are left out.
const Ledger   = require('../models/Ledger');
const Invoice  = require('../models/Invoice');
const Purchase = require('../models/Purchase');
const Cheque   = require('../models/Cheque');
const { openingDue } = require('./customerOpening');
const CustomerReceipt = require('../models/CustomerReceipt');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

// from / to are YYYY-MM-DD (to is inclusive, end of day — same convention as the other list routes)
function range(q) {
  const from = q.from ? new Date(q.from) : null;
  let to = null;
  if (q.to) { to = new Date(q.to); to.setHours(23, 59, 59, 999); }
  return { from: from && !isNaN(from) ? from : null, to: to && !isNaN(to) ? to : null };
}

function rowType(e, docs) {
  if (e.sourceType === 'cheque') return 'Cheque';
  if (e.sourceType === 'receipt') return e.credit > 0 ? 'Advance received' : 'Advance refund';
  if (e.sourceType === 'customer') return e.narration === 'opening' ? 'Opening balance' : e.credit > 0 ? 'Payment' : 'Refund';
  const doc = docs.get(String(e.sourceId));
  if (doc && doc.type === 'credit_note') return 'Credit note';
  if (e.sourceType === 'invoice' && /^receipt:/.test(e.narration || '')) return e.debit > 0 ? 'Refund' : 'Payment';
  if (e.sourceType === 'invoice') return e.debit > 0 ? 'Invoice' : 'Payment';
  if (e.sourceType === 'purchase') return e.credit > 0 ? 'Purchase' : 'Payment';
  return 'Entry';
}

// sign: +1 when a debit raises the balance (customer owes us), -1 when a credit does (we owe supplier)
async function build({ account, sign, sources, docs, from, to, systemBalance }) {
  const all = await Ledger.find({ account, $or: sources }).sort({ date: 1, createdAt: 1 }).lean();
  const amt = e => sign * ((e.debit || 0) - (e.credit || 0));
  let opening = 0, balance = 0, allTime = 0;
  const rows = [];
  const totals = { debit: 0, credit: 0 };
  for (const e of all) {
    allTime += amt(e);
    if (to && e.date > to) continue;
    if (from && e.date < from) { opening += amt(e); continue; }
    if (!rows.length) balance = opening;
    balance += amt(e);
    totals.debit += e.debit || 0;
    totals.credit += e.credit || 0;
    rows.push({ date: e.date, type: rowType(e, docs), ref: e.reference || '', description: e.description || '',
      debit: r2(e.debit), credit: r2(e.credit), balance: r2(balance) });
  }
  const closing = rows.length ? balance : opening;
  return {
    opening: r2(opening), rows, closing: r2(closing),
    totals: { debit: r2(totals.debit), credit: r2(totals.credit) },
    allTimeBalance: r2(allTime), systemBalance: r2(systemBalance),
    matches: Math.abs(r2(allTime) - r2(systemBalance)) < 0.01,
  };
}

async function customerStatement(customer, q) {
  const { from, to } = range(q);
  const docs = await Invoice.find({ customer: customer._id, type: { $in: ['invoice', 'credit_note'] } })
    .select('_id type balance total date dueDate invoiceNo').lean();
  const docMap = new Map(docs.map(d => [String(d._id), d]));
  const invIds = docs.filter(d => d.type === 'invoice').map(d => d._id);
  const chqIds = (await Cheque.find({ direction: 'received', $or: [{ partyId: customer._id }, { invoice: { $in: invIds } }] }).select('_id').lean()).map(c => c._id);
  const open = docs.filter(d => d.type === 'invoice');
  const rcptIds = (await CustomerReceipt.find({ customer: customer._id }).select('_id').lean()).map(r => r._id);
  const out = await build({
    account: 'Accounts Receivable', sign: 1, docs: docMap, from, to,
    sources: [{ sourceType: 'invoice', sourceId: { $in: docs.map(d => d._id) } }, { sourceType: 'cheque', sourceId: { $in: chqIds } },
      // Opening balance and the money received / paid back on it (utils/customerOpening.js)
      { sourceType: 'customer', sourceId: { $in: [customer._id, ...(customer.openingPayments || []).map(p => p._id)] } },
      // Advances kept from overpayments, and advances paid back (utils/customerReceipts.js)
      { sourceType: 'receipt', sourceId: { $in: rcptIds } }],
    systemBalance: open.reduce((s, d) => s + (d.balance || 0), 0) + openingDue(customer) - r2(customer.advance),
  });
  // Ageing of what is still unpaid today, by days since each invoice fell due (due date, else invoice date)
  const now = Date.now(), ageing = { current: 0, d30: 0, d60: 0, d90: 0 };
  for (const d of open) {
    if (!(d.balance > 0.004)) continue;
    const days = (now - new Date(d.dueDate || d.date).getTime()) / 86400000;
    ageing[days >= 90 ? 'd90' : days >= 60 ? 'd60' : days >= 30 ? 'd30' : 'current'] += d.balance;
  }
  // What is left of a brought-forward balance they owe us is counted from its date
  const obDue = openingDue(customer);
  if (obDue > 0.004) {
    const days = (now - new Date(customer.openingBalanceDate || customer.createdAt || now).getTime()) / 86400000;
    ageing[days >= 90 ? 'd90' : days >= 60 ? 'd60' : days >= 30 ? 'd30' : 'current'] += obDue;
  }
  for (const k of Object.keys(ageing)) ageing[k] = r2(ageing[k]);
  return { party: { name: customer.name, address: customer.address || '', phone: customer.phone || '', email: customer.email || '', tin: customer.tin || '' },
    from: q.from || null, to: q.to || null, ...out, ageing };
}

async function supplierStatement(supplier, q) {
  const { from, to } = range(q);
  const pos = await Purchase.find({ supplier: supplier._id }).select('_id balance').lean();
  const poIds = pos.map(p => p._id);
  const chqIds = (await Cheque.find({ $or: [
    { direction: 'issued', $or: [{ partyId: supplier._id }, { purchase: { $in: poIds } }] },
    { direction: 'received', $or: [{ 'endorsement.supplier': supplier._id }, { 'endorsement.purchase': { $in: poIds } }] },
  ] }).select('_id').lean()).map(c => c._id);
  const out = await build({
    account: 'Accounts Payable', sign: -1, docs: new Map(), from, to,
    sources: [{ sourceType: 'purchase', sourceId: { $in: poIds } }, { sourceType: 'cheque', sourceId: { $in: chqIds } }],
    systemBalance: pos.reduce((s, p) => s + (p.balance || 0), 0),
  });
  return { party: { name: supplier.name, address: supplier.address || '', phone: supplier.phone || '', email: supplier.email || '' },
    from: q.from || null, to: q.to || null, ...out };
}

module.exports = { customerStatement, supplierStatement };
