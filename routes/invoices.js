const router  = require('express').Router();
const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const Product = require('../models/Product');
const Ledger  = require('../models/Ledger');
const CashAccount = require('../models/CashAccount');
const BankAccount = require('../models/BankAccount');
const Customer    = require('../models/Customer');
const InvoiceType = require('../models/InvoiceType');
const Counter     = require('../models/Counter');
const Settings    = require('../models/Settings');
const Cheque      = require('../models/Cheque');
const BankStatementLine = require('../models/BankStatementLine');
const CustomerReceipt = require('../models/CustomerReceipt');
const BankReceipt = require('../models/BankReceipt');
const { formatIrd } = require('../utils/irdNumbering');
const numbering = require('../utils/invoiceNumbering');
const { loadTaxMap, saleTaxRows } = require('../utils/taxAccounts');
const heldMoney = require('../utils/heldMoney');
const { requirePermission, hasPermission, noAccess } = require('../middleware/auth');
const escapeRegex = require('../utils/escapeRegex');
// Invoices, Proformas and Undelivered each have their own switch (Users screen)
const listPermission = (req, res, next) => requirePermission(
  req.query.undelivered === 'true' ? 'undelivered' : req.query.type === 'proforma' ? 'proformas' : 'invoices')(req, res, next);
const createPermission = (req, res, next) => requirePermission(req.body.type === 'proforma' ? 'proformas' : 'invoices')(req, res, next);

const DOC_PREFIX = { proforma: 'PRO', invoice: 'INV' };

// Atomic sequential number for Proforma docs (never skips/repeats under concurrency)
async function generateProformaNumber(type) {
  const seq = await Counter.next(type); // key: 'proforma'
  return `${DOC_PREFIX[type]}-${String(seq).padStart(4, '0')}`;
}

async function generateInvoiceNumber(typeId, date) {
  // A starting number typed in Invoice Settings can land on a number an older (manual or imported)
  // invoice already has: skip over any number that is taken rather than fail on save
  for (let i = 0; i < 200; i++) {
    const no = await nextInvoiceNumber(typeId, date, i);
    if (!(await Invoice.exists({ invoiceNo: no }))) return no;
  }
  throw new Error('Could not find a free invoice number — check the next number in Invoice Settings');
}

async function nextInvoiceNumber(typeId, date, attempt = 0) {
  // ── Optional IRD Gazette numbering (YYMMM_QQQQ_XXXXX) — only applies to final Invoices, only when
  // the global setting is enabled AND the selected Invoice Type has it turned on (default: on) ──
  const settings = await Settings.getSingleton();
  let useIrd = true;
  let typeDoc = null;
  if (typeId) {
    typeDoc = await InvoiceType.findById(typeId);
    if (typeDoc && typeDoc.useIrdNumbering === false) useIrd = false;
  }
  if (settings.irdNumberingEnabled && settings.irdBranchCode && useIrd) {
    // safe under concurrent invoice creation; restarts each year if Invoice Settings says so
    const seq = await numbering.takeIrdSerial(settings.irdBranchCode, settings.irdResetCycle, date);
    const num = formatIrd(settings, date, seq);   // e.g. 26JUL_HQ01_00001 or 26_JUL_HQ01_0001 (Invoice Settings)
    if (num.length > 40) throw new Error(`Generated IRD invoice number exceeds 40 characters: ${num}`);
    return num;
  }

  // ── Standard numbering INV-0001: one after the last, or the starting number set in Invoice Settings ──
  if (!typeId || !typeDoc) {
    // Only real INV-#### invoices: a credit note (RET-INV-0001) or proforma (PRO-0001) created
    // in between used to give "INV-0NaN" or reuse an existing number
    const last = await Invoice.findOne({ invoiceType: null, type: { $nin: ['proforma', 'credit_note'] }, invoiceNo: /^INV-\d+$/ }).sort({ createdAt: -1 });
    const n = Math.max(last ? parseInt(last.invoiceNo.split('-')[1] || 0) + 1 : 1, Number(settings.invoiceStartNumber) || 1) + attempt;
    return `INV-${String(n).padStart(4,'0')}`;
  }
  // ── Invoice Type numbering PREFIX-DD/MM/YYYY-0001 with its reset cycle (utils/invoiceNumbering.js) ──
  return numbering.takeNumber(typeDoc._id, date);
}

function calcTaxes(items, taxInclusive) {
  // businessTax=true: calculated for IRD records only, NOT added to invoice total, NOT shown to customer
  // businessTax=false: customer's tax, included in price (inclusive) or added on top (exclusive)
  let subtotal = 0, totalTax = 0, businessTaxTotal = 0;
  const breakdown = {};
  for (const item of items) {
    item.lineSubtotal = (item.qty || 0) * (item.unitPrice || 0);
    const custTaxes = (item.taxLines||[]).filter(tl => !tl.businessTax);
    const bizTaxes  = (item.taxLines||[]).filter(tl =>  tl.businessTax);
    const normal    = custTaxes.filter(tl => !(tl.reducedBy && tl.reducedBy.length));
    const reduced   = custTaxes.filter(tl =>   tl.reducedBy && tl.reducedBy.length);
    let cTax = 0, bTax = 0;
    if (taxInclusive) {
      const embRate = custTaxes.reduce((s,tl) => s+tl.rate, 0);
      const net = embRate ? item.lineSubtotal / (1 + embRate/100) : item.lineSubtotal;
      for (const tl of custTaxes) {
        tl.amount = net*(tl.rate/100); cTax += tl.amount;
        breakdown[tl.taxCode] = { taxCode:tl.taxCode, taxName:tl.taxName, rate:tl.rate, businessTax:false, amount:(breakdown[tl.taxCode]?.amount||0)+tl.amount };
      }
      for (const tl of bizTaxes) {
        const p1  = custTaxes.reduce((s,t)=>s+t.amount, 0);
        const sub = (tl.reducedBy||[]).reduce((s,c)=>{ const f=custTaxes.find(t=>t.taxCode===c); return s+(f?f.amount:0); }, 0);
        tl.amount = Math.max(0,(net+p1)-sub)*(tl.rate/100); bTax += tl.amount;
        breakdown[tl.taxCode] = { taxCode:tl.taxCode, taxName:tl.taxName, rate:tl.rate, businessTax:true, amount:(breakdown[tl.taxCode]?.amount||0)+tl.amount };
      }
      item.lineTotal = item.lineSubtotal;
    } else {
      for (const tl of normal) {
        tl.amount = item.lineSubtotal*(tl.rate/100); cTax += tl.amount;
        breakdown[tl.taxCode] = { taxCode:tl.taxCode, taxName:tl.taxName, rate:tl.rate, businessTax:false, amount:(breakdown[tl.taxCode]?.amount||0)+tl.amount };
      }
      for (const tl of reduced) {
        const p1  = normal.reduce((s,t)=>s+t.amount, 0);
        const sub = (tl.reducedBy||[]).reduce((s,c)=>{ const f=normal.find(t=>t.taxCode===c); return s+(f?f.amount:0); }, 0);
        tl.amount = Math.max(0,(item.lineSubtotal+p1)-sub)*(tl.rate/100); cTax += tl.amount;
        breakdown[tl.taxCode] = { taxCode:tl.taxCode, taxName:tl.taxName, rate:tl.rate, businessTax:false, amount:(breakdown[tl.taxCode]?.amount||0)+tl.amount };
      }
      for (const tl of bizTaxes) {
        const p1  = [...normal,...reduced].reduce((s,t)=>s+t.amount, 0);
        const sub = (tl.reducedBy||[]).reduce((s,c)=>{ const f=[...normal,...reduced].find(t=>t.taxCode===c); return s+(f?f.amount:0); }, 0);
        tl.amount = Math.max(0,(item.lineSubtotal+p1)-sub)*(tl.rate/100); bTax += tl.amount;
        breakdown[tl.taxCode] = { taxCode:tl.taxCode, taxName:tl.taxName, rate:tl.rate, businessTax:true, amount:(breakdown[tl.taxCode]?.amount||0)+tl.amount };
      }
      item.lineTotal = item.lineSubtotal + cTax;
    }
    item.taxAmount = cTax + bTax;
    item.customerTaxAmount = cTax;
    item.businessTaxAmount = bTax;
    subtotal += item.lineSubtotal; totalTax += cTax; businessTaxTotal += bTax;
  }
  return { subtotal, totalTax, businessTaxTotal, breakdown: Object.values(breakdown) };
}

// ── Ledger helpers ──────────────────────────────────────────────────────────
// Raising an invoice: Dr AR (total) = Cr Sales (net of discount and customer tax) + Cr customer tax payables.
// Business taxes (SSCL etc.) are the store's own cost: Dr its cost account, Cr its tax account.
// Tax accounts come from Setup → Tax Rates (utils/taxAccounts.js).
function invoiceRaiseEntries(inv, breakdown, desc, taxMap) {
  const base = { date: inv.date, description: desc, reference: inv.invoiceNo, sourceType: 'invoice', sourceId: inv._id };
  const custTax = breakdown.filter(t => !t.businessTax).reduce((s, t) => s + (t.amount || 0), 0);
  const le = [
    { ...base, account: 'Accounts Receivable', accountType: 'receivable', debit: inv.total, credit: 0 },
    { ...base, account: 'Sales Revenue', accountType: 'revenue', debit: 0, credit: inv.total - custTax },
  ];
  for (const tl of breakdown.filter(t => t.amount))
    le.push(...saleTaxRows(taxMap, tl, { ...base, description: `${tl.taxCode} on ${inv.invoiceNo}` }));
  return le;
}

