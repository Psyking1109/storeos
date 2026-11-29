const router = require('express').Router();
const mongoose = require('mongoose');
const Supplier = require('../models/Supplier');
const Purchase = require('../models/Purchase');
const { supplierStatement } = require('../utils/statement');
const escapeRegex = require('../utils/escapeRegex');

router.get('/', async (req, res) => {
  try {
    const { search } = req.query;
    let q = { active: true };
    if (search) q.name = { $regex: escapeRegex(search), $options: 'i' };
    res.json(await Supplier.find(q).sort({ name: 1 }));
  } catch (err) { res.status(500).json({ error: err.message }); }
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

router.delete('/:id', async (req, res) => {
  try { await Supplier.findByIdAndUpdate(req.params.id, { active: false }); res.json({ message: 'Deactivated' }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
