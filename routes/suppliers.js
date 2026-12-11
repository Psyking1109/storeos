const router = require('express').Router();
const mongoose = require('mongoose');
const Supplier = require('../models/Supplier');
const Purchase = require('../models/Purchase');
const { supplierStatement } = require('../utils/statement');
const escapeRegex = require('../utils/escapeRegex');
const { requireSwitch: sw } = require('../middleware/auth');

router.get('/', async (req, res) => {
  try {
    const { search } = req.query;
    let q = { active: true };
    if (search) q.name = { $regex: escapeRegex(search), $options: 'i' };
    res.json(await Supplier.find(q).sort({ name: 1 }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── Pay a supplier (Suppliers → Pay): their unpaid purchase orders, oldest first ──
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const owed = po => r2((po.total || 0) - (po.paid || 0));
router.get('/:id/open-purchases', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const list = (await Purchase.find({ supplier: req.params.id }).select('purchaseNo supplierBillNo date total paid status').lean())
      .filter(po => owed(po) > 0.004).sort((a, b) => new Date(a.date) - new Date(b.date));
    res.json(list.map(po => ({ _id: po._id, purchaseNo: po.purchaseNo, supplierBillNo: po.supplierBillNo || '', date: po.date, total: po.total, paid: po.paid || 0, balance: owed(po) })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// body: { date, paymentMode: cash | bank | cheque, cashAccount, bankAccount (paid from / cheque drawn on),
//         chequeNo, chequeDate, allocations: [{ purchase, amount }] }
// A cheque is ONE cheque for all the POs it pays (Cheques page, issued, drawn on that bank): it leaves the
// bank when marked cleared; cancelled / bounced, every PO it paid owes it again.
router.post('/:id/payments', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const sup = await Supplier.findById(req.params.id);
    if (!sup) return res.status(404).json({ error: 'Supplier not found' });
    const { payPurchase, stagePaymentError } = require('./purchases');
    const BankAccount = require('../models/BankAccount'), Cheque = require('../models/Cheque');
    const b = req.body || {};
    const mode = b.paymentMode || 'cash';
    const chequeNo = String(b.chequeNo || '').trim();
    const pe = stagePaymentError({ amount: 1, paymentMode: mode, cashAccount: b.cashAccount, bankAccount: b.bankAccount, reference: chequeNo });
    if (pe) return res.status(400).json({ error: pe === 'Enter the cheque number in Reference' ? 'Enter the cheque number' : pe });
    const bank = (mode === 'bank' || mode === 'cheque') && mongoose.isValidObjectId(b.bankAccount) ? await BankAccount.findById(b.bankAccount) : null;
    if (mode === 'cheque' && !bank) return res.status(400).json({ error: 'Choose the bank account the cheque is drawn on' });
    if (mode === 'bank' && !bank) return res.status(400).json({ error: 'Bank account not found' });
    // check every PO first: nothing is written unless all of it can be
    const parts = [], seen = new Set();
    for (const a of Array.isArray(b.allocations) ? b.allocations : []) {
      const amount = r2(a && a.amount); if (!(amount > 0)) continue;
      if (!mongoose.isValidObjectId(a.purchase) || seen.has(String(a.purchase))) return res.status(400).json({ error: 'Purchase order not found or listed twice' });
      seen.add(String(a.purchase));
      const po = await Purchase.findById(a.purchase);
      if (!po || String(po.supplier) !== String(sup._id)) return res.status(400).json({ error: `That purchase order is not one of ${sup.name}'s` });
      if (amount > owed(po) + 0.004) return res.status(400).json({ error: `${po.purchaseNo} has only ${owed(po).toFixed(2)} left to pay` });
      const billNo = String(a.billNo || '').trim() || po.supplierBillNo || '';
      if (!billNo) return res.status(400).json({ error: `Enter the supplier's bill number for ${po.purchaseNo}` });
      parts.push([po, amount, billNo]);
    }
    if (!parts.length) return res.status(400).json({ error: 'Choose the purchase orders this payment is for' });
    const total = r2(parts.reduce((s, [, x]) => s + x, 0));
    const date = b.date ? new Date(b.date) : new Date();
    if (isNaN(date)) return res.status(400).json({ error: 'Date is not valid' });
    let chequeId;
    if (mode === 'cheque') {
      const chq = await Cheque.create({ chequeNo, direction: 'issued', amount: total, date, dueDate: b.chequeDate ? new Date(b.chequeDate) : date,
        party: sup.name, partyId: sup._id, account: bank._id, accountName: bank.name, reference: parts.map(([po]) => po.purchaseNo).join(', '),
        purchase: parts.length === 1 ? parts[0][0]._id : undefined, status: 'pending', postedBy: 'purchase',
        history: [{ date: new Date(), action: 'created', note: `Supplier payment — ${sup.name}` }] });
      chequeId = chq._id;
    }
    const moneyId = new mongoose.Types.ObjectId().toString();   // one transfer / cash payment over all these POs (bank statement: one line)
    for (const [po, amount, billNo] of parts)
      await payPurchase(po, { amount, date, billNo, moneyId, paymentMode: mode, cashAccount: b.cashAccount, bankAccount: b.bankAccount, reference: chequeNo || String(b.reference || ''),
        chequeId, description: mode === 'cheque' ? `Cheque #${chequeNo} (${bank.name})` : 'Payment' });
    res.status(201).json({ supplier: sup.name, total, paid: parts.map(([po, amount]) => ({ purchaseNo: po.purchaseNo, amount })), chequeId });
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// GET statement of account: ?from=YYYY-MM-DD&to=YYYY-MM-DD (either may be left out for all time)
router.get('/:id/statement', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Not found' });
    res.json(await supplierStatement(supplier, req.query));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const supplier = await Supplier.findById(req.params.id);
    if (!supplier) return res.status(404).json({ error: 'Not found' });
    const purchases = await Purchase.find({ supplier: req.params.id }).sort({ date: -1 });
    const stats = purchases.reduce((a, p) => { a.totalOrders++; a.totalValue += p.total; a.totalPaid += p.paid; a.totalDue += p.balance; return a; }, { totalOrders:0, totalValue:0, totalPaid:0, totalDue:0 });
    res.json({ supplier, purchases, stats });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// What the supplier form may change. The balance moves only through purchases and payments
// (the form used to send back the balance it was opened with, undoing payments made since).
function supplierFields(body) {
  const data = { ...body };
  delete data.balance; delete data._id;
  if ('brands' in data) {
    const seen = new Map();   // one entry per brand, ignoring case
    for (const b of Array.isArray(data.brands) ? data.brands : []) {
      const name = String(b ?? '').trim();
      if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
    }
    data.brands = [...seen.values()];
  }
  return data;
}

router.post('/', async (req, res) => {
  try { const s = new Supplier(supplierFields(req.body)); await s.save(); res.status(201).json(s); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

router.put('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const s = await Supplier.findByIdAndUpdate(req.params.id, supplierFields(req.body), { new: true, runValidators: true });
    if (!s) return res.status(404).json({ error: 'Not found' });
    res.json(s);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.delete('/:id', sw('deleteMasterData'), async (req, res) => {
  try { await Supplier.findByIdAndUpdate(req.params.id, { active: false }); res.json({ message: 'Deactivated' }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