// Validate a payment's destination before anything is written
function paymentError(p) {
  if (!(Number(p.amount) > 0)) return null;
  if (p.paymentMode === 'bank' && !p.bankAccount) return 'Select the bank account the payment went into';
  if ((p.paymentMode || 'cash') === 'cash' && !p.cashAccount) return 'Select the cash account the payment went into';
  if (!['cash', 'bank', 'cheque'].includes(p.paymentMode || 'cash')) return 'Choose cash, bank or cheque for the payment';
  if (p.paymentMode === 'cheque' && !p.chequeNo) return 'Cheque number is required for cheque payments';
  return null;
}

// A payment split over several parts (cash, cheques, transfers to different banks): each part is checked
// (account exists, cheque number given) before anything is written. Returns the parts with amounts rounded.
async function checkPayments(list, maxTotal, what) {
  if (!Array.isArray(list)) return null;
  const parts = list.map(p => ({ ...p, amount: Math.round((Number(p && p.amount) || 0) * 100) / 100 })).filter(p => p.amount > 0);
  if (!parts.length) return [];
  for (const p of parts) {
    const pe = paymentError(p);
    if (pe) throw Object.assign(new Error(pe), { status: 400 });
    if (p.paymentMode === 'bank' && !(mongoose.isValidObjectId(p.bankAccount) && await BankAccount.exists({ _id: p.bankAccount })))
      throw Object.assign(new Error('Bank account not found'), { status: 400 });
    if ((p.paymentMode || 'cash') === 'cash' && !(mongoose.isValidObjectId(p.cashAccount) && await CashAccount.exists({ _id: p.cashAccount })))
      throw Object.assign(new Error('Cash account not found'), { status: 400 });
  }
  const total = Math.round(parts.reduce((s, p) => s + p.amount, 0) * 100) / 100;
  if (total > maxTotal + 0.004)
    throw Object.assign(new Error(`The payments add up to ${total.toFixed(2)}, more than the ${maxTotal.toFixed(2)} ${what}. For more than the bill, use Customers → Payment (advance / change).`), { status: 400 });
  return parts;
}

// Receive a payment against an invoice: Dr the actual cash/bank account (or Cheques Receivable), Cr AR.
// A cheque payment also creates a Cheque record (pending, in hand) so it can be deposited or endorsed later.
async function receivePayment(inv, p) {
  const pay = Number(p.amount) || 0;
  if (pay <= 0) return;
  const date = p.date || new Date();
  let account = 'Cash', accountType = 'cash';
  if (p.paymentMode === 'bank') {
    const acc = await BankAccount.findByIdAndUpdate(p.bankAccount, { $inc: { currentBalance: pay } });
    if (!acc) throw new Error('Bank account not found');
    account = acc.name; accountType = 'bank';
  } else if (p.paymentMode === 'cheque') {
    await Cheque.create({
      chequeNo: p.chequeNo, direction: 'received', amount: pay,
      date, dueDate: p.chequeDate || date,
      party: inv.customerName || 'Customer', partyId: inv.customer,
      drawer: p.drawer || '', bank: p.chequeBank || '', branch: p.chequeBranch || '',
      reference: inv.invoiceNo, invoice: inv._id, status: 'pending', postedBy: 'invoice'
    });
    account = 'Cheques Receivable'; accountType = 'cheque';
  } else {
    const acc = await CashAccount.findByIdAndUpdate(p.cashAccount, { $inc: { currentBalance: pay } });
    if (!acc) throw new Error('Cash account not found');
    account = acc.name;
  }
  const base = { date, description: `Payment ${inv.invoiceNo}`, reference: inv.invoiceNo, sourceType: 'invoice', sourceId: inv._id,
    ...(p.moneyId ? { moneyId: p.moneyId } : {}) };   // the same transfer as money held / kept as advance with it
  await Ledger.insertMany([
    { ...base, account, accountType, debit: pay, credit: 0 },
    { ...base, account: 'Accounts Receivable', accountType: 'receivable', debit: 0, credit: pay },
  ]);
}

// Mark each line with its product's current "track stock" setting (false for services etc.)
// Whether a tax is the store's own (SSCL: Dr cost, Cr tax account, not on the bill) comes from
// Setup → Tax Rates, not from what the screen sent; so it always posts to the right accounts
async function stampTaxFlags(items) {
  const map = await loadTaxMap();
  for (const i of items || []) for (const tl of i.taxLines || []) {
    const t = map[tl.taxCode]; if (!t) continue;
    tl.businessTax = t.businessTax;
  }
  return map;
}

async function stampTrackStock(items) {
  const ids = (items || []).filter(i => i.product).map(i => i.product);
  const untracked = new Set((await Product.find({ _id: { $in: ids }, trackStock: false }, '_id')).map(p => String(p._id)));
  for (const i of items || []) i.trackStock = !(i.product && untracked.has(String(i.product)));
}

// Undo stock deduction for qty of an invoice line (mirror of the sale-time logic).
// A negative qty takes stock back out (deleting a credit note that restocked a return).
async function restoreStock(item, qty) {
  if (!item.product || !qty || item.trackStock === false) return;
  const prod = await Product.findById(item.product);
  if (!prod) return;
  if (item.looseMode && prod.allowLoose && prod.looseConversion > 0) {
    const totalLoose = (prod.looseStock || 0) + qty;
    const bags = Math.floor(totalLoose / prod.looseConversion);
    await Product.findByIdAndUpdate(item.product, { $inc: { stock: bags }, $set: { looseStock: totalLoose - bags * prod.looseConversion } });
  } else if (item.location) {
    await Product.findByIdAndUpdate(item.product,
      { $inc: { stock: qty, [`locationStock.$[el].stock`]: qty } },
      { arrayFilters: [{ 'el.location': item.location }] });
  } else {
    await Product.findByIdAndUpdate(item.product, { $inc: { stock: qty } });
  }
}

// Take qty of an invoice line out of stock (what was handed over). Mirror of restoreStock.
async function deductStock(item, deliverNowQty) {
  if (!item.product || item.trackStock === false || !(deliverNowQty > 0)) return;
  // only a loose sale needs the product's current stock; a full-unit sale is one update
  const prod = item.looseMode ? await Product.findById(item.product) : null;
  if (item.looseMode && !prod) return;

  if (item.looseMode && prod.allowLoose && prod.looseConversion > 0) {
    // LOOSE SALE: qty is in loose units (e.g. kg)
    // Step 1: subtract from existing loose stock first
    let looseNeeded = deliverNowQty;
    let currentLoose = prod.looseStock || 0;
    let currentBags  = prod.stock || 0;

    if (currentLoose >= looseNeeded) {
      // Enough loose stock — just deduct from loose
      await Product.findByIdAndUpdate(item.product, {
        $set: { looseStock: currentLoose - looseNeeded }
      });
    } else {
      // Not enough loose — open bags to cover the remainder
      const stillNeeded = looseNeeded - currentLoose;
      const bagsToOpen  = Math.ceil(stillNeeded / prod.looseConversion);
      const looseAdded  = bagsToOpen * prod.looseConversion;
      const newLoose    = looseAdded - stillNeeded; // leftover in the opened bag

      // Use $set only — no conflict between $inc and $set on same field
      await Product.findByIdAndUpdate(item.product, {
        $set: { stock: currentBags - bagsToOpen, looseStock: newLoose }
      });
    }
  } else {
    // FULL UNIT SALE: qty is in base units (bags, boxes etc.)
    if (item.location) {
      await Product.findByIdAndUpdate(item.product,
        { $inc: { stock: -deliverNowQty, [`locationStock.$[el].stock`]: -deliverNowQty } },
        { arrayFilters: [{ 'el.location': item.location }] }
      );
    } else {
      await Product.findByIdAndUpdate(item.product, { $inc: { stock: -deliverNowQty } });
    }
  }
}

// GET all invoices (optionally filtered by document type: proforma/invoice)
router.get('/', listPermission, async (req, res) => {
  try {
    const { status, customer, from, to, type, converted, undelivered, invoiceType, search, delivery } = req.query;
    let q = {};
    // one status, or several: ?status=pending,partial,overdue
    if (status)   q.status = String(status).includes(',') ? { $in: String(status).split(',').map(x => x.trim()).filter(Boolean) } : status;
    if (customer) q.customer = customer;
    // Invoice type: an id, or 'standard' for invoices with no type
    if (invoiceType === 'standard') q.invoiceType = null;
    else if (invoiceType) {
      if (!mongoose.isValidObjectId(invoiceType)) return res.status(400).json({ error: 'Invalid invoice type' });
      q.invoiceType = invoiceType;
    }
    // Search: bill number or customer name
    if (search && String(search).trim()) {
      const rx = { $regex: escapeRegex(String(search).trim()), $options: 'i' };
      q.$or = [{ invoiceNo: rx }, { customerName: rx }];
    }
    if (from||to) { q.date={}; if(from)q.date.$gte=new Date(from); if(to){const d=new Date(to);d.setHours(23,59,59);q.date.$lte=d;} }
    if (undelivered === 'true') {
      // Undelivered tab: only confirmed invoices — filter by delivery status in JS after fetch
      q.type = 'invoice';
    } else if (type && type !== 'all') {
      q.type = type;
    } else if (!type) {
      q.type = 'invoice';
    } else {
      q.type = { $ne: 'credit_note' };
    }
    if (converted !== undefined) q.converted = converted === 'true';
    const byDelivery = undelivered === 'true' || delivery === 'undelivered' ? s => ['partial','not_delivered'].includes(s)
      : delivery === 'delivered' ? s => s === 'fully_delivered' : null;
    const sort = { date:-1, createdAt:-1, _id:-1 };
    // ?page=N&limit=M (the Invoices page): one page of bills plus totals over every matching bill.
    // Without it, every matching bill (other screens that pick from a list).
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 0, 0), 500);
    if (limit && req.query.page) {
      const page = Math.max(parseInt(req.query.page) || 1, 1), skip = (page - 1) * limit;
      let rows, matching;
      if (byDelivery) {
        // delivery status is worked out from the lines, so filter in JS (only the Undelivered views)
        const all = (await Invoice.find(q).sort(sort)).filter(d => byDelivery(d.overallDeliveryStatus()));
        matching = all; rows = all.slice(skip, skip + limit);
      } else {
        [matching, rows] = await Promise.all([
          Invoice.find(q).select('total paid balance taxAmount').lean(),
          Invoice.find(q).sort(sort).skip(skip).limit(limit)
        ]);
      }
      const totals = { count: matching.length, total: 0, paid: 0, balance: 0, tax: 0 };
      for (const d of matching) { totals.total += d.total || 0; totals.paid += d.paid || 0; totals.balance += d.balance || 0; totals.tax += d.taxAmount || 0; }
      return res.json({ rows, totals, page, more: skip + rows.length < matching.length });
    }
    let docs = await Invoice.find(q).sort(sort);
    if (byDelivery) docs = docs.filter(d => byDelivery(d.overallDeliveryStatus()));
    res.json(docs);
  } catch(err) { res.status(500).json({ error:err.message }); }
});

