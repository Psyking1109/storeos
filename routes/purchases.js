const router = require('express').Router();
const mongoose = require('mongoose');
const Purchase = require('../models/Purchase');
const Product = require('../models/Product');
const Supplier = require('../models/Supplier');
const CashEntry = require('../models/CashEntry');
const Ledger = require('../models/Ledger');
const CashAccount = require('../models/CashAccount');
const BankAccount = require('../models/BankAccount');
const Cheque = require('../models/Cheque');
const Settings = require('../models/Settings');
const LedgerAccount = require('../models/LedgerAccount');
const { loadTaxMap, purchaseTaxRow, ROW_TYPE } = require('../utils/taxAccounts');
const { requireSwitch: sw } = require('../middleware/auth');

// Every supplier payment is a payment stage: Dr Accounts Payable, Cr the actual cash/bank account
// (or Cheques Payable for a cheque we write, which hits the bank when it clears).
function stagePaymentError(p) {
  if (!(Number(p.amount) > 0)) return 'Amount required';
  if (p.paymentMode === 'bank' && !p.bankAccount) return 'Select the bank account the payment was made from';
  if ((p.paymentMode || 'cash') === 'cash' && !p.cashAccount) return 'Select the cash account the payment was made from';
  if (p.paymentMode === 'cheque' && !p.reference) return 'Enter the cheque number in Reference';
  if (!['cash', 'bank', 'cheque'].includes(p.paymentMode || 'cash')) return 'To pay with a cheque you received, endorse it from Cheques';
  return null;
}
async function payPurchase(po, p) {
  // the supplier's bill number is required for every payment (the PO's own one is used if it has one)
  const billNo = String(p.billNo || '').trim() || po.supplierBillNo || '';
  if (!billNo) { const e = new Error(`Enter the supplier's bill number for ${po.purchaseNo}`); e.status = 400; throw e; }
  if (!po.supplierBillNo) po.supplierBillNo = billNo;
  const amount = Number(p.amount);
  const date = p.date ? new Date(p.date) : new Date();
  // Older POs kept an up-front payment in `paid` without a stage; keep it once stages take over
  if (!po.paymentStages.length && po.paid > 0)
    po.paymentStages.push({ date: po.date, amount: po.paid, paymentMode: po.paymentMode || 'cash', description: 'Paid when PO was created' });

  const stage = po.paymentStages.create({ date, amount, paymentMode: p.paymentMode || 'cash',
    reference: p.reference || '', description: p.description || '', billNo });
  let account = 'Cash', accountType = 'cash';
  if (p.paymentMode === 'bank') {
    const acc = await BankAccount.findByIdAndUpdate(p.bankAccount, { $inc: { currentBalance: -amount } });
    if (!acc) throw new Error('Bank account not found');
    stage.bankAccount = acc._id; account = acc.name; accountType = 'bank';
  } else if (p.paymentMode === 'cheque') {
    // Our cheque, drawn on one of our bank accounts (p.bankAccount): it leaves that bank when marked cleared.
    // p.chequeId: one cheque paying several POs (Suppliers → Pay) — already written, this PO takes its part.
    let chq = p.chequeId ? await Cheque.findById(p.chequeId) : null;
    if (!chq) {
      const bank = p.bankAccount && mongoose.isValidObjectId(p.bankAccount) ? await BankAccount.findById(p.bankAccount) : null;
      chq = await Cheque.create({ chequeNo: p.reference, direction: 'issued', amount, date,
        dueDate: p.chequeDate || date, party: po.supplierName || 'Supplier', partyId: po.supplier,
        account: bank ? bank._id : undefined, accountName: bank ? bank.name : '',
        reference: po.purchaseNo, purchase: po._id, status: 'pending', postedBy: 'purchase' });
    }
    stage.cheque = chq._id; account = 'Cheques Payable'; accountType = 'cheque';
  } else {
    const acc = await CashAccount.findByIdAndUpdate(p.cashAccount, { $inc: { currentBalance: -amount } });
    if (!acc) throw new Error('Cash account not found');
    stage.cashAccount = acc._id; account = acc.name;
    await CashEntry.create({ date, type: 'out', category: 'Purchase Payment', description: `Payment for ${po.purchaseNo} - ${po.supplierName || ''}`,
      reference: po.purchaseNo, amount, paymentMode: 'cash', cashAccount: stage.cashAccount, cashAccountName: stage.cashAccount ? account : '', notes: `stage:${stage._id}` });
  }
  po.paymentStages.push(stage);
  await po.save();
  if (po.supplier) await Supplier.findByIdAndUpdate(po.supplier, { $inc: { balance: -amount } });
  {
    const base = { date, description: `Payment ${po.purchaseNo}${po.supplierName ? ' — ' + po.supplierName : ''}`, reference: po.purchaseNo,
      sourceType: 'purchase', sourceId: po._id, narration: `stage:${stage._id}`, ...(p.moneyId ? { moneyId: p.moneyId } : {}) };
    await Ledger.insertMany([
      { ...base, account: 'Accounts Payable', accountType: 'payable', debit: amount, credit: 0 },
      { ...base, account, accountType, debit: 0, credit: amount },
    ]);
  }
  return po;
}

async function nextPurchaseNo() {
  const last = await Purchase.findOne().sort({ createdAt: -1 });
  if (!last) return 'PO-0001';
  const num = parseInt((last.purchaseNo.split('-')[1]) || 0) + 1;
  return `PO-${String(num).padStart(4, '0')}`;
}

// Spread the product-cost part of each extra cost over the lines, by the row's method:
// value (line value), qty (quantity) or equal (same per line). Older rows spread their whole amount.
// Each line's part (0–1) of an extra cost row, by the row's method
function landWeights(items, lc) {
  let w = lc.method === 'qty' ? items.map(i => fullQty(i, i.qty || 0)) : lc.method === 'equal' ? items.map(() => 1) : items.map(i => i.lineTotal || 0);
  let tw = w.reduce((s, x) => s + x, 0);
  if (!tw) { w = items.map(() => 1); tw = items.length; }
  return w.map(x => x / tw);
}
// Claimable tax on an extra cost row that belongs to the goods (not into cost: it is claimed back)
const rowClaimTax = lc => (lc.kind && (lc.kind === 'tax' || lc.addToCost) ? rowTaxes(lc).filter(t => t.claimable).reduce((s, t) => s + (t.amount || 0), 0) : 0);
function distributeLanding(items, landingCosts) {
  const shares = items.map(() => 0), claim = items.map(() => 0);
  for (const lc of landingCosts) {
    const amt = lc.kind ? (lc.landedAmount || 0) : (lc.amount || 0), ct = rowClaimTax(lc);
    if ((!amt && !ct) || !items.length) continue;
    landWeights(items, lc).forEach((x, k) => { shares[k] += amt * x; claim[k] += ct * x; });
  }
  items.forEach((item, k) => { item._claimTax = (item._claimTax || 0) + claim[k]; });
  return items.map((item, k) => ({ ...item, landingCostShare: shares[k], finalUnitCost: (item.unitCost || 0) + (item.qty ? shares[k] / item.qty : 0) }));
}

// Everything computePurchase / buildPurchaseLedger look up: tax accounts, the default extra-cost
// account (Settings) and the Chart of Accounts types.
async function purchaseContext() {
  const [taxMap, settings, accs] = await Promise.all([loadTaxMap(), Settings.getSingleton(), LedgerAccount.find({ active: true }).lean()]);
  return { taxMap, landingAccount: settings.defaultLandingCostAccount || 'Landing Costs',
    accType: Object.fromEntries(accs.map(a => [a.name, ROW_TYPE[a.type] || 'expense'])) };
}

const r2 = x => Math.round(x * 100) / 100;
// Lines bought loose (kg…): their quantity in the product's full units (bags…), and the cost of one full unit
const looseConv = it => (it && it.looseMode && Number(it.looseConversion) > 0 ? Number(it.looseConversion) : 0);
const fullQty = (it, q) => (looseConv(it) ? q / looseConv(it) : q);
const fullCost = it => (it.finalUnitCost || it.unitCost || 0) * (looseConv(it) || 1);
// Stock in or out for a line: loose lines move loose stock (whole units carried over, as Inventory does)
async function moveLineStock(it, q, sign) {
  if (!it.product || !q) return;
  const conv = looseConv(it);
  if (!conv) { await Product.findByIdAndUpdate(it.product, { $inc: { stock: sign * q } }); return; }
  const prod = await Product.findById(it.product);
  if (!prod) return;
  const pc = prod.allowLoose && prod.looseConversion > 0 ? prod.looseConversion : conv;
  const loose = (prod.stock || 0) * pc + (prod.looseStock || 0) + sign * q * (pc / conv);
  await Product.findByIdAndUpdate(it.product, { $set: Product.splitLoose(0, loose, pc) });
}
const asBool = v => v === true || v === 'true';
const unset = v => v === undefined || v === null || v === '';

// A tax-aware extra-cost row. The server works out every figure from what was entered:
//   cost, no tax: base = entered | tax included: tax = total × rate / (100 + rate) | tax on top: tax = base × rate / 100
//   tax paid (duty, import VAT…): base = 0, tax = entered
// Product-cost part = addToCost ? base + (claimable ? 0 : tax) : 0 — claimable tax never enters cost.
function extraCostRow(lc, ctx, exRate) {
  const what = lc.description || 'Extra cost';
  if (!['cost', 'tax'].includes(lc.kind)) throw new Error(`${what}: unknown extra cost type`);
  if (isNotice(lc)) return noticeRow(lc, ctx);
  if (lc.currency && lc.currency !== 'LKR' && lc.amountForeign) lc.entered = lc.amountForeign * exRate;
  const entered = r2(Number(lc.entered) || 0);
  if (!(entered > 0)) throw new Error(`${what}: enter an amount more than 0`);
  lc.entered = entered;
  if (lc.kind === 'tax') lc.taxMode = 'none';
  const mode = lc.kind === 'tax' ? 'tax' : (lc.taxMode || 'none');
  if (!['none', 'included', 'added', 'tax'].includes(mode)) throw new Error(`${what}: unknown tax option`);
  let tax = null;
  if (mode !== 'none') {
    tax = ctx.taxMap[lc.taxCode];
    if (!tax) throw new Error(`${what}: choose a tax from Tax Rates${lc.taxCode ? ` ("${lc.taxCode}" is not an active tax)` : ''}`);
  } else lc.taxCode = '';
  let rate = 0;
  if (mode === 'included' || mode === 'added') {
    rate = unset(lc.taxRate) ? tax.rate : Number(lc.taxRate);
    if (!(rate >= 0)) throw new Error(`${what}: the tax rate must be 0 or more`);
  }
  let base, t;
  if (mode === 'none')          { base = entered; t = 0; }
  else if (mode === 'included') { t = r2(entered * rate / (100 + rate)); base = r2(entered - t); }
  else if (mode === 'added')    { base = entered; t = r2(base * rate / 100); }
  else                          { base = 0; t = entered; }
  lc.taxRate = (mode === 'included' || mode === 'added') ? rate : undefined;
  lc.baseAmount = base; lc.taxAmount = t; lc.amount = r2(base + t);
  lc.claimable = t ? (unset(lc.claimable) ? tax.creditable : asBool(lc.claimable)) : false;
  lc.addToCost = unset(lc.addToCost) ? (lc.kind === 'cost' ? true : !lc.claimable) : asBool(lc.addToCost);
  lc.costAccount = lc.kind === 'cost' ? (lc.costAccount || ctx.landingAccount) : '';
  if (lc.costAccount && lc.costAccount !== ctx.landingAccount && !ctx.accType[lc.costAccount])
    throw new Error(`${what}: "${lc.costAccount}" is not an active account in the Chart of Accounts`);
  lc.landedAmount = lc.addToCost ? r2(base + (lc.claimable ? 0 : t)) : 0;
  lc.isImportTax = false;
  delete lc.parts;
  payTail(lc, what);
}

// A Customs assessment notice: one extra cost made of lines (CID, PAL, VAT…), as typed from the notice.
// A line linked to a Tax Rate goes to that tax: claimable (per Tax Rates, e.g. VAT) to the tax account and not
// into cost; not claimable to the tax's cost account and into the goods' cost. Lines not linked are labels:
// their amounts go to the extra-cost account and into the goods' cost.
const isNotice = lc => lc.kind === 'tax' && Array.isArray(lc.parts) && lc.parts.length > 0;
function noticeRow(lc, ctx) {
  const nt = lc.notice || {};
  lc.notice = { customsRef: String(nt.customsRef || '').trim(), assessmentRef: String(nt.assessmentRef || '').trim(), declarant: String(nt.declarant || '').trim() };
  if (!String(lc.description || '').trim()) lc.description = 'Customs assessment' + (lc.notice.assessmentRef || lc.notice.customsRef ? ' ' + (lc.notice.assessmentRef || lc.notice.customsRef) : '');
  const what = lc.description;
  const parts = [];
  for (const p0 of lc.parts) {
    const amount = r2(Number(p0.amount) || 0);
    if (!amount) continue;
    const code = String(p0.code || '').trim(), name = String(p0.name || '').trim() || code;
    if (!name) throw new Error(`${what}: every line needs a name`);
    if (amount < 0) throw new Error(`${what}: ${name} can't be below 0`);
    const p = { code, name, amount, taxCode: String(p0.taxCode || '').trim() };
    if (p.taxCode) {
      const t = ctx.taxMap[p.taxCode];
      if (!t) throw new Error(`${what}: ${name} is linked to "${p.taxCode}", which is not an active tax in Tax Rates`);
      p.claimable = unset(p0.claimable) ? !!t.creditable : asBool(p0.claimable);
    }
    parts.push(p);
  }
  if (!parts.length) throw new Error(`${what}: enter the amount of at least one line`);
  const base = r2(parts.filter(p => !p.taxCode).reduce((s, p) => s + p.amount, 0));
  const tax = r2(parts.filter(p => p.taxCode).reduce((s, p) => s + p.amount, 0));
  const costTax = r2(parts.filter(p => p.taxCode && !p.claimable).reduce((s, p) => s + p.amount, 0));
  lc.parts = parts;
  lc.taxMode = 'none'; lc.taxCode = ''; lc.taxRate = undefined; lc.currency = 'LKR'; lc.amountForeign = 0;
  lc.entered = r2(base + tax); lc.baseAmount = base; lc.taxAmount = tax; lc.amount = lc.entered;
  lc.claimable = tax > 0 && parts.every(p => !p.taxCode || p.claimable);
  lc.addToCost = true;
  lc.costAccount = base ? (lc.costAccount || ctx.landingAccount) : '';
  if (lc.costAccount && lc.costAccount !== ctx.landingAccount && !ctx.accType[lc.costAccount])
    throw new Error(`${what}: "${lc.costAccount}" is not an active account in the Chart of Accounts`);
  lc.landedAmount = r2(base + costTax);
  lc.isImportTax = false;
  payTail(lc, what);
}
// What is shared by every tax-aware row: how it's spread, how it's paid
function payTail(lc, what) {
  if (!['value', 'qty', 'equal'].includes(lc.method)) lc.method = 'value';
  lc.payMode = ['cash', 'bank'].includes(lc.payMode) ? lc.payMode : 'owe';
  if (lc.payMode === 'cash' && !lc.cashAccount) throw new Error(`${what}: select the cash account it was paid from`);
  if (lc.payMode === 'bank' && !lc.bankAccount) throw new Error(`${what}: select the bank account it was paid from`);
  if (lc.payMode !== 'cash') delete lc.cashAccount;
  if (lc.payMode !== 'bank') delete lc.bankAccount;
}
// The tax amounts of a row: each linked line of a notice, or the row's one tax
const rowTaxes = lc => isNotice(lc) ? lc.parts.filter(p => p.taxCode).map(p => ({ taxCode: p.taxCode, amount: p.amount, claimable: !!p.claimable }))
  : lc.taxAmount ? [{ taxCode: lc.taxCode, amount: lc.taxAmount, claimable: !!lc.claimable }] : [];

// ── Extra costs paid directly from cash / bank (not added to what you owe the supplier) ──
const paidDirect = lc => !!lc.kind && ['cash', 'bank'].includes(lc.payMode);
const newRowId = () => new mongoose.Types.ObjectId().toString();
// The fields a person enters; if none changed, a saved row keeps its saved figures
const ROW_INPUT = ['kind', 'taxMode', 'entered', 'taxCode', 'taxRate', 'claimable', 'addToCost', 'costAccount', 'method', 'payMode', 'currency', 'amountForeign', 'description'];
const partsKey = x => JSON.stringify([(x.parts || []).map(p => [p.code || '', p.name || '', Number(p.amount) || 0, p.taxCode || '']),
  ['customsRef', 'assessmentRef', 'declarant'].map(k => (x.notice && x.notice[k]) || '')]);