// GET single invoice
router.get('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const inv = await Invoice.findById(req.params.id).populate('customer');
    if (!inv) return res.status(404).json({ error:'Not found' });
    res.json(inv);
  } catch(err) { res.status(500).json({ error:err.message }); }
});

// POST create invoice
router.post('/', createPermission, async (req, res) => {
  try {
    const data = { ...req.body };
    if (!data.customer    || data.customer===''   ) delete data.customer;
    if (!data.cashAccount || data.cashAccount==='') delete data.cashAccount;
    if (!data.bankAccount || data.bankAccount==='') delete data.bankAccount;
    if (!data.invoiceType || data.invoiceType==='') delete data.invoiceType;
    // Keep the type's name on the bill (lists, statements and the Daily Report show it)
    if (data.invoiceType) {
      const t = mongoose.isValidObjectId(data.invoiceType) ? await InvoiceType.findById(data.invoiceType).select('name') : null;
      if (!t) return res.status(400).json({ error: 'Invoice type not found' });
      data.invoiceTypeName = t.name;
    } else data.invoiceTypeName = '';

    // Document type: defaults to 'invoice' so existing frontend calls (which never send `type`)
    // behave EXACTLY as before — this whole feature is additive/opt-in.
    const docType = ['proforma','invoice'].includes(data.type) ? data.type : 'invoice';
    data.type = docType;

    // Paid in several parts (data.payments: cash, cheques, transfers…) or one (data.paid + paymentMode)
    let payParts = null;
    if (docType === 'invoice' && Array.isArray(data.payments) && data.payments.length) {
      // the total is worked out below; check the parts now (their sum is checked against the total then)
      payParts = await checkPayments(data.payments, Infinity, '');
      data.paid = Math.round(payParts.reduce((s, p) => s + p.amount, 0) * 100) / 100;
      const first = payParts[0] || {};
      data.paymentMode = first.paymentMode || data.paymentMode;
      delete data.cashAccount; delete data.bankAccount; delete data.chequeNo;
    } else if (docType === 'invoice') {
      const pe = paymentError({ amount: data.paid, paymentMode: data.paymentMode, cashAccount: data.cashAccount, bankAccount: data.bankAccount, chequeNo: data.chequeNo });
      if (pe) return res.status(400).json({ error: pe });
    }
    delete data.payments;

    await stampTrackStock(data.items);
    const taxMap = await stampTaxFlags(data.items);

    // Calculate taxes/totals (same for all three document types — a quote still needs a price)
    const { subtotal, totalTax, businessTaxTotal, breakdown } = calcTaxes(data.items || [], data.taxInclusive);
    data.subtotal         = subtotal;
    data.taxAmount        = totalTax;
    data.businessTaxAmount= businessTaxTotal;
    data.taxBreakdown     = breakdown;
    data.total = (data.taxInclusive
      ? (data.items||[]).reduce((s,i) => s+(i.lineTotal||0), 0)
      : subtotal + totalTax) - (data.discount || 0);
    // Paid more than the bill: the bill takes its total; the extra is kept in the customer's name
    // (advance) or held for another expense of theirs (utils/heldMoney.js) — never on the bill itself
    let extraParts = [], overpay = null, singleMoneyId;
    if (docType === 'invoice' && (Number(data.paid) || 0) > data.total + 0.004) {
      overpay = heldMoney.checkOverpay(data.overpay, data.customer);
      const parts = payParts || [{ amount: Math.round(Number(data.paid) * 100) / 100, paymentMode: data.paymentMode || 'cash',
        cashAccount: data.cashAccount, bankAccount: data.bankAccount }];
      const split = heldMoney.splitOverpay(parts, Math.round(data.total * 100) / 100);
      extraParts = split.extraParts;
      if (payParts) payParts = split.billParts;
      else singleMoneyId = (split.billParts[0] || {}).moneyId;
      data.paid = data.total;
      data.overpayment = { amount: Math.round(extraParts.reduce((s, p) => s + p.amount, 0) * 100) / 100, use: overpay.use, purpose: overpay.purpose };
    }
    delete data.overpay;
    data.balance = data.total - (data.paid || 0);

    // ══════════════════════════════════════════════════════════════
    // BOOKING / PROFORMA — soft commitment only. No stock, ledger, or
    // customer-balance impact. Purely a quote/reservation document.
    // ══════════════════════════════════════════════════════════════
    if (docType !== 'invoice') {
      data.invoiceNo = await generateProformaNumber(docType);
      data.status = 'draft';
      data.paid = 0;
      data.balance = data.total;
      // Proformas never track delivery — force every line to zero
      for (const item of data.items || []) {
        item.deliveredQty = 0;
        item.deliveries = [];
      }
      const doc = new Invoice(data);
      await doc.save();
      return res.status(201).json(doc);
    }

    // ══════════════════════════════════════════════════════════════
    // INVOICE (final financial document) — created directly OR via convert.
    // Stock is only deducted for the DELIVERED portion of each line.
    // If the caller doesn't specify deliveredQty (existing frontend today
    // never does), it defaults to the full qty — i.e. "delivered immediately",
    // which is IDENTICAL to the app's pre-existing behavior.
    // ══════════════════════════════════════════════════════════════
    for (const item of data.items || []) {
      if (item.trackStock === false) {   // nothing to hand over — never pending
        item.deliveredQty = item.qty;
        item.deliveries = [{ qty: item.qty, date: data.date || new Date() }];
        continue;
      }
      const requested = (item.deliveredQty !== undefined && item.deliveredQty !== null)
        ? Number(item.deliveredQty)
        : item.qty; // default: fully delivered now (preserves old behavior)
      item.deliveredQty = Math.max(0, Math.min(requested, item.qty));
      item.deliveries = item.deliveredQty > 0
        ? [{ qty: item.deliveredQty, date: data.date || new Date() }]
        : [];
    }

    data.invoiceNo = await generateInvoiceNumber(data.invoiceType, data.date);
    if (data.balance <= 0.001)     data.status = 'paid';
    else if ((data.paid||0) > 0)   data.status = 'partial';
    else                           data.status = 'pending';

    const invoice = new Invoice(data);
    await invoice.save();

    // Deduct stock — handles loose selling properly. Only the DELIVERED
    // quantity moves stock; any pending (undelivered) portion is settled
    // later via POST /:id/deliver.
    for (const item of data.items||[]) await deductStock(item, item.deliveredQty || 0);  // only what left the store now

    // Update customer balance
    if (data.customer && data.balance > 0) {
      await Customer.findByIdAndUpdate(data.customer, { $inc: { balance: data.balance } });
    }

    // Ledger: raise the invoice, then receive any payment made at the counter
    await Ledger.insertMany(invoiceRaiseEntries(invoice, breakdown, `Invoice ${invoice.invoiceNo}`, taxMap));
    if (payParts) {
      // each part on its own: each cheque is its own Cheque (a bounced one takes back only its part)
      for (const p of payParts) await receivePayment(invoice, { ...p, drawer: p.chequeDrawer, date: data.date });
    } else {
      await receivePayment(invoice, {
        amount: data.paid, paymentMode: data.paymentMode, cashAccount: data.cashAccount, bankAccount: data.bankAccount,
        chequeNo: data.chequeNo, chequeDate: data.chequeDate, chequeBank: data.chequeBank, chequeBranch: data.chequeBranch,
        drawer: data.chequeDrawer, date: data.date, moneyId: singleMoneyId,
      });
    }
    if (extraParts.length) {
      try {
        if (overpay.use === 'held') await heldMoney.holdFromInvoice(invoice, extraParts, overpay.purpose, invoice.date);
        else await heldMoney.advanceFromInvoice(invoice, extraParts, invoice.date);
      } catch (e) {
        // the bill itself is saved; say what happened to the extra
        return res.status(201).json({ ...invoice.toObject(), warning: `Invoice ${invoice.invoiceNo} is saved, but the extra ${data.overpayment.amount.toFixed(2)} was not recorded: ${e.message}` });
      }
    }

    res.status(201).json(invoice);
  } catch(err) { res.status(400).json({ error:err.message }); }
});