const sameInput = (a, b) => ROW_INPUT.every(k => String(a[k] ?? '') === String(b[k] ?? '')) && partsKey(a) === partsKey(b);

// Check the cash / bank account exists before anything is saved; returns its name
async function directAccountName(lc) {
  const acc = lc.payMode === 'bank' ? await BankAccount.findById(lc.bankAccount) : await CashAccount.findById(lc.cashAccount);
  if (!acc) throw new Error(`${lc.description}: ${lc.payMode} account not found`);
  return acc.name;
}
// Dr the cost / tax accounts, Cr the cash / bank account, on the row's own date
function directLedgerRows(po, lc, ctx) {
  const base = { date: lc.date || po.date, reference: po.purchaseNo, sourceType: 'purchase', sourceId: po._id, narration: `extra:${lc.rowId}`,
    description: `${lc.description} — PO ${po.purchaseNo} (paid directly)` };
  const le = [];
  if (lc.baseAmount) le.push({ ...base, account: lc.costAccount, accountType: ctx.accType[lc.costAccount] || 'expense', debit: lc.baseAmount, credit: 0 });
  for (const t of rowTaxes(lc)) le.push(purchaseTaxRow(ctx.taxMap, t.taxCode, t.amount, t.claimable, base));
  le.push({ ...base, account: lc.moneyAccountName, accountType: lc.payMode, debit: 0, credit: lc.amount });
  return le;
}
// Same money movement as payPurchase
async function payExtraDirect(po, lc) {
  if (lc.payMode === 'bank') await BankAccount.findByIdAndUpdate(lc.bankAccount, { $inc: { currentBalance: -lc.amount } });
  else {
    await CashAccount.findByIdAndUpdate(lc.cashAccount, { $inc: { currentBalance: -lc.amount } });
    const ce = await CashEntry.create({ date: lc.date || po.date, type: 'out', category: 'Purchase Extra Cost', description: `${lc.description} for ${po.purchaseNo}${po.supplierName ? ' - ' + po.supplierName : ''}`,
      reference: po.purchaseNo, amount: lc.amount, paymentMode: 'cash', cashAccount: lc.cashAccount, cashAccountName: lc.moneyAccountName });
    lc.cashEntry = ce._id;
  }
}
async function undoExtraDirect(po, lc) {
  if (lc.payMode === 'bank' && lc.bankAccount) await BankAccount.findByIdAndUpdate(lc.bankAccount, { $inc: { currentBalance: lc.amount } });
  if (lc.payMode === 'cash' && lc.cashAccount) await CashAccount.findByIdAndUpdate(lc.cashAccount, { $inc: { currentBalance: lc.amount } });
  if (lc.cashEntry) await CashEntry.findByIdAndDelete(lc.cashEntry);
  await Ledger.deleteMany({ sourceType: 'purchase', sourceId: po._id, narration: `extra:${lc.rowId}` });
}