// ══════════════════════════════════════════════════════════════════
// CONVERT — turn a Proforma into a real Invoice, one click,
// carrying over customer/items/pricing with zero re-entry.
// ══════════════════════════════════════════════════════════════════
router.post('/:id/convert', requirePermission('proformas'), requirePermission('invoices'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const source = await Invoice.findById(req.params.id);
    if (!source) return res.status(404).json({ error: 'Not found' });
    if (source.type === 'invoice') return res.status(400).json({ error: 'This document is already an invoice.' });
    if (source.converted) return res.status(400).json({ error: `Already converted to ${source.convertedToNo}.` });

    // Rebuild items fresh (deliveredQty/deliveries reset to 0 — nothing has been delivered yet)
    const items = source.items.map(i => ({
      product: i.product, productName: i.productName, sku: i.sku, qty: i.qty, unit: i.unit,
      unitPrice: i.unitPrice, taxLines: i.taxLines, location: i.location, locationName: i.locationName,
      deliveredQty: 0, deliveries: []
    }));
    await stampTrackStock(items);
    await stampTaxFlags(items);
    for (const i of items) if (i.trackStock === false) { i.deliveredQty = i.qty; i.deliveries = [{ qty: i.qty, date: source.date }]; }

    const { subtotal, totalTax, businessTaxTotal, breakdown } = calcTaxes(items, source.taxInclusive);
    const total = (source.taxInclusive
      ? items.reduce((s,i) => s+(i.lineTotal||0), 0)
      : subtotal + totalTax) - (source.discount || 0);

    const invoiceNo = await generateInvoiceNumber(source.invoiceType, source.date);

    const invoice = new Invoice({
      type: 'invoice',
      invoiceNo,
      invoiceType: source.invoiceType,
      invoiceTypeName: source.invoiceTypeName,
      customer: source.customer,
      customerName: source.customerName,
      date: source.date,
      dueDate: source.dueDate,
      items,
      subtotal, taxAmount: totalTax, businessTaxAmount: businessTaxTotal, taxBreakdown: breakdown,
      discount: source.discount || 0,
      total,
      paid: 0,
      balance: total,
      status: 'pending',
      notes: source.notes,
      taxInclusive: source.taxInclusive,
      paymentMode: source.paymentMode,
      convertedFromId: source._id,
      convertedFromNo: source.invoiceNo
    });
    await invoice.save();

    // No stock movement here — nothing has been delivered yet (deliveredQty is 0 on every tracked line).
    // Customer balance / ledger ARE recognized at this point (invoice raised = accrual recognized),
    // matching how a normal invoice would behave, per Section 2 of the design.
    if (invoice.customer && invoice.balance > 0) {
      await Customer.findByIdAndUpdate(invoice.customer, { $inc: { balance: invoice.balance } });
    }
    await Ledger.insertMany(invoiceRaiseEntries(invoice, breakdown, `Invoice ${invoice.invoiceNo} (from ${source.invoiceNo})`, await loadTaxMap()));

    // Mark source as converted so it stops showing as "open" anywhere
    source.converted = true;
    source.convertedToId = invoice._id;
    source.convertedToNo = invoice.invoiceNo;
    await source.save();

    res.status(201).json(invoice);
  } catch(err) { res.status(400).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════════════════
// DELIVER — record a partial or full delivery against an existing
// invoice's line items. This is the ONLY place (besides delivery-at-
// creation) that ever reduces Product.stock for an invoice.
// Body: { deliveries: [{ itemId, qty }], date? }
// ══════════════════════════════════════════════════════════════════
router.post('/:id/deliver', requirePermission('invoices', 'undelivered'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) return res.status(404).json({ error: 'Not found' });
    if (invoice.type !== 'invoice') return res.status(400).json({ error: 'Only confirmed invoices support delivery tracking.' });

    const { deliveries, date } = req.body;
    if (!Array.isArray(deliveries) || !deliveries.length) {
      return res.status(400).json({ error: 'deliveries array is required, e.g. [{ itemId, qty }]' });
    }
    const deliveryDate = date ? new Date(date) : new Date();

    for (const d of deliveries) {
      const qty = Number(d.qty);
      if (!qty || qty <= 0) continue;
      const item = invoice.items.id(d.itemId);
      if (!item) return res.status(400).json({ error: `Line item ${d.itemId} not found on this invoice.` });
      const pending = Invoice.pendingQty(item);
      if (qty > pending + 0.0001) {
        return res.status(400).json({ error: `Cannot deliver ${qty} of "${item.productName}" — only ${pending} pending.` });
      }

      item.deliveredQty = (item.deliveredQty || 0) + qty;
      item.deliveries.push({ qty, date: deliveryDate });

      // Move physical stock now — the moment of truth for inventory.
      if (item.product && item.trackStock !== false) {
        const prod = await Product.findById(item.product);
        if (prod) {
          if (item.looseMode && prod.allowLoose && prod.looseConversion > 0) {
            let looseNeeded = qty;
            let currentLoose = prod.looseStock || 0;
            let currentBags  = prod.stock || 0;
            if (currentLoose >= looseNeeded) {
              await Product.findByIdAndUpdate(item.product, { $set: { looseStock: currentLoose - looseNeeded } });
            } else {
              const stillNeeded = looseNeeded - currentLoose;
              const bagsToOpen  = Math.ceil(stillNeeded / prod.looseConversion);
              const looseAdded  = bagsToOpen * prod.looseConversion;
              const newLoose    = looseAdded - stillNeeded;
              await Product.findByIdAndUpdate(item.product, { $set: { stock: currentBags - bagsToOpen, looseStock: newLoose } });
            }
          } else if (item.location) {
            await Product.findByIdAndUpdate(item.product,
              { $inc: { stock: -qty, [`locationStock.$[el].stock`]: -qty } },
              { arrayFilters: [{ 'el.location': item.location }] }
            );
          } else {
            await Product.findByIdAndUpdate(item.product, { $inc: { stock: -qty } });
          }
        }
      }
    }

    await invoice.save();
    res.json(invoice);
  } catch(err) { res.status(400).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════════════════
// RETURN — process a return against a confirmed invoice. Creates a
// credit note (type: 'credit_note'), optionally restocks the returned
// quantities, and reverses the appropriate share of revenue/receivable.
// Body: { items: [{ itemId, qty }], reason?, date?, restockItems? }
// ══════════════════════════════════════════════════════════════════
router.post('/:id/return', requirePermission('invoices'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) return res.status(404).json({ error: 'Not found' });
    if (invoice.type !== 'invoice') return res.status(400).json({ error: 'Only confirmed invoices can be returned.' });

    const { items, reason, date, restockItems } = req.body;
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ error: 'items array is required, e.g. [{ itemId, qty }]' });
    }
    const returnDate = date ? new Date(date) : new Date();
    const doRestock = restockItems !== false;

    const creditItems = [];
    let subtotal = 0, custTax = 0, gross = 0;
    const breakdown = {}; // taxCode -> { taxCode, taxName, rate, amount, businessTax }
    // Invoice-level discount is shared across lines in proportion to their totals
    const invGross = (invoice.items || []).reduce((s, i) => s + (i.lineTotal || 0), 0);
    const discRate = invGross > 0 ? (invoice.discount || 0) / invGross : 0;

    for (const r of items) {
      const qty = Number(r.qty);
      if (!qty || qty <= 0) continue;
      const item = invoice.items.id(r.itemId);
      if (!item) return res.status(400).json({ error: `Line item ${r.itemId} not found on this invoice.` });
      const returnable = item.qty - (item.returnedQty || 0);
      if (qty > returnable + 0.0001) {
        return res.status(400).json({ error: `Cannot return ${qty} of "${item.productName}" — only ${returnable} available to return.` });
      }

      const ratio = qty / item.qty;
      const lineSubtotal = (item.lineSubtotal || 0) * ratio;
      const lineCustTax  = (item.customerTaxAmount ?? item.taxAmount ?? 0) * ratio;
      const lineTotal    = (item.lineTotal || 0) * ratio;   // what the customer paid for this share
      subtotal += lineSubtotal;
      custTax  += lineCustTax;
      gross    += lineTotal;

      for (const tl of item.taxLines || []) {
        const key = tl.taxCode;
        if (!breakdown[key]) breakdown[key] = { taxCode: tl.taxCode, taxName: tl.taxName, rate: tl.rate, amount: 0, businessTax: !!tl.businessTax };
        breakdown[key].amount += (tl.amount || 0) * ratio;
      }

      // Only goods that actually left the store can go back on the shelf
      const onHandOut = Math.max(0, (item.deliveredQty || 0) - (item.returnedQty || 0));
      const restockQty = doRestock && item.trackStock !== false ? Math.min(qty, onHandOut) : 0;

      creditItems.push({
        product: item.product, productName: item.productName, sku: item.sku,
        qty, unit: item.unit, unitPrice: item.unitPrice, looseMode: item.looseMode,
        taxLines: (item.taxLines || []).map(tl => ({ ...tl.toObject?.() ?? tl, amount: (tl.amount || 0) * ratio })),
        taxAmount: lineCustTax, customerTaxAmount: lineCustTax, lineSubtotal, lineTotal,
        location: item.location, locationName: item.locationName, restockedQty: restockQty,
        trackStock: item.trackStock !== false
      });

      item.returnedQty = (item.returnedQty || 0) + qty;
      await restoreStock(item, restockQty);
    }

    if (!creditItems.length) return res.status(400).json({ error: 'Select at least one item to return' });

    const discount = gross * discRate;
    const total = gross - discount;
    // Reverse customer tax in full; the discount comes off revenue (as it did when raised)
    const custTaxes = Object.values(breakdown).filter(t => !t.businessTax && t.amount);
    const bizTaxes  = Object.values(breakdown).filter(t =>  t.businessTax && t.amount);

    // Ensure a unique credit-note number even if this invoice is returned more than once
    let creditNoteNo = `RET-${invoice.invoiceNo}`;
    if (await Invoice.findOne({ invoiceNo: creditNoteNo })) {
      let n = 2;
      while (await Invoice.findOne({ invoiceNo: `${creditNoteNo}-${n}` })) n++;
      creditNoteNo = `${creditNoteNo}-${n}`;
    }

    const creditNote = new Invoice({
      type: 'credit_note',
      invoiceNo: creditNoteNo,
      customer: invoice.customer,
      customerName: invoice.customerName,
      date: returnDate,
      items: creditItems,
      subtotal, discount, taxAmount: custTax, taxInclusive: invoice.taxInclusive,
      businessTaxAmount: bizTaxes.reduce((s, t) => s + t.amount, 0),
      taxBreakdown: Object.values(breakdown),
      total,
      paid: total, balance: 0, status: 'paid',
      notes: reason || '',
      creditNoteFor: invoice._id,
      creditNoteForNo: invoice.invoiceNo,
      returnReason: reason || '',
      restocked: doRestock
    });
    await creditNote.save();
    // The return reduces what is still owed on the original invoice
    invoice.credited = (invoice.credited || 0) + total;
    await invoice.save();

    if (invoice.customer) {
      await Customer.findByIdAndUpdate(invoice.customer, { $inc: { balance: -total } });
    }

    // Ledger: exact reverse of how the invoice was raised (balanced)
    const base = { date: returnDate, description: `Return against ${invoice.invoiceNo}`, reference: creditNoteNo, sourceType: 'invoice', sourceId: creditNote._id };
    const le = [
      { ...base, account: 'Sales Returns', accountType: 'revenue', debit: total - custTaxes.reduce((s, t) => s + t.amount, 0), credit: 0 },
      { ...base, account: 'Accounts Receivable', accountType: 'receivable', debit: 0, credit: total },
    ];
    const taxMap = await loadTaxMap();
    for (const tl of [...custTaxes.map(t => ({ ...t, businessTax: false })), ...bizTaxes.map(t => ({ ...t, businessTax: true }))])
      le.push(...saleTaxRows(taxMap, tl, { ...base, description: `${tl.taxCode} reversal on return against ${invoice.invoiceNo}` }, true));
    await Ledger.insertMany(le);

    res.status(201).json(creditNote);
  } catch(err) { res.status(400).json({ error: err.message }); }
});
router.patch('/:id/payment', requirePermission('invoices'), async (req, res) => {
  try {
    const { amount, paymentMode, cashAccount, bankAccount, chequeNo, date } = req.body;
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const inv = await Invoice.findById(req.params.id);
    if (!inv) return res.status(404).json({ error:'Not found' });
    if (inv.type !== 'invoice') return res.status(400).json({ error: 'Payments can only be recorded against invoices' });
    // One payment, or several parts at once (req.body.payments): cash, cheques, transfers to different banks
    const many = Array.isArray(req.body.payments);
    const list = many ? req.body.payments : [{ amount, paymentMode: paymentMode || 'cash', cashAccount, bankAccount, chequeNo,
      chequeDate: req.body.chequeDate, chequeBank: req.body.chequeBank, chequeBranch: req.body.chequeBranch, chequeDrawer: req.body.chequeDrawer }];
    let parts = await checkPayments(list, Infinity, '');
    if (!parts.length) return res.status(400).json({ error: 'Enter the amount' });
    const total = Math.round(parts.reduce((s, p) => s + p.amount, 0) * 100) / 100;
    const owed = Math.max(0, Math.round((inv.balance || 0) * 100) / 100);
    // More than the bill owes: the extra is kept in the customer's name or held for another expense of theirs —
    // the same choice as on a new invoice (utils/heldMoney.js); never dropped
    let extraParts = [], overpay = null;
    if (total > owed + 0.004) {
      overpay = heldMoney.checkOverpay(req.body.overpay, inv.customer);
      const split = heldMoney.splitOverpay(parts, owed);
      parts = split.billParts; extraParts = split.extraParts;
    }
    const pay = Math.round(parts.reduce((s, p) => s + p.amount, 0) * 100) / 100;
    if (pay > 0) {
      inv.paid += pay;
      if (!many) { if (cashAccount) inv.cashAccount = cashAccount; if (bankAccount) inv.bankAccount = bankAccount; if (chequeNo) inv.chequeNo = chequeNo; }
      await inv.save(); // pre-save recomputes balance/status
      if (inv.customer) await Customer.findByIdAndUpdate(inv.customer, { $inc: { balance: -pay } });
      for (const p of parts) await receivePayment(inv, { ...p, drawer: p.chequeDrawer, date: date || new Date() });
    }
    if (extraParts.length) {
      const extra = Math.round(extraParts.reduce((s, p) => s + p.amount, 0) * 100) / 100;
      const when = date ? new Date(date) : new Date();
      if (overpay.use === 'held') await heldMoney.holdFromInvoice(inv, extraParts, overpay.purpose, when);
      else await heldMoney.advanceFromInvoice(inv, extraParts, when);
      const prev = inv.overpayment && inv.overpayment.amount || 0;
      inv.overpayment = { amount: Math.round((prev + extra) * 100) / 100, use: overpay.use, purpose: overpay.purpose };
      await inv.save();
    }
    res.json(inv);
  } catch(err) { res.status(err.status || 400).json({ error:err.message }); }
});