router.get('/', async (req, res) => {
  try {
    const { status, supplier, purchaseType, from, to } = req.query;
    let q = {};
    if (status)       q.status = status;
    if (supplier)     q.supplier = supplier;
    if (purchaseType) q.purchaseType = purchaseType;
    // Purchases → Open / Finalized filter (items locked or not)
    if (req.query.isFinalized === 'true') q.isFinalized = true;
    else if (req.query.isFinalized === 'false') q.isFinalized = { $ne: true };
    if (from || to) { q.date = {}; if (from) q.date.$gte = new Date(from); if (to) { const d = new Date(to); d.setHours(23,59,59); q.date.$lte = d; } }
    const purchases = await Purchase.find(q).populate('supplier', 'name').sort({ date: -1 });
    res.json(purchases);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const p = await Purchase.findById(req.params.id).populate('supplier');
    if (!p) return res.status(404).json({ error: 'Not found' });
    res.json(p);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Item loop, item taxes, extra (landing) costs and totals. Mutates `data` exactly as POST / always
// has; returns the figures buildPurchaseLedger needs. Taxes are gathered per code into
// data.taxTotals; whether each is claimable comes from Setup → Tax Rates (taxMap).
function computePurchase(data, ctx) {
  const taxMap = ctx.taxMap;
  const isImport = data.purchaseType === 'import';
  const exRate = isImport ? (data.exchangeRate || 1) : 1;
  let subForeign = 0, subLKR = 0, totalTax = 0;
  const taxTotals = {};
  // this purchase's own choice (PATCH /:id/tax-claim) wins over Tax Rates
  const ov = data.claimOverrides || {};
  const creditable = code => Object.prototype.hasOwnProperty.call(ov, code) ? !!ov[code] : !!(taxMap[code] && taxMap[code].creditable);
  const owedTax = {};   // posted with the purchase (Cr Accounts Payable); taxTotals also shows paid-directly taxes
  const addTax = (code, name, amt, claimable, owed = true) => {
    if (!amt) return;
    const c = code || '', k = c + '|' + (claimable ? 1 : 0);
    for (const m of owed ? [taxTotals, owedTax] : [taxTotals]) {
      if (!m[k]) m[k] = { taxCode: c, taxName: name || (taxMap[c] && taxMap[c].name) || c, amount: 0, claimable };
      m[k].amount += amt;
    }
  };

  for (const item of data.items) {
    if (isImport) { item.unitCostForeign = item.unitCostForeign || 0; item.unitCost = item.unitCostForeign * exRate; }
    item.lineSubtotal = (item.qty || 0) * (item.unitCost || 0);
    subForeign += (item.qty || 0) * (item.unitCostForeign || 0);
    let itemTax = 0, costTax = 0, claimTax = 0;
    // Prices that include tax: the tax is split out of the price (net = price ÷ (1 + rates)); the line total stays
    const incl = !!data.taxInclusive && item.taxLines && item.taxLines.length;
    const rates = incl ? item.taxLines.reduce((s, tl) => s + (Number(tl.rate) || 0), 0) : 0;
    const net = incl ? item.lineSubtotal / (1 + rates / 100) : item.lineSubtotal;
    if (item.taxLines && item.taxLines.length) {
      item.taxLines = item.taxLines.map(tl => {
        const amt = net * (tl.rate / 100);
        addTax(tl.taxCode, tl.taxName, amt, creditable(tl.taxCode));
        if (!creditable(tl.taxCode)) costTax += amt; else claimTax += amt;
        itemTax += amt; return { ...tl, amount: amt };
      });
    }
    item.taxAmount = itemTax; item.lineTotal = incl ? item.lineSubtotal : item.lineSubtotal + itemTax;
    item._costTax = costTax; item._inclTax = incl ? itemTax : 0; item._claimTax = claimTax;
    totalTax += itemTax; subLKR += net;
  }

  let landingTotal = 0, landedTotal = 0;
  const costByAccount = {};   // cost part (base) of extra costs, per account
  const addCost = (acc, amt) => { if (amt) costByAccount[acc] = (costByAccount[acc] || 0) + amt; };
  for (const lc of (data.landingCosts || [])) {
    if (!lc.kind) {   // older row: unchanged behaviour (whole amount into cost, import taxes by code)
      if (lc.currency && lc.currency !== 'LKR' && lc.amountForeign) lc.amount = lc.amountForeign * exRate;
      if (lc.isImportTax) addTax(lc.taxCode, '', lc.amount || 0, creditable(lc.taxCode));
      else addCost(ctx.landingAccount, lc.amount || 0);
      lc.landedAmount = lc.amount || 0;
    } else {
      if (!lc._frozen) extraCostRow(lc, ctx, exRate);
      delete lc._frozen;
      if (paidDirect(lc)) {   // its own rows (directLedgerRows); not part of the purchase total
        for (const t of rowTaxes(lc)) addTax(t.taxCode, '', t.amount, t.claimable, false);
        landedTotal += lc.landedAmount || 0;
        continue;
      }
      addCost(lc.costAccount, lc.baseAmount);
      for (const t of rowTaxes(lc)) addTax(t.taxCode, '', t.amount, t.claimable);
    }
    landingTotal += lc.amount || 0;
    landedTotal += lc.landedAmount || 0;
  }

  data.items = distributeLanding(data.items, data.landingCosts || []);
  // Non-claimable item tax is part of what the goods cost (older purchases: unchanged)
  for (const item of data.items) {
    if (item.qty && item._inclTax) item.finalUnitCost -= item._inclTax / item.qty;   // the price had the tax in it
    if ((data.taxVersion >= 1 || item._inclTax) && item.qty) item.finalUnitCost += item._costTax / item.qty;
    // what one unit cost with the taxes that are claimed back (for pricing with tax)
    item.claimTaxUnit = item.qty ? (item._claimTax || 0) / item.qty : 0;
    delete item._costTax; delete item._inclTax; delete item._claimTax;
  }
  data.subtotalForeign = subForeign; data.subtotal = subLKR;
  data.taxAmount = totalTax; data.landingCostTotal = landingTotal;
  data.landedCostTotal = landedTotal;
  data.importTaxTotal = (data.landingCosts || []).filter(lc => !lc.kind && lc.isImportTax).reduce((s, lc) => s + (lc.amount || 0), 0);
  data.taxTotals = Object.values(taxTotals);
  data.total = subLKR + totalTax + landingTotal;
  data.balance = data.total - (data.paid || 0);
  return { subLKR, costByAccount, taxTotals: Object.values(owedTax), total: data.total };
}

// ── Cost breakdown: how each line's cost per unit is made up ──
// src: a purchase (saved or as on screen). Saved extra-cost rows keep their saved figures (frozen).
function costBreakdown(src, ctx, frozen) {
  const cp = x => JSON.parse(JSON.stringify(x));
  const data = { purchaseType: src.purchaseType, exchangeRate: src.exchangeRate, taxInclusive: !!src.taxInclusive, taxVersion: src.taxVersion || 0,
    paid: 0, items: (src.items || []).map(cp), claimOverrides: cp(src.claimOverrides || {}),
    landingCosts: (src.landingCosts || []).map(cp).map((c, i) => (c.kind && frozen && frozen(c, i) ? { ...frozen(c, i), _frozen: true } : c)) };
  for (const it of data.items) { it.qty = Number(it.qty) || 0; it.unitCost = Number(it.unitCost) || 0; it.unitCostForeign = Number(it.unitCostForeign) || 0; it.taxLines = it.taxLines || []; }
  computePurchase(data, ctx);
  const ov = data.claimOverrides;
  const creditable = code => Object.prototype.hasOwnProperty.call(ov, code) ? !!ov[code] : !!(ctx.taxMap[code] && ctx.taxMap[code].creditable);
  const items = data.items, rows = data.landingCosts || [];
  const weights = rows.map(lc => landWeights(items, lc));
  return items.map((it, k) => {
    const q = it.qty || 0, per = v => (q ? v / q : 0), conv = looseConv(it) || 1;
    const incl = !!data.taxInclusive && it.taxLines.length > 0;
    const rates = incl ? it.taxLines.reduce((s, tl) => s + (Number(tl.rate) || 0), 0) : 0;
    const taxes = it.taxLines.map(tl => {
      const claimable = creditable(tl.taxCode);
      return { taxCode: tl.taxCode, taxName: tl.taxName || '', rate: tl.rate, perUnit: per(tl.amount || 0), claimable, inCost: !claimable && (data.taxVersion >= 1 || incl) };
    });
    const extras = [];
    rows.forEach((lc, r) => {
      const landed = (lc.kind ? lc.landedAmount : lc.amount) || 0, ct = rowClaimTax(lc), w = weights[r][k] || 0;
      if ((!landed && !ct) || !w) return;
      extras.push({ description: lc.description || (lc.kind === 'tax' ? 'Tax paid' : 'Extra cost'), method: lc.method || 'value', rowLanded: landed, rowClaim: ct,
        part: w, landedUnit: per(landed * w), claimUnit: per(ct * w) });
    });
    const cost = it.finalUnitCost || 0, claimUnit = it.claimTaxUnit || 0;
    return { productName: it.productName, product: it.product || null, qty: q, unit: it.unit || '', looseMode: !!it.looseMode, conv, baseUnit: it.baseUnit || '',
      foreign: data.purchaseType === 'import' ? { unit: it.unitCostForeign, rate: data.exchangeRate || 1, currency: src.currency || 'USD' } : null,
      unitPrice: it.unitCost || 0, inclusive: incl, netUnit: per(incl ? it.lineSubtotal / (1 + rates / 100) : it.lineSubtotal),
      taxes, extras, cost, claimUnit, costIncl: cost + claimUnit,
      oldTax: data.taxVersion < 1 && !incl && taxes.some(t => !t.claimable) };
  });
}
// A saved purchase's lines with the claimable tax per unit (older purchases didn't keep it)
async function savedBreakdown(po) {
  return costBreakdown(po.toObject ? po.toObject() : po, await purchaseContext(), c => c);
}
// Set a product's cost from a purchase line: the cost (books, stock value) and the cost with claimable tax
async function setProductCost(it, b) {
  const conv = looseConv(it) || 1;
  await Product.findByIdAndUpdate(it.product, { $set: { costPrice: fullCost(it), costInclTax: r2((b ? b.costIncl : (it.finalUnitCost || it.unitCost || 0)) * conv) } });
}

// The purchase's own ledger rows (payments are separate rows tagged narration 'stage:<id>').
// Built before anything is saved so a one-sided entry can never be written.
function buildPurchaseLedger(po, t, ctx) {
  const base = { date: po.date, reference: po.purchaseNo, sourceType: 'purchase', sourceId: po._id };
  const le = [
    { ...base, account: 'Purchases', accountType: 'purchases', debit: t.subLKR, credit: 0, description: `PO ${po.purchaseNo} — ${po.supplierName}` },
    { ...base, account: 'Accounts Payable', accountType: 'payable', debit: 0, credit: t.total, description: `PO ${po.purchaseNo} — ${po.supplierName}` },
  ];
  for (const tt of t.taxTotals)
    le.push(purchaseTaxRow(ctx.taxMap, tt.taxCode, tt.amount, tt.claimable, { ...base, description: `${tt.taxCode || 'Tax'} on PO ${po.purchaseNo}` }));
  for (const [account, amt] of Object.entries(t.costByAccount))
    le.push({ ...base, account, accountType: ctx.accType[account] || 'expense', debit: amt, credit: 0, description: `Extra costs PO ${po.purchaseNo}` });
  const dr = le.reduce((s, e) => s + e.debit, 0), cr = le.reduce((s, e) => s + e.credit, 0);
  if (Math.abs(dr - cr) > 0.005) throw new Error(`PO ${po.purchaseNo}: entries don't balance (Dr ${dr.toFixed(2)}, Cr ${cr.toFixed(2)}). Nothing was saved.`);
  return le.filter(e => e.debit || e.credit);
}

router.post('/', async (req, res) => {
  try {
    const data = { ...req.body };
    if (!data.supplier) delete data.supplier;
    if (!Array.isArray(data.items) || !data.items.length) return res.status(400).json({ error: 'Add at least one item' });
    const upFront = Number(data.paid) || 0;
    data.supplierBillNo = String(data.supplierBillNo || '').trim();
    if (upFront > 0 && !data.supplierBillNo) return res.status(400).json({ error: 'Enter the supplier\'s bill number (required when you pay)' });
    if (upFront > 0) {
      const pe = stagePaymentError({ amount: upFront, paymentMode: data.paymentMode, cashAccount: data.cashAccount, bankAccount: data.bankAccount, reference: data.chequeNo || data.paymentReference });
      if (pe) return res.status(400).json({ error: pe });
    }
    data.paid = 0; // recorded below as a payment stage
    if (!data.purchaseNo) data.purchaseNo = await nextPurchaseNo();
    for (const item of data.items) item.receivedQty = 0;
    data.taxVersion = 1;
    for (const lc of (data.landingCosts || [])) lc.rowId = newRowId();
    const ctx = await purchaseContext();
    const totals = computePurchase(data, ctx);
    const direct = (data.landingCosts || []).filter(paidDirect);
    for (const lc of direct) lc.moneyAccountName = await directAccountName(lc);
    // Stock no longer moves here: it moves when goods are received (POST /:id/receipts)
    data.receiptMode = 'staged';

    const purchase = new Purchase(data);
    const rows = buildPurchaseLedger(purchase, totals, ctx);
    for (const lc of direct) rows.push(...directLedgerRows(purchase, lc, ctx));
    await purchase.save();
    if (direct.length) {
      for (const lc of purchase.landingCosts.filter(paidDirect)) await payExtraDirect(purchase, lc);
      purchase.markModified('landingCosts');
      await purchase.save();
    }

    if (data.supplier && data.balance > 0) await Supplier.findByIdAndUpdate(data.supplier, { $inc: { balance: data.balance } });
    await Ledger.insertMany(rows);
    if (upFront > 0) await payPurchase(purchase, { amount: upFront, paymentMode: data.paymentMode, cashAccount: data.cashAccount,
      bankAccount: data.bankAccount, reference: data.chequeNo || data.paymentReference || '', description: 'Paid when PO was created', date: data.date });
    res.status(201).json(purchase);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.patch('/:id/payment', async (req, res) => {
  try {
    const { amount, paymentMode, cashAccount, bankAccount, chequeNo, date } = req.body;
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    const p = { amount, paymentMode, cashAccount, bankAccount, reference: chequeNo || '', chequeDate: req.body.chequeDate, date, description: 'Payment', billNo: req.body.billNo };
    const pe = stagePaymentError(p);
    if (pe) return res.status(400).json({ error: pe });
    res.json(await payPurchase(po, p));
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// POST add a payment stage to an existing purchase
router.post('/:id/payment-stage', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    const pe = stagePaymentError(req.body);
    if (pe) return res.status(400).json({ error: pe });
    res.json(await payPurchase(po, req.body));
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// ── Payments made before StoreOS, and payments already recorded (bank / till / cheque) linked to a PO ──
const AP = { account: 'Accounts Payable', accountType: 'payable' };
const OBE = { account: 'Opening Balance Equity', accountType: 'equity' };
const owedOn = po => r2((po.total || 0) - (po.paid || 0));
function bad(msg) { const e = new Error(msg); e.status = 400; throw e; }
const billOf = (po, b) => { const x = String(b || '').trim() || po.supplierBillNo || ''; if (!x) bad(`Enter the supplier's bill number for ${po.purchaseNo}`); return x; };

// POST a payment made before StoreOS: the PO is paid, the supplier owes less; no till / bank / Daily Report.
// Books: Dr Accounts Payable / Cr Opening Balance Equity. Body: { date, amount, billNo, description, taxCode, taxAmount, taxClaim }
router.post('/:id/previous-payment', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    const b = req.body || {};
    const amount = r2(Number(b.amount) || 0);
    if (!(amount > 0)) bad('Enter the amount paid');
    if (amount > owedOn(po) + 0.004) bad(`${po.purchaseNo} has only ${owedOn(po).toFixed(2)} left to pay`);
    const date = b.date ? new Date(b.date) : null;
    if (!date || isNaN(date)) bad('Enter the date it was paid');
    const billNo = billOf(po, b.billNo);
    const taxAmount = r2(Number(b.taxAmount) || 0), taxCode = String(b.taxCode || '').trim();
    if (taxAmount > 0 && !taxCode) bad('Choose which tax is in this payment');
    if (taxAmount > amount + 0.004) bad('The tax can\'t be more than the payment');
    const taxClaim = taxAmount > 0 && (b.taxClaim === true || b.taxClaim === 'true');
    const stage = po.paymentStages.create({ date, amount, paymentMode: 'previous', previous: true, billNo, reference: String(b.reference || ''),
      description: String(b.description || '').trim() || 'Paid before StoreOS', taxCode: taxAmount > 0 ? taxCode : '', taxAmount, taxClaim,
      taxClaimDate: taxClaim ? new Date() : undefined });
    po.paymentStages.push(stage);
    if (!po.supplierBillNo) po.supplierBillNo = billNo;
    await po.save();
    if (po.supplier) await Supplier.findByIdAndUpdate(po.supplier, { $inc: { balance: -amount } });
    const base = { date, reference: po.purchaseNo, sourceType: 'purchase', sourceId: po._id, narration: `stage:${stage._id}`,
      description: `Payment ${po.purchaseNo}${po.supplierName ? ' — ' + po.supplierName : ''} — paid before StoreOS` };
    await Ledger.insertMany([{ ...base, ...AP, debit: amount, credit: 0 }, { ...base, ...OBE, debit: 0, credit: amount }]);
    res.json(po);
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

// The other side of a money row: the row of the same entry on the opposite side for the same amount
async function otherSide(row) {
  const q = { sourceType: row.sourceType, sourceId: row.sourceId, _id: { $ne: row._id } };
  const amt = row.credit || row.debit;
  const sibs = await Ledger.find(q);
  return sibs.find(o => Math.abs((row.credit ? o.debit : o.credit) - amt) < 0.005 && (o.narration || '') === (row.narration || '')) || null;
}
const SINCE_DAYS = 180;

// GET payments already recorded that can be linked to this PO: ?mode=bank | cash | cheque
router.get('/:id/linkable', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const mode = req.query.mode;
    const since = new Date(Date.now() - SINCE_DAYS * 864e5);
    const out = [];
    if (mode === 'bank' || mode === 'cash') {
      const rows = await Ledger.find({ accountType: mode, credit: { $gt: 0 }, date: { $gte: since },
        sourceType: { $in: mode === 'bank' ? ['journal', 'bank'] : ['journal'] } }).sort({ date: -1 }).limit(300);
      for (const r of rows) {
        const o = await otherSide(r);
        if (!o || o.accountType === 'cash' || o.accountType === 'bank' || o.account === 'Cheques Payable') continue;   // own accounts / cheques
        out.push({ refType: 'ledger', refId: r._id, date: r.date, account: r.account, description: r.description, reference: r.reference || '', amount: r.credit, other: o.account });
      }
    } else if (mode === 'cheque') {
      const chqs = await Cheque.find({ direction: 'issued', status: { $in: ['pending', 'cleared'] }, opening: { $ne: true },
        date: { $gte: since } }).sort({ date: -1 }).limit(300);
      // ours, written on the Cheques page or a journal — not already paying a purchase / customer charge
      for (const c of chqs) if (!c.purchase && (!c.postedBy || c.postedBy === 'journal'))
        out.push({ refType: 'cheque', refId: c._id, date: c.date, chequeNo: c.chequeNo, account: c.accountName || '', description: `Cheque #${c.chequeNo} to ${c.party}`,
          reference: c.reference || '', amount: c.amount, status: c.status, other: c.contraAccount || '' });
    } else return res.status(400).json({ error: 'Choose cash, bank or cheque' });
    res.json(out);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST link a payment already recorded to this PO: { refType: 'ledger' | 'cheque', refId, billNo }.
// No money moves again; its entry now pays the supplier (Accounts Payable) for this PO. Undo puts it back.
router.post('/:id/link-payment', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.body.refId)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    const billNo = billOf(po, req.body.billNo);
    const stageId = new mongoose.Types.ObjectId();
    let stage;
    if (req.body.refType === 'ledger') {
      const row = await Ledger.findById(req.body.refId);
      if (!row || !['cash', 'bank'].includes(row.accountType) || !(row.credit > 0) || !['journal', 'bank'].includes(row.sourceType)) bad('That payment can\'t be linked (already linked, or not money paid out)');
      const o = await otherSide(row);
      if (!o || o.accountType === 'cash' || o.accountType === 'bank') bad('That is a move between your own accounts, not a payment');
      const amount = r2(row.credit);
      if (amount > owedOn(po) + 0.004) bad(`The payment is ${amount.toFixed(2)}, but ${po.purchaseNo} has only ${owedOn(po).toFixed(2)} left to pay`);
      const keep = r => ({ id: r._id, sourceType: r.sourceType, sourceId: r.sourceId, narration: r.narration || '', account: r.account, accountType: r.accountType });
      stage = { _id: stageId, date: row.date, amount, paymentMode: row.accountType, billNo, reference: row.reference || '',
        description: `Linked — ${row.description}`, linked: { kind: 'ledger', rows: [keep(row), keep(o)] } };
      if (row.accountType === 'bank') stage.bankAccount = (await BankAccount.findOne({ name: row.account }).select('_id') || {})._id;
      if (row.accountType === 'cash') stage.cashAccount = (await CashAccount.findOne({ name: row.account }).select('_id') || {})._id;
      const tag = { sourceType: 'purchase', sourceId: po._id, narration: `stage:${stageId}` };
      await Ledger.updateOne({ _id: row._id }, { $set: { ...tag, description: `Payment ${po.purchaseNo} — ${row.description}` } });
      await Ledger.updateOne({ _id: o._id }, { $set: { ...tag, ...AP, description: `Payment ${po.purchaseNo} — ${row.description}` } });
      if (po.supplier) await Supplier.findByIdAndUpdate(po.supplier, { $inc: { balance: -amount } });
    } else if (req.body.refType === 'cheque') {
      const chq = await Cheque.findById(req.body.refId);
      if (!chq || chq.direction !== 'issued' || chq.purchase || !['', 'journal', null, undefined].includes(chq.postedBy) || !['pending', 'cleared'].includes(chq.status))
        bad('That cheque can\'t be linked (already linked, or not one of ours)');
      if (chq.partyId && po.supplier && String(chq.partyId) !== String(po.supplier)) bad('That cheque was written to another supplier');
      const amount = r2(chq.amount);
      if (amount > owedOn(po) + 0.004) bad(`Cheque #${chq.chequeNo} is ${amount.toFixed(2)}, but ${po.purchaseNo} has only ${owedOn(po).toFixed(2)} left to pay`);
      // the cheque's other side (what it was written against)
      const gid = /^journal:(.+)$/.exec(chq.notes || '');
      const rows = await Ledger.find(gid ? { sourceType: 'journal', sourceId: gid[1] } : { sourceType: 'cheque', sourceId: chq._id });
      const o = rows.find(r => r.debit > 0 && Math.abs(r.debit - amount) < 0.005 && r.account !== 'Cheques Payable');
      if (!o) bad('Could not find what the cheque was written against');
      // written against this supplier's account already: their balance came down then
      const already = o.account === 'Accounts Payable' && chq.partyId && po.supplier && String(chq.partyId) === String(po.supplier);
      stage = { _id: stageId, date: chq.date, amount, paymentMode: 'cheque', cheque: chq._id, billNo, reference: chq.chequeNo,
        description: `Linked — cheque #${chq.chequeNo}${chq.accountName ? ' (' + chq.accountName + ')' : ''}`,
        linked: { kind: 'cheque', rows: [{ id: o._id, account: o.account, accountType: o.accountType }], supplierAdjusted: !already,
          cheque: { contraAccount: chq.contraAccount || '', contraType: chq.contraType || '', partyId: chq.partyId || null } } };
      await Ledger.updateOne({ _id: o._id }, { $set: { ...AP } });
      chq.contraAccount = AP.account; chq.contraType = AP.accountType; chq.purchase = po._id;
      if (po.supplier) chq.partyId = po.supplier;
      chq.history.push({ date: new Date(), action: 'linked', note: `Linked to ${po.purchaseNo}` });
      await chq.save();
      if (!already && po.supplier) await Supplier.findByIdAndUpdate(po.supplier, { $inc: { balance: -amount } });
    } else bad('Choose the payment to link');
    po.paymentStages.push(stage);
    if (!po.supplierBillNo) po.supplierBillNo = billNo;
    await po.save();
    res.json(po);
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

// Undo a linked payment: its entries go back exactly as they were (no money moves)
async function unlinkStage(po, stage) {
  const L = stage.linked;
  if (L.kind === 'ledger') {
    for (const r of L.rows) await Ledger.updateOne({ _id: r.id }, { $set: { sourceType: r.sourceType, sourceId: r.sourceId, narration: r.narration, account: r.account, accountType: r.accountType } });
    // descriptions: put back the original one (it was prefixed "Payment <PO> — ")
    const pre = new RegExp('^Payment ' + po.purchaseNo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' — ');
    for (const r of await Ledger.find({ _id: { $in: L.rows.map(x => x.id) } })) if (pre.test(r.description || '')) await Ledger.updateOne({ _id: r._id }, { $set: { description: r.description.replace(pre, '') } });
    if (po.supplier) await Supplier.findByIdAndUpdate(po.supplier, { $inc: { balance: stage.amount } });
  } else {
    const chq = await Cheque.findById(stage.cheque);
    for (const r of L.rows) await Ledger.updateOne({ _id: r.id }, { $set: { account: r.account, accountType: r.accountType } });
    if (chq) {
      chq.contraAccount = L.cheque.contraAccount; chq.contraType = L.cheque.contraType; chq.purchase = undefined;
      chq.partyId = L.cheque.partyId || undefined;
      chq.history.push({ date: new Date(), action: 'unlinked', note: `Unlinked from ${po.purchaseNo}` });
      await chq.save();
    }
    if (L.supplierAdjusted && po.supplier) await Supplier.findByIdAndUpdate(po.supplier, { $inc: { balance: stage.amount } });
  }
}

// DELETE a payment stage
router.delete('/:id/payment-stage/:stageId', sw('undoPayments'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    const stage = po.paymentStages.id(req.params.stageId);
    if (!stage) return res.status(404).json({ error: 'Stage not found' });
    // linked from a payment recorded elsewhere: put it back as it was (no money moves)
    if (stage.linked && stage.linked.kind) {
      await unlinkStage(po, stage);
      po.paymentStages.pull(req.params.stageId);
      if (!po.paymentStages.length) po.paid = 0;
      await po.save();
      return res.json(po);
    }

    if (stage.cheque) {
      const chq = await Cheque.findById(stage.cheque);
      if (chq && stage.paymentMode === 'endorsed')
        return res.status(400).json({ error: `Paid with endorsed cheque #${chq.chequeNo}. Reverse the endorsement from Cheques.` });
      if (chq && chq.status !== 'pending')
        return res.status(400).json({ error: `Cheque #${chq.chequeNo} is already ${chq.status}. It can't be removed here.` });
      // one cheque can pay several POs (Suppliers → Pay): only this PO's part comes off it
      if (chq && chq.amount - stage.amount > 0.004) await Cheque.updateOne({ _id: chq._id }, { $inc: { amount: -stage.amount } });
      else if (chq) await Cheque.findByIdAndDelete(chq._id);
    }
    // Reverse cash/bank deduction
    if (stage.paymentMode === 'cash' && stage.cashAccount) {
      await CashAccount.findByIdAndUpdate(stage.cashAccount, { $inc: { currentBalance: stage.amount } });
      // ...and its line in the till's cash book (older ones aren't tagged: match them by their details)
      const tagged = await CashEntry.findOneAndDelete({ notes: `stage:${stage._id}` });
      if (!tagged) await CashEntry.findOneAndDelete({ cashAccount: stage.cashAccount, amount: stage.amount, date: stage.date,
        category: 'Purchase Payment', reference: po.purchaseNo });
    } else if (stage.paymentMode === 'bank' && stage.bankAccount) {
      await BankAccount.findByIdAndUpdate(stage.bankAccount, { $inc: { currentBalance: stage.amount } });
    }
    if (po.supplier) await Supplier.findByIdAndUpdate(po.supplier, { $inc: { balance: stage.amount } });
    await Ledger.deleteMany({ sourceType: 'purchase', sourceId: po._id, narration: `stage:${stage._id}` });

    po.paymentStages.pull(req.params.stageId);
    if (!po.paymentStages.length) po.paid = 0;
    await po.save();
    res.json(po);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

const plain = d => (d && d.toObject ? d.toObject() : { ...d });
// Ids of products whose stock isn't tracked (services etc.) — they can be bought, but never move stock
async function untrackedIds(ids) {
  const list = await Product.find({ _id: { $in: ids.filter(Boolean) }, trackStock: false }, '_id');
  return new Set(list.map(p => String(p._id)));
}
const lineName = (po, i) => (po.items[i] && po.items[i].productName) || `line ${i + 1}`;

// Cost breakdown of each line. GET: the saved purchase. POST /cost-preview: the purchase as on screen
// (new or being edited, body as for POST / PUT; body.id = the saved purchase, whose unchanged extra costs keep their figures)
router.get('/:id/cost-breakdown', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    res.json({ purchaseNo: po.purchaseNo, lines: await savedBreakdown(po) });
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});
router.post('/cost-preview', async (req, res) => {
  try {
    const body = req.body || {};
    if (!Array.isArray(body.items) || !body.items.length) return res.status(400).json({ error: 'Add at least one item' });
    let saved = null;
    if (body.id && mongoose.isValidObjectId(body.id)) saved = await Purchase.findById(body.id);
    const src = saved ? { ...plain(saved), items: body.items, landingCosts: body.landingCosts || plain(saved).landingCosts,
      exchangeRate: body.exchangeRate !== undefined ? Number(body.exchangeRate) || 1 : saved.exchangeRate,
      taxInclusive: body.taxInclusive !== undefined ? !!body.taxInclusive : saved.taxInclusive } : { ...body, taxVersion: 1, claimOverrides: {} };
    const oldById = saved ? Object.fromEntries((saved.landingCosts || []).map(plain).filter(c => c.rowId).map(c => [c.rowId, c])) : {};
    const keep = c => { const old = c.rowId && oldById[c.rowId]; return old && (paidDirect(old) || (old.kind && sameInput(old, c))) ? old : null; };
    res.json({ purchaseNo: saved ? saved.purchaseNo : '', lines: costBreakdown(src, await purchaseContext(), keep) });
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

// POST record goods received (partial deliveries allowed). Body: { date, note, lines: [{ lineIndex, qty }] }
router.post('/:id/receipts', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    // (Purchases have no cancelled state in this app, so only the mode is checked.)
    if (po.receiptMode !== 'staged')
      return res.status(400).json({ error: 'This older purchase added its stock when it was created, so goods can\'t be received again.' });
    const lines = (req.body.lines || []).map(l => ({ lineIndex: Number(l.lineIndex), qty: Number(l.qty) })).filter(l => l.qty);
    if (!lines.length) return res.status(400).json({ error: 'Enter a quantity for at least one item' });
    const billNo = String(req.body.billNo || '').trim() || po.supplierBillNo || '';
    if (!billNo) return res.status(400).json({ error: 'Enter the supplier\'s bill number the goods came with' });

    const want = {};
    for (const l of lines) {
      if (!Number.isInteger(l.lineIndex) || !po.items[l.lineIndex]) return res.status(400).json({ error: 'Unknown item line' });
      if (!(l.qty > 0)) return res.status(400).json({ error: `Quantity for ${lineName(po, l.lineIndex)} must be more than 0` });
      want[l.lineIndex] = (want[l.lineIndex] || 0) + l.qty;
    }
    for (const [i, q] of Object.entries(want)) {
      const it = po.items[i];
      const left = it.qty - (it.receivedQty || 0);
      if (q > left + 1e-9) return res.status(400).json({ error: `${it.productName}: only ${+left.toFixed(4)} still to receive, you entered ${q}` });
    }

    const untracked = await untrackedIds(lines.map(l => po.items[l.lineIndex].product));
    const bd = await savedBreakdown(po);
    for (const l of lines) {
      const it = po.items[l.lineIndex];
      it.receivedQty = (it.receivedQty || 0) + l.qty;
      if (po.updateStock !== false && it.product) {
        if (!untracked.has(String(it.product))) await moveLineStock(it, l.qty, +1);
        await setProductCost(it, bd[l.lineIndex]);
      }
    }
    po.receipts.push({ date: req.body.date ? new Date(req.body.date) : new Date(), note: req.body.note || '', billNo, lines });
    if (!po.supplierBillNo) po.supplierBillNo = billNo;
    po.markModified('items');
    await po.save();
    res.json(po);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// DELETE undo a receipt
router.delete('/:id/receipts/:receiptId', sw('undoPayments'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    const rc = po.receipts.id(req.params.receiptId);
    if (!rc) return res.status(404).json({ error: 'Receipt not found' });

    // Stock check first, per product (a product can appear on more than one line)
    if (po.updateStock !== false) {
      const take = {};   // per product, in full units (loose lines converted)
      for (const l of rc.lines) { const it = po.items[l.lineIndex]; if (it && it.product) take[it.product] = (take[it.product] || 0) + fullQty(it, l.qty); }
      for (const pid of await untrackedIds(Object.keys(take))) delete take[pid];
      for (const [pid, q] of Object.entries(take)) {
        const prod = await Product.findById(pid);
        const have = prod ? (prod.stock || 0) + (prod.allowLoose && prod.looseConversion > 0 ? (prod.looseStock || 0) / prod.looseConversion : 0) : 0;
        if (prod && have < q - 1e-6)
          return res.status(400).json({ error: `Can't undo: ${prod.name} has only ${+have.toFixed(3)} in stock but this receipt added ${+q.toFixed(3)}. Some may already be sold.` });
      }
      for (const l of rc.lines) { const it = po.items[l.lineIndex]; if (it && it.product && take[it.product] !== undefined) await moveLineStock(it, l.qty, -1); }
    }
    for (const l of rc.lines) { const it = po.items[l.lineIndex]; if (it) it.receivedQty = Math.max(0, (it.receivedQty || 0) - l.qty); }
    po.receipts.pull(rc._id);
    po.markModified('items');
    await po.save();
    res.json(po);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// PUT edit notes, items and extra costs. Items/extra costs are locked once finalized.
router.put('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    if (req.body.notes !== undefined) po.notes = req.body.notes;

    const touchItems = Array.isArray(req.body.items), touchCosts = Array.isArray(req.body.landingCosts);
    if (!touchItems && !touchCosts) { await po.save(); return res.json(po); }
    if (po.isFinalized) return res.status(400).json({ error: 'This purchase is finalized: items and extra costs can no longer be changed.' });

    const oldItems = po.items.map(plain);
    let items = oldItems;
    if (touchItems) {
      items = req.body.items.map(plain);
      if (!items.length) return res.status(400).json({ error: 'A purchase needs at least one item' });
      const sameLine = (a, b) => String(a.product || '') === String(b.product || '') && (a.product || a.productName === b.productName);
      for (let i = 0; i < oldItems.length; i++) {
        const o = oldItems[i], n = items[i];
        const rec = o.receivedQty || 0;
        if ((po.receipts.length || rec > 0) && (!n || !sameLine(o, n)))
          return res.status(400).json({ error: `Goods have been received on this purchase, so lines can't be removed or reordered (${o.productName}). Add new lines instead.` });
        if (n && sameLine(o, n)) {
          n.receivedQty = rec;  // the server's count wins
          if (Number(n.qty) < rec - 1e-9) return res.status(400).json({ error: `${o.productName}: ${rec} already received, so the quantity can't go below ${rec}` });
        }
      }
      for (let i = oldItems.length; i < items.length; i++) items[i].receivedQty = 0;
      for (const it of items) { it.qty = Number(it.qty) || 0; if (!it.product) delete it.product; }
    }
    const oldCosts = po.landingCosts.map(plain);
    const oldById = Object.fromEntries(oldCosts.filter(c => c.rowId).map(c => [c.rowId, c]));
    const seen = new Set();
    const costs = [];
    for (const c0 of (touchCosts ? req.body.landingCosts : po.landingCosts).map(plain)) {
      let c = { ...c0, amount: Number(c0.amount) || 0, date: c0.date || new Date() };
      const old = c.rowId && oldById[c.rowId];
      if (c.rowId && (!old || seen.has(c.rowId))) delete c.rowId;    // ids come from the server only
      // Paid-directly rows are never edited in place (remove and re-add): the saved row wins.
      // Other saved rows keep their saved figures unless what was entered changed.
      if (old && c.rowId) {
        if (paidDirect(old)) c = { ...old, _frozen: true };
        else if (old.kind && sameInput(old, c)) c = { ...old, _frozen: true };
      }
      if (!c.rowId) c.rowId = newRowId();    // also backfills older rows
      seen.add(c.rowId);
      costs.push(c);
    }
    const removedDirect = oldCosts.filter(o => paidDirect(o) && !seen.has(o.rowId));
    const addedDirect = costs.filter(c => paidDirect(c) && !c._frozen);
    for (const lc of addedDirect) lc.moneyAccountName = await directAccountName(lc);

    // Older purchases added stock at creation: keep stock in step when their quantities change
    if (po.receiptMode !== 'staged' && po.updateStock !== false && touchItems) {
      const delta = {};
      for (const it of oldItems) if (it.product) delta[it.product] = (delta[it.product] || 0) - fullQty(it, it.qty || 0);
      for (const it of items) if (it.product) delta[it.product] = (delta[it.product] || 0) + fullQty(it, it.qty || 0);
      for (const pid of await untrackedIds(Object.keys(delta))) delete delta[pid];
      for (const [pid, d] of Object.entries(delta)) {
        if (d >= 0) continue;
        const prod = await Product.findById(pid);
        if (prod && (prod.stock || 0) + d < -1e-9) return res.status(400).json({ error: `Can't reduce ${prod.name}: only ${prod.stock} left in stock` });
      }
      for (const [pid, d] of Object.entries(delta)) if (d) await Product.findByIdAndUpdate(pid, { $inc: { stock: d } });
    }

    // Manage can change the exchange rate, currency and tax mode while the items are open
    if (req.body.exchangeRate !== undefined && po.purchaseType === 'import') {
      const er = Number(req.body.exchangeRate);
      if (!(er > 0)) return res.status(400).json({ error: 'Enter the exchange rate' });
      po.exchangeRate = er;
    }
    if (req.body.currency !== undefined && po.purchaseType === 'import') po.currency = String(req.body.currency || 'USD').trim() || 'USD';
    if (req.body.taxInclusive !== undefined) po.taxInclusive = req.body.taxInclusive === true || req.body.taxInclusive === 'true';
    const data = { purchaseType: po.purchaseType, exchangeRate: po.exchangeRate, taxInclusive: po.taxInclusive, taxVersion: po.taxVersion || 0, paid: po.paid, items, landingCosts: costs, claimOverrides: po.claimOverrides || {} };
    const ctx = await purchaseContext();
    const totals = computePurchase(data, ctx);
    const rows = buildPurchaseLedger(po, totals, ctx);
    for (const lc of addedDirect) rows.push(...directLedgerRows(po, lc, ctx));
    const oldTotal = po.total || 0;
    for (const k of ['items', 'landingCosts', 'subtotal', 'subtotalForeign', 'taxAmount', 'landingCostTotal', 'landedCostTotal', 'importTaxTotal', 'taxTotals', 'total']) po[k] = data[k];
    po.landingTaxTotal = 0; // extra-cost taxes are not supported on the server
    await po.save();

    // Re-post the purchase's own rows; payment rows stay: tagged 'stage:<id>' since Oct 5,
    // and older ones untagged but described "Payment PO …"
    // Paid-directly extra costs ('extra:<rowId>') are removed only with their row (below)
    await Ledger.deleteMany({ sourceType: 'purchase', sourceId: po._id, narration: { $not: /^(stage|extra):/ }, description: { $not: /^Payment/ } });
    for (const lc of removedDirect) await undoExtraDirect(po, lc);
    await Ledger.insertMany(rows);
    if (addedDirect.length) {
      const ids = new Set(addedDirect.map(lc => lc.rowId));
      for (const lc of po.landingCosts.filter(x => ids.has(x.rowId))) await payExtraDirect(po, lc);
      po.markModified('landingCosts');
      await po.save();
    }
    if (po.supplier && po.total !== oldTotal) await Supplier.findByIdAndUpdate(po.supplier, { $inc: { balance: po.total - oldTotal } });

    // Extra costs change the real unit cost of goods already on the shelf
    const bd = await savedBreakdown(po);
    for (const [k, it] of po.items.entries()) {
      const onShelf = po.receiptMode === 'staged' ? (it.receivedQty || 0) > 0 : po.updateStock !== false;
      if (onShelf && it.product) await setProductCost(it, bd[k]);
    }
    res.json(po);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// PATCH a tax on this purchase claimable or not (a mistake in Tax Rates when it was saved). Allowed even when
// locked, paid and received: only where the tax goes changes, not what is owed. Body: { taxCode, claimable }
//   claimable      Dr the tax account (claimed against tax on sales)
//   not claimable  Dr the tax's cost account, and the goods' unit cost includes it
// The purchase's own rows are posted again; payments stay. Goods already received get the new unit cost.
// An extra cost paid directly (cash / bank) keeps its own rows: remove and re-add it to change it.
// Work a purchase's taxes out again and post its own entries again (payments stay); the total must not change.
// Used to make a tax claimable or not afterwards, and to fix purchases saved when prices that include tax
// were not split (their tax showed 0). Allowed when locked, paid and received.
async function repostTaxes(po, overrides, code, claimable) {
  const items = po.items.map(plain);
  const costs = (po.landingCosts || []).map(plain).map(c => {
    if (code && c.kind && !paidDirect(c) && isNotice(c) && c.parts.some(p => p.taxCode === code))
      return { ...c, parts: c.parts.map(p => (p.taxCode === code ? { ...p, claimable } : p)) };   // worked out again
    if (code && c.kind && !paidDirect(c) && c.taxCode === code)
      return { ...c, claimable, addToCost: c.kind === 'cost' ? c.addToCost : !claimable };   // worked out again
    return { ...c, _frozen: true };
  });
  const data = { purchaseType: po.purchaseType, exchangeRate: po.exchangeRate, taxInclusive: po.taxInclusive, taxVersion: po.taxVersion || 0, paid: po.paid,
    items, landingCosts: costs, claimOverrides: overrides };
  const ctx = await purchaseContext();
  const oldTotal = r2(po.total || 0);
  const totals = computePurchase(data, ctx);
  if (Math.abs(r2(data.total) - oldTotal) > 0.01) { const e = new Error(`The total would change (${oldTotal} → ${r2(data.total)}). Nothing was changed.`); e.status = 400; throw e; }
  const rows = buildPurchaseLedger(po, totals, ctx);
  for (const k of ['items', 'landingCosts', 'landedCostTotal', 'taxTotals', 'subtotal', 'taxAmount']) po[k] = data[k];
  po.claimOverrides = overrides; po.markModified('claimOverrides'); po.markModified('landingCosts');
  await po.save();
  await Ledger.deleteMany({ sourceType: 'purchase', sourceId: po._id, narration: { $not: /^(stage|extra):/ }, description: { $not: /^Payment/ } });
  await Ledger.insertMany(rows);
  const bd = await savedBreakdown(po);
  for (const [k, it] of po.items.entries()) {
    const onShelf = po.receiptMode === 'staged' ? (it.receivedQty || 0) > 0 : po.updateStock !== false;
    if (onShelf && it.product) await setProductCost(it, bd[k]);
  }
  return po;
}

// PATCH a tax on this purchase claimable or not (a mistake in Tax Rates when it was saved). Body: { taxCode, claimable }
//   claimable      Dr the tax account (claimed against tax on sales)
//   not claimable  Dr the tax's cost account, and the goods' unit cost includes it
// An extra cost paid directly (cash / bank) keeps its own rows: remove and re-add it to change it.
router.patch('/:id/tax-claim', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    const code = String(req.body.taxCode || '').trim(), claimable = req.body.claimable === true || req.body.claimable === 'true';
    if (!code || !(po.taxTotals || []).some(t => t.taxCode === code)) return res.status(400).json({ error: 'That tax is not on this purchase' });
    res.json(await repostTaxes(po, { ...(po.claimOverrides || {}), [code]: claimable }, code, claimable));
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

// PATCH work the taxes out again (e.g. prices that include tax, saved before they were split out)
router.patch('/:id/recalc-taxes', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    res.json(await repostTaxes(po, { ...(po.claimOverrides || {}) }));
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

// PATCH finalize: locks items and extra costs; payments and receipts stay allowed
router.patch('/:id/finalize', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    po.isFinalized = true;
    await po.save();
    res.json(po);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// PATCH mark goods as received / not received (older purchases only; a label, stock already moved)
router.patch('/:id/goods-received', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const { received, date } = req.body;
    const po = await Purchase.findById(req.params.id);
    if (!po) return res.status(404).json({ error: 'Not found' });
    if (po.receiptMode === 'staged') return res.status(400).json({ error: 'Use "Goods received" to record what arrived.' });
    po.goodsReceived = !!received;
    po.goodsReceivedDate = received ? (date ? new Date(date) : new Date()) : null;
    await po.save();
    res.json(po);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

module.exports = router;
module.exports.payPurchase = payPurchase;
module.exports.stagePaymentError = stagePaymentError;
Object.assign(module.exports, { savedBreakdown, fullCost, looseConv });