// ── A bill's payments, and undoing one taken on the invoice (at billing or with Pay) ──
// Payments from elsewhere are listed with where to undo them: a customer receipt (Customers → Payment →
// History), bank money linked to the bill (Banking → To link).
const isInvPayRow = r => r.sourceType === 'invoice' && r.debit > 0 && ['cash', 'bank', 'cheque'].includes(r.accountType) && !/^(receipt|bankrcpt):/.test(r.narration || '');
router.get('/:id/payments', requirePermission('invoices'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const inv = await Invoice.findById(req.params.id);
    if (!inv) return res.status(404).json({ error: 'Not found' });
    const rows = await Ledger.find({ sourceType: 'invoice', sourceId: inv._id }).sort({ date: 1, createdAt: 1 }).lean();
    const chqs = await Cheque.find({ invoice: inv._id }).lean();
    const used = new Set();
    const out = [];
    for (const r of rows) {
      if (r.debit > 0 && ['cash', 'bank', 'cheque'].includes(r.accountType) && /^receipt:/.test(r.narration || '')) {
        const rc = await CustomerReceipt.findById(r.narration.slice(8)).select('receiptNo').lean();
        out.push({ kind: 'receipt', date: r.date, amount: r.debit, how: r.accountType === 'cheque' ? 'cheque' : r.account, ref: rc ? rc.receiptNo : '',
          where: 'Customers → Payment → History' });
      } else if (isInvPayRow(r)) {
        let chq = null;
        if (r.accountType === 'cheque') { chq = chqs.find(c => !used.has(String(c._id)) && Math.abs(c.amount - r.debit) < 0.005) || null; if (chq) used.add(String(chq._id)); }
        const ex = await heldMoney.extrasOfPayment(inv, r);
        const money = v => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const also = [...ex.held.map(h => `${money(h.amount)} held for ${h.purpose} (${h.heldNo})`), ...ex.kept.map(rc => `${money(rc.advance || rc.amount)} kept as advance (${rc.receiptNo})`)];
        out.push({ kind: 'invoice', id: r._id, date: r.date, amount: r.debit, how: r.accountType === 'cheque' ? 'cheque' + (chq ? ' #' + chq.chequeNo : '') : r.account,
          chequeStatus: chq ? chq.status : '', undoable: !chq || chq.status === 'pending', also });
      } else if (r.credit > 0 && r.account === 'Accounts Receivable' && /^bankrcpt:/.test(r.narration || '')) {
        const br = await BankReceipt.findById(r.narration.split(':')[1]).select('receiptNo bankName').lean();
        out.push({ kind: 'bankrcpt', date: r.date, amount: r.credit, how: br ? 'bank money ' + br.bankName : 'bank money', ref: br ? br.receiptNo : '', where: 'Banking → To link' });
      }
    }
    // money given back on a credit note (Accounts → Credit Notes)
    for (const rc of await CustomerReceipt.find({ kind: 'refund', creditNote: { $ne: null }, 'allocations.invoice': inv._id }).lean())
      for (const a of rc.allocations || []) if (a.kind === 'invoice' && String(a.invoice) === String(inv._id))
        out.push({ kind: 'refund', date: rc.date, amount: a.amount, how: rc.accountName || rc.paymentMode, ref: `${rc.receiptNo} · ${rc.creditNoteNo}`,
          bounced: !!rc.bounced, where: 'Accounts → Credit Notes' });
    // paid with credit from another bill's credit note (no ledger row)
    for (const rc of await CustomerReceipt.find({ paymentMode: 'bill', 'appliedTo.invoice': inv._id }).lean())
      out.push({ kind: 'receipt', date: rc.date, amount: rc.amount, how: `credit from ${rc.creditNoteNo}`, ref: rc.receiptNo, where: 'Accounts → Credit Notes' });
    // paid from the customer's advance credit (no ledger row)
    for (const rc of await CustomerReceipt.find({ paymentMode: 'advance', 'allocations.invoice': inv._id }).lean())
      for (const a of rc.allocations || []) if (a.kind === 'invoice' && String(a.invoice) === String(inv._id))
        out.push({ kind: 'receipt', date: rc.date, amount: a.amount, how: 'advance credit', ref: rc.receiptNo, where: 'Customers → Payment → History' });
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE a payment taken on the invoice: the money comes back out of the till / bank (a cheque in hand is
// removed), the bill and the customer owe it again, and its two ledger rows go
router.delete('/:id/payments/:rowId', requirePermission('invoices'), async (req, res) => {
  try {
    if (!hasPermission(req, 'undoPayments')) return res.status(403).json({ error: noAccess('undoPayments') });
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.rowId)) return res.status(400).json({ error: 'Invalid ID format' });
    const inv = await Invoice.findById(req.params.id);
    if (!inv) return res.status(404).json({ error: 'Not found' });
    const row = await Ledger.findById(req.params.rowId);
    if (!row || String(row.sourceId) !== String(inv._id) || !isInvPayRow(row)) return res.status(400).json({ error: 'That is not a payment taken on this invoice' });
    const amt = row.debit;
    const ar = await Ledger.findOne({ sourceType: 'invoice', sourceId: inv._id, account: 'Accounts Receivable', credit: amt, description: row.description,
      date: row.date, narration: row.narration || '' });
    if (!ar) return res.status(400).json({ error: 'Could not find the other half of this payment; nothing was changed.' });
    if (row.accountType === 'bank' && await BankStatementLine.exists({ 'matches.refId': inv._id }))
      return res.status(400).json({ error: 'This invoice is matched to a bank statement line. Undo that reconciliation first.' });
    // money paid on top of the bill with this payment (held for something / kept as advance) goes with it
    const extras = await heldMoney.extrasOfPayment(inv, row);
    await heldMoney.checkExtrasRemovable(extras);
    if (row.accountType === 'cheque') {
      const chqs = await Cheque.find({ invoice: inv._id, postedBy: 'invoice' });
      const chq = chqs.find(c => c.status === 'pending' && Math.abs(c.amount - amt) < 0.005);
      if (!chq) {
        const other = chqs.find(c => Math.abs(c.amount - amt) < 0.005);
        return res.status(400).json({ error: other ? `Cheque #${other.chequeNo} is already ${other.status}. Reverse it on the Cheques page instead.` : 'The cheque for this payment was not found.' });
      }
      await Cheque.deleteOne({ _id: chq._id });
    } else {
      const Model = row.accountType === 'bank' ? BankAccount : CashAccount;
      const acc = await Model.findOne({ name: row.account }) || (row.accountType === 'cash' && inv.cashAccount ? await CashAccount.findById(inv.cashAccount) : null);
      if (acc) await Model.updateOne({ _id: acc._id }, { $inc: { currentBalance: -amt } });
    }
    await heldMoney.removeExtras(extras);
    await Ledger.deleteMany({ _id: { $in: [row._id, ar._id] } });
    inv.paid = Math.max(0, Math.round(((inv.paid || 0) - amt) * 100) / 100);
    await inv.save();   // balance / status follow
    if (inv.customer) await Customer.findByIdAndUpdate(inv.customer, { $inc: { balance: amt } });
    res.json(inv);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════════════════
// EDIT a saved bill: items, quantities, prices, taxes, discount, tax mode, notes and buyer details.
// Everything linked to it follows: stock (only the difference in what was handed over), the bill's
// own book entries (sale and tax), the customer's balance, and its paid / balance / status.
// Payments stay exactly as they are. Customer, date, number and type can't change (numbering, books).
// ══════════════════════════════════════════════════════════════════
const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
const sameId = (a, b) => String(a || '') === String(b || '');
const fmt = v => (Number(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyStr = v => String(Math.round((Number(v) || 0) * 1000) / 1000);
const taxStr = tls => (tls || []).map(t => t.taxCode).sort().join(', ') || 'no tax';

// What changed, in words (kept on the bill's edit history)
// ── Changing a bill's date ──
// What happened with the bill moves with it: the sale's book entries, payments taken at the counter when it
// was made (their till / bank / cheque rows, the cheque in hand, money held or kept as advance with them) and
// goods handed over on the bill's day. Later payments and deliveries keep their own dates, and the bill can't
// be dated after any of them (or after a counter cheque was deposited / a held amount was paid out).
// Nothing is written here: returns what to move, or throws a 400.
const dayOf = d => new Date(d).toISOString().slice(0, 10);
async function planDateMove(inv, nd, items) {
  const HeldMoney = require('../models/HeldMoney');
  const old = new Date(inv.date).getTime(), newDay = dayOf(nd);
  const stop = (what, when) => { throw Object.assign(new Error(`${what} on ${dayOf(when)}, so the bill can't be dated after it. Choose ${dayOf(when)} or earlier.`), { status: 400 }); };
  const rows = await Ledger.find({ sourceType: 'invoice', sourceId: inv._id }).lean();
  const raise = rows.filter(r => !r.narration && r.account === 'Accounts Receivable' && (r.debit || 0) > 0);
  const madeAt = new Date(inv.createdAt || (raise.map(r => r.createdAt).filter(Boolean).sort((a, b) => a - b)[0]) || 0).getTime();
  // made in the same go as the bill (the counter payment is saved straight after it)
  const withBill = x => x && x.createdAt && madeAt && Math.abs(new Date(x.createdAt).getTime() - madeAt) < 120000;
  const onBillDay = d => d && new Date(d).getTime() === old;
  const isPay = r => !!r.narration || (r.account === 'Accounts Receivable' && (r.credit || 0) > 0)
    || (['cash', 'bank', 'cheque'].includes(r.accountType) && (r.debit || 0) > 0);
  const counter = r => !r.narration && r.description === `Payment ${inv.invoiceNo}` && onBillDay(r.date) && withBill(r);
  const payRows = rows.filter(r => isPay(r) && counter(r));
  const later = newDay > dayOf(inv.date);
  if (later) {
    const staying = rows.filter(r => isPay(r) && !counter(r)).sort((a, b) => new Date(a.date) - new Date(b.date))[0];
    if (staying && dayOf(staying.date) < newDay) stop('This bill has a payment', staying.date);
    const rcs = await CustomerReceipt.find({ $or: [{ 'allocations.invoice': inv._id }, { 'appliedTo.invoice': inv._id }] }).select('date').lean();
    for (const rc of rcs) if (dayOf(rc.date) < newDay) stop('This bill has a payment', rc.date);
    for (const it of items) for (const d of it.deliveries || [])
      if (!onBillDay(d.date) && dayOf(d.date) < newDay) stop(`${it.productName} was handed over`, d.date);
  }
  const cheques = (await Cheque.find({ invoice: inv._id, postedBy: 'invoice' })).filter(c => onBillDay(c.date) && withBill(c));
  if (later) for (const c of cheques) for (const [k, what] of [['depositedDate', 'deposited'], ['clearedDate', 'cleared']])
    if (c[k] && dayOf(c[k]) < newDay) stop(`Cheque #${c.chequeNo} was ${what}`, c[k]);
  for (const c of cheques) if (later && c.endorsement && c.endorsement.date && dayOf(c.endorsement.date) < newDay) stop(`Cheque #${c.chequeNo} was passed on`, c.endorsement.date);
  const held = (await HeldMoney.find({ invoice: inv._id })).filter(h => !h.bankReceipt && onBillDay(h.date) && withBill(h));
  if (later) for (const h of held) for (const p of h.payouts || []) if (dayOf(p.date) < newDay) stop(`${h.heldNo} was paid out`, p.date);
  const advIds = [...new Set((await Ledger.find({ sourceType: 'receipt', narration: 'advance', reference: inv.invoiceNo }).select('sourceId').lean()).map(r => String(r.sourceId)))];
  const advances = advIds.length ? (await CustomerReceipt.find({ _id: { $in: advIds } })).filter(rc => onBillDay(rc.date) && withBill(rc)) : [];
  return { nd, old, payRows, cheques, held, advances };
}
async function applyDateMove(m) {
  const { nd, old, payRows, cheques, held, advances } = m;
  if (payRows.length) await Ledger.updateMany({ _id: { $in: payRows.map(r => r._id) } }, { $set: { date: nd } });
  for (const c of cheques) {
    const set = { date: nd };
    if (c.dueDate && new Date(c.dueDate).getTime() === old) set.dueDate = nd;   // no cheque date was given: it was the bill's
    await Cheque.updateOne({ _id: c._id }, { $set: set });
  }
  const HeldMoney = require('../models/HeldMoney');
  for (const h of held) {
    await HeldMoney.updateOne({ _id: h._id }, { $set: { date: nd } });
    await Ledger.updateMany({ sourceType: 'held', sourceId: h._id, narration: 'held' }, { $set: { date: nd } });
  }
  for (const rc of advances) {
    await CustomerReceipt.updateOne({ _id: rc._id }, { $set: { date: nd } });
    await Ledger.updateMany({ sourceType: 'receipt', sourceId: rc._id }, { $set: { date: nd } });
  }
}

function describeEdit(oldInv, lines, upd) {
  const out = [];
  for (const { it, old } of lines) {
    if (!old) { out.push(`Added ${it.productName}: ${qtyStr(it.qty)} × ${fmt(it.unitPrice)}`); continue; }
    if (old.productName !== it.productName) out.push(`Renamed ${old.productName} to ${it.productName}`);
    if (Math.abs((old.qty || 0) - it.qty) > 1e-9) out.push(`${it.productName}: qty ${qtyStr(old.qty)} → ${qtyStr(it.qty)}`);
    if (Math.abs((old.unitPrice || 0) - it.unitPrice) > 0.004) out.push(`${it.productName}: price ${fmt(old.unitPrice)} → ${fmt(it.unitPrice)}`);
    if (taxStr(old.taxLines) !== taxStr(it.taxLines)) out.push(`${it.productName}: taxes ${taxStr(old.taxLines)} → ${taxStr(it.taxLines)}`);
  }
  for (const o of oldInv.items) if (!lines.some(l => l.old && sameId(l.old._id, o._id))) out.push(`Removed ${o.productName} (${qtyStr(o.qty)})`);
  if (Math.abs((oldInv.discount || 0) - upd.discount) > 0.004) out.push(`Discount ${fmt(oldInv.discount)} → ${fmt(upd.discount)}`);
  if (!!oldInv.taxInclusive !== !!upd.taxInclusive) out.push(upd.taxInclusive ? 'Prices now include tax' : 'Tax now added on top of prices');
  if (!!oldInv.taxInvoice !== !!upd.taxInvoice) out.push(upd.taxInvoice ? 'Made a Tax Invoice' : 'Made a Standard invoice');
  return out;
}

router.put('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const inv = await Invoice.findById(req.params.id);
    if (!inv) return res.status(404).json({ error: 'Not found' });
    if (inv.type === 'credit_note') return res.status(400).json({ error: 'A credit note can\'t be edited. Delete it and make the return again.' });
    const isBill = inv.type === 'invoice';
    if (isBill ? !hasPermission(req, 'editInvoices') : !hasPermission(req, 'proformas'))
      return res.status(403).json({ error: noAccess(isBill ? 'editInvoices' : 'proformas') });
    if (!isBill && inv.converted) return res.status(400).json({ error: `This proforma is already ${inv.convertedToNo || 'an invoice'}. Edit that bill instead.` });
    if (isBill && ((inv.credited || 0) > 0.004 || await Invoice.exists({ creditNoteFor: inv._id })))
      return res.status(400).json({ error: 'This bill has returns (credit notes). Delete those first, then edit the bill.' });

    const body = req.body || {};
    if (!Array.isArray(body.items) || !body.items.length) return res.status(400).json({ error: 'A bill needs at least one item' });

    // ── the new lines; a line that keeps its product (and loose / location) keeps its deliveries ──
    const oldById = new Map(inv.items.map(i => [String(i._id), i]));
    const used = new Set();
    const lines = [];
    for (const [k, raw] of body.items.entries()) {
      const name = String(raw.productName || '').trim();
      const qty = Number(raw.qty), unitPrice = Number(raw.unitPrice);
      if (!name) return res.status(400).json({ error: `Line ${k + 1}: enter the item name` });
      if (!(qty > 0)) return res.status(400).json({ error: `${name}: the quantity must be more than 0` });
      if (!(unitPrice >= 0)) return res.status(400).json({ error: `${name}: enter a price` });
      const product = mongoose.isValidObjectId(raw.product) ? String(raw.product) : null;
      const location = mongoose.isValidObjectId(raw.location) ? String(raw.location) : null;
      let old = raw._id && !used.has(String(raw._id)) ? oldById.get(String(raw._id)) : null;
      if (old && !(sameId(old.product, product) && !!old.looseMode === !!raw.looseMode && sameId(old.location, location))) old = null;
      if (old) used.add(String(old._id));
      const it = {
        product: product || undefined, productName: name, sku: String(raw.sku || ''), qty, unit: String(raw.unit || 'pcs'), unitPrice,
        looseMode: !!raw.looseMode, location: location || undefined, locationName: String(raw.locationName || ''),
        taxLines: (Array.isArray(raw.taxLines) ? raw.taxLines : []).filter(t => t && t.taxCode)
          .map(t => ({ taxCode: String(t.taxCode), taxName: String(t.taxName || ''), rate: Number(t.rate) || 0, reducedBy: Array.isArray(t.reducedBy) ? t.reducedBy.map(String) : [] })),
      };
      if (old) { it._id = old._id; it.trackStock = old.trackStock; it.returnedQty = old.returnedQty || 0; }
      lines.push({ it, old });
    }
    const fresh = lines.filter(l => !l.old).map(l => l.it);
    await stampTrackStock(fresh);
    const items = lines.map(l => l.it);
    const taxMap = await stampTaxFlags(items);

    const upd = {
      discount: r2(body.discount), taxInclusive: body.taxInclusive === undefined ? inv.taxInclusive : !!body.taxInclusive,
      taxInvoice: body.taxInvoice === undefined ? inv.taxInvoice : !!body.taxInvoice,
    };
    if (upd.discount < 0) return res.status(400).json({ error: 'The discount can\'t be below 0' });
    const { subtotal, totalTax, businessTaxTotal, breakdown } = calcTaxes(items, upd.taxInclusive);
    const total = r2((upd.taxInclusive ? items.reduce((s, i) => s + (i.lineTotal || 0), 0) : subtotal + totalTax) - upd.discount);
    if (total < 0) return res.status(400).json({ error: 'The discount is more than the bill' });
    const paid = r2(inv.paid);
    if (isBill && total < paid - 0.004)
      return res.status(400).json({ error: `${fmt(paid)} is already paid on this bill, more than the new total ${fmt(total)}. Undo a payment first (open the bill → Payments), then edit.` });

    // ── deliveries: kept lines keep what was handed over (a fully delivered line stays fully delivered);
    // new lines are handed over now, unless nothing on the bill has been handed over yet ──
    const handedOverAny = inv.items.some(i => i.trackStock !== false && (i.deliveredQty || 0) > 0);
    const allDelivered = inv.items.every(i => i.trackStock === false || (i.deliveredQty || 0) >= (i.qty || 0) - 1e-9);
    const lastDelivery = inv.items.flatMap(i => (i.deliveries || []).map(d => d.date)).sort((a, b) => b - a)[0] || inv.date;
    const stockMoves = [];   // [item, +qty to take out / −qty to put back]
    if (isBill) {
      for (const { it, old } of lines) {
        if (it.trackStock === false) { it.deliveredQty = it.qty; it.deliveries = [{ qty: it.qty, date: old ? ((old.deliveries || [])[0] || {}).date || inv.date : inv.date }]; if (old && old.trackStock !== false) stockMoves.push([old, -(old.deliveredQty || 0)]); continue; }
        if (!old) {
          const now = handedOverAny || allDelivered;
          it.deliveredQty = now ? it.qty : 0;
          it.deliveries = now ? [{ qty: it.qty, date: allDelivered ? lastDelivery : new Date() }] : [];
          if (now) stockMoves.push([it, it.qty]);
          continue;
        }
        const was = old.deliveredQty || 0;
        const full = was >= (old.qty || 0) - 1e-9;
        const nowQty = full ? it.qty : Math.min(was, it.qty);
        const deliveries = (old.deliveries || []).map(d => ({ _id: d._id, qty: d.qty, date: d.date }));
        let diff = nowQty - was;
        if (diff > 1e-9) { if (deliveries.length) deliveries[deliveries.length - 1].qty += diff; else deliveries.push({ qty: diff, date: inv.date }); }
        else while (diff < -1e-9 && deliveries.length) {
          const d = deliveries[deliveries.length - 1], take = Math.min(d.qty, -diff);
          d.qty -= take; diff += take; if (d.qty <= 1e-9) deliveries.pop();
        }
        it.deliveredQty = nowQty; it.deliveries = deliveries;
        if (Math.abs(nowQty - was) > 1e-9) stockMoves.push([it, nowQty - was]);
      }
      for (const o of inv.items) if (!used.has(String(o._id)) && o.trackStock !== false && (o.deliveredQty || 0) > 0) stockMoves.push([o, -(o.deliveredQty || 0)]);
    } else for (const it of items) { it.deliveredQty = 0; it.deliveries = []; }

    // ── the date: checked now, moved below with everything else (planDateMove) ──
    let dateMove = null, newDate = null;
    if (body.date !== undefined && body.date !== null && body.date !== '') {
      const nd = new Date(body.date);
      if (isNaN(nd)) return res.status(400).json({ error: 'Invalid date' });
      if (dayOf(nd) !== dayOf(inv.date)) {
        newDate = nd;
        if (isBill) dateMove = await planDateMove(inv, nd, items);
      }
    }

    // ── the bill's own book entries (the sale and its taxes; payments are left alone) ──
    let raiseRows = [];
    if (isBill) {
      const rows = await Ledger.find({ sourceType: 'invoice', sourceId: inv._id });
      const isPayment = r => !!r.narration || (r.account === 'Accounts Receivable' && (r.credit || 0) > 0)
        || (['cash', 'bank', 'cheque'].includes(r.accountType) && (r.debit || 0) > 0);
      raiseRows = rows.filter(r => !isPayment(r));
      const arRaised = raiseRows.filter(r => r.account === 'Accounts Receivable').reduce((s, r) => s + (r.debit || 0), 0);
      if (Math.abs(arRaised - (inv.total || 0)) > 0.01)
        return res.status(400).json({ error: `This bill's book entries (${fmt(arRaised)}) don't match its total (${fmt(inv.total)}), so it can't be edited safely. Check it in the Ledger.` });
    }

    // ── apply to the bill (checked before anything else is changed) ──
    const before = { items: inv.items, discount: inv.discount, taxInclusive: inv.taxInclusive, taxInvoice: inv.taxInvoice, total: inv.total };
    const changes = describeEdit(before, lines, upd);
    const DETAILS = ['customerTin', 'customerAddress', 'customerPhone', 'placeOfSupply', 'notes'];
    for (const k of DETAILS) if (body[k] !== undefined && String(body[k] || '') !== String(inv[k] || '')) { changes.push(k === 'notes' ? 'Notes changed' : 'Buyer details changed'); inv[k] = String(body[k] || ''); }
    for (const k of ['dueDate', 'dateOfDelivery']) if (body[k] !== undefined) {
      const v = body[k] ? new Date(body[k]) : undefined;
      if (v && isNaN(v)) return res.status(400).json({ error: 'Invalid date' });
      const was = inv[k] ? new Date(inv[k]).toISOString().slice(0, 10) : '', now = v ? v.toISOString().slice(0, 10) : '';
      if (was !== now) { changes.push(k === 'dueDate' ? `Due date ${was || 'none'} → ${now || 'none'}` : 'Date of delivery changed'); inv[k] = v; }
    }
    if (!inv.customer && body.customerName !== undefined) {
      const nm = String(body.customerName || '').trim() || 'Walk-in Customer';
      if (nm !== inv.customerName) { changes.push(`Name on the bill ${inv.customerName} → ${nm}`); inv.customerName = nm; }
    }
    if (newDate) {
      changes.push(`Date ${dayOf(inv.date)} → ${dayOf(newDate)}`);
      // goods handed over on the bill's day go with it
      const was = new Date(inv.date).getTime();
      for (const it of items) for (const d of it.deliveries || []) if (d.date && new Date(d.date).getTime() === was) d.date = newDate;
      inv.date = newDate;
    }
    if (!changes.length) return res.json(inv);
    const oldTotal = r2(inv.total);
    inv.items = items;
    inv.subtotal = subtotal; inv.taxAmount = totalTax; inv.businessTaxAmount = businessTaxTotal; inv.taxBreakdown = breakdown;
    inv.discount = upd.discount; inv.taxInclusive = upd.taxInclusive; inv.taxInvoice = upd.taxInvoice;
    inv.total = total;
    if (!isBill) inv.balance = total;
    inv.edits = [...(inv.edits || []), { at: new Date(), by: (req.user && (req.user.name || req.user.username)) || '', oldTotal, newTotal: total, changes }];
    await inv.validate();

    if (isBill) {
      // stock: only the difference in what was handed over
      for (const [it, q] of stockMoves) { if (q > 0) await deductStock(it, q); else await restoreStock(it, -q); }
      // book entries: the sale and tax rows again, in the same place in statements (same date / time)
      const first = raiseRows.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0];
      const desc = (raiseRows.find(r => r.account === 'Accounts Receivable') || {}).description || `Invoice ${inv.invoiceNo}`;
      const fresh = invoiceRaiseEntries(inv, breakdown, desc, taxMap).map(r => first && first.createdAt ? { ...r, createdAt: first.createdAt } : r);
      await Ledger.deleteMany({ _id: { $in: raiseRows.map(r => r._id) } });
      await Ledger.insertMany(fresh);
      if (dateMove) await applyDateMove(dateMove);
      // the customer owes the difference
      if (inv.customer && Math.abs(total - oldTotal) > 0.004) await Customer.findByIdAndUpdate(inv.customer, { $inc: { balance: r2(total - oldTotal) } });
    }
    await inv.save();
    res.json(inv);
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

// DELETE invoice / proforma / credit note
router.delete('/:id', requirePermission('invoices', 'proformas'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const inv = await Invoice.findById(req.params.id);
    if (!inv) return res.status(404).json({ error:'Not found' });
    // A quotation holds no money or stock; a bill or credit note needs its own switch (Users)
    if (inv.type !== 'proforma' && !hasPermission(req, 'deleteInvoices')) return res.status(403).json({ error: noAccess('deleteInvoices') });

    if (inv.type === 'invoice') {
      if (await Invoice.exists({ creditNoteFor: inv._id }))
        return res.status(400).json({ error: 'This invoice has credit notes. Delete those first.' });
      const rcpt = await CustomerReceipt.findOne({ 'allocations.invoice': inv._id }).select('receiptNo creditNoteNo');
      if (rcpt) return res.status(400).json({ error: `Receipt ${rcpt.receiptNo} paid or refunded part of this invoice. Undo it first (${rcpt.creditNoteNo ? 'Accounts → Credit Notes → ' + rcpt.creditNoteNo : 'Customers → Payment → History'}).` });
      const fromCn = await CustomerReceipt.findOne({ 'appliedTo.invoice': inv._id }).select('receiptNo creditNoteNo');
      if (fromCn) return res.status(400).json({ error: `Credit from ${fromCn.creditNoteNo} (${fromCn.receiptNo}) paid part of this invoice. Undo it first (Accounts → Credit Notes → ${fromCn.creditNoteNo}).` });
      const brc = await BankReceipt.findOne({ 'links.invoice': inv._id }).select('receiptNo');
      if (brc) return res.status(400).json({ error: `Bank money ${brc.receiptNo} is linked to this invoice. Undo that link first (Banking → To link).` });
      if (await BankStatementLine.exists({ 'matches.refId': inv._id }))
        return res.status(400).json({ error: 'This invoice is matched to a bank statement line. Undo that reconciliation first.' });
      const chqs = await Cheque.find({ invoice: inv._id });
      const used = chqs.find(c => c.status !== 'pending');
      if (used) return res.status(400).json({ error: `Cheque #${used.chequeNo} for this invoice is already ${used.status}. Reverse it first.` });
      // money paid on top of the bill: held money goes with it (if none was paid out); advance must be undone first
      await heldMoney.removeForInvoice(inv);

      // Reverse cash/bank balances for payments received (from this invoice's ledger rows)
      const payRows = await Ledger.find({ sourceType: 'invoice', sourceId: inv._id, accountType: { $in: ['bank','cash'] }, debit: { $gt: 0 } });
      for (const r of payRows) {
        if (r.accountType === 'bank') await BankAccount.findOneAndUpdate({ name: r.account }, { $inc: { currentBalance: -r.debit } });
        else await CashAccount.findOneAndUpdate({ name: r.account }, { $inc: { currentBalance: -r.debit } });
      }
      await Cheque.deleteMany({ invoice: inv._id, status: 'pending' });

      // Restore only the delivered-and-not-returned stock
      for (const item of inv.items || [])
        await restoreStock(item, Math.max(0, (item.deliveredQty || 0) - (item.returnedQty || 0)));
      if (inv.customer && inv.balance > 0)
        await Customer.findByIdAndUpdate(inv.customer, { $inc: { balance: -inv.balance } });
    }

    if (inv.type === 'credit_note') {
      const rf = await CustomerReceipt.findOne({ creditNote: inv._id, bounced: { $ne: true } }).select('receiptNo');
      if (rf) return res.status(400).json({ error: `Refund ${rf.receiptNo} was made on this credit note. Undo it first (Accounts → Credit Notes).` });
      await CustomerReceipt.deleteMany({ creditNote: inv._id, bounced: true });   // cheques that came back: nothing left to undo
      // Put the return back onto the original invoice
      const orig = inv.creditNoteFor ? await Invoice.findById(inv.creditNoteFor) : null;
      if (orig) {
        for (const ci of inv.items || []) {
          const line = orig.items.find(i => String(i.product || '') === String(ci.product || '') && i.productName === ci.productName && (i.returnedQty || 0) >= ci.qty);
          if (line) line.returnedQty -= ci.qty;
        }
        orig.credited = Math.max(0, (orig.credited || 0) - inv.total);
        await orig.save();
      }
      if (inv.customer) await Customer.findByIdAndUpdate(inv.customer, { $inc: { balance: inv.total } });
      // Take back stock that the return put on the shelf
      if (inv.restocked) for (const ci of inv.items || []) await restoreStock(ci, -(ci.restockedQty ?? ci.qty));
    }

    await Ledger.deleteMany({ sourceId:inv._id, sourceType:'invoice' });
    await Invoice.findByIdAndDelete(req.params.id);
    res.json({ message:'Deleted' });
  } catch(err) { res.status(err.status || 500).json({ error:err.message }); }
});

// Bills saved before the type's name was stored on them: fill it in once the database is up
async function fillInvoiceTypeNames() {
  try {
    // (unref: waiting for the database never keeps the process alive on its own)
    if (mongoose.connection.readyState !== 1) return setTimeout(fillInvoiceTypeNames, 5000).unref();
    for (const t of await InvoiceType.find().select('name').lean())
      await Invoice.updateMany({ invoiceType: t._id, $or: [{ invoiceTypeName: '' }, { invoiceTypeName: null }, { invoiceTypeName: { $exists: false } }] }, { $set: { invoiceTypeName: t.name } });
  } catch (e) { console.log('Invoice type names not filled in:', e.message); }
}
setTimeout(fillInvoiceTypeNames, 4000).unref();

// Bills left saying "paid" / "partial" though nothing (or not all) is paid any more (a payment undone or a
// cheque bounced before the status rule covered it): put the status right once the database is up
async function fixPaidStatuses() {
  try {
    if (mongoose.connection.readyState !== 1) return setTimeout(fixPaidStatuses, 5000).unref();
    await Invoice.updateMany({ type: 'invoice', status: { $in: ['paid', 'partial'] }, balance: { $gt: 0.001 }, paid: { $lte: 0.001 } }, { $set: { status: 'pending' } });
    await Invoice.updateMany({ type: 'invoice', status: 'paid', balance: { $gt: 0.001 }, paid: { $gt: 0.001 } }, { $set: { status: 'partial' } });
  } catch (e) { console.log('Invoice statuses not checked:', e.message); }
}
setTimeout(fixPaidStatuses, 6000).unref();

module.exports = router;
module.exports.generateInvoiceNumber = generateInvoiceNumber;   // for tests
