const router = require('express').Router();
const mongoose = require('mongoose');
const Product       = require('../models/Product');
const StoreLocation = require('../models/StoreLocation');
const { requireAuth, requirePermission } = require('../middleware/auth');
const escapeRegex = require('../utils/escapeRegex');
const { requireSwitch: sw } = require('../middleware/auth');

// A deleted (inactive) product gives up its SKU so a new product can use it
async function releaseSku(sku, exceptId) {
  const s = String(sku ?? '').trim();
  if (!s) return;
  await Product.updateMany({ sku: s, active: false, ...(exceptId ? { _id: { $ne: exceptId } } : {}) },
    { $set: { archivedSku: s }, $unset: { sku: 1 } });
}
const dupSku = err => err && err.code === 11000 && /sku/.test(err.message) ? `SKU "${err.keyValue?.sku}" is already used by another product` : '';

router.get('/', requireAuth, async (req, res) => {
  try {
    const { search, category, brand, active } = req.query;
    let query = {};
    if (active !== 'all') query.active = true;  // deleted products never come up (invoice / purchase search included)
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: 'i' };
      query.$or = [{ name: rx }, { sku: rx }, { barcode: rx }, { brand: rx }];
    }
    if (category) query.category = category;
    if (brand) query.brand = { $regex: '^' + escapeRegex(brand.trim()) + '$', $options: 'i' };
    // Typeahead callers pass ?limit=12; the Inventory page lists every match.
    const limit = Math.max(0, parseInt(req.query.limit, 10) || 0);
    const q = Product.find(query).sort({ name: 1 });
    if (limit) q.limit(limit);
    res.json(await q);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/meta/categories', requireAuth, async (req, res) => {
  try { res.json(await Product.distinct('category')); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/meta/brands', requireAuth, async (req, res) => {
  try {
    // One entry per brand, ignoring case ("ACME" and "Acme" are the same brand)
    const seen = new Map();
    const Supplier = require('../models/Supplier');
    const names = [...await Product.distinct('brand', { active: { $ne: false } }), ...await Supplier.distinct('brands', { active: { $ne: false } })];
    for (const b of names) {
      const name = (b || '').trim();
      if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
    }
    res.json([...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ══════════════════════════════════════════════════════════════════
// Batch commitments summary — powers the Inventory table's "Physically
// Available", "Proforma", and "Invoiced – Undelivered" columns without
// N+1 queries. Must be defined BEFORE /:id or Express would treat
// "commitments-summary" as an :id value.
// ══════════════════════════════════════════════════════════════════
router.get('/commitments-summary', requireAuth, async (req, res) => {
  try {
    const Invoice = require('../models/Invoice');

    // Proforma = total qty on OPEN (not-yet-converted) proformas only, per product
    const proformaAgg = await Invoice.aggregate([
      { $match: { type: 'proforma', converted: { $ne: true } } },
      { $unwind: '$items' },
      { $group: { _id: '$items.product', proforma: { $sum: '$items.qty' } } }
    ]);

    // Invoiced-undelivered = sum of pendingQty (qty − the larger of delivered / returned, see Invoice.pendingQty)
    const invoicedAgg = await Invoice.aggregate([
      { $match: { type: 'invoice' } },
      { $unwind: '$items' },
      { $match: { 'items.trackStock': { $ne: false } } },
      { $project: { product: '$items.product', left: { $subtract: ['$items.qty', { $max: [{ $ifNull: ['$items.deliveredQty', 0] }, { $ifNull: ['$items.returnedQty', 0] }] }] } } },
      { $match: { left: { $gt: 0 } } },
      { $group: { _id: '$product', undelivered: { $sum: '$left' } } }
    ]);

    // On order = still to arrive on staged purchases (ordered − received), per product
    const Purchase = require('../models/Purchase');
    const onOrderAgg = await Purchase.aggregate([
      { $match: { receiptMode: 'staged' } },
      { $unwind: '$items' },
      { $project: { product: '$items.product', left: { $subtract: ['$items.qty', { $ifNull: ['$items.receivedQty', 0] }] } } },
      { $match: { product: { $ne: null }, left: { $gt: 0 } } },
      { $group: { _id: '$product', onOrder: { $sum: '$left' } } }
    ]);

    // Untracked items (services etc.) have no stock commitments
    const untracked = new Set((await Product.find({ trackStock: false }, '_id')).map(p => String(p._id)));
    for (const agg of [proformaAgg, invoicedAgg, onOrderAgg])
      for (let i = agg.length - 1; i >= 0; i--) if (agg[i]._id && untracked.has(String(agg[i]._id))) agg.splice(i, 1);

    const summary = {};
    const row0 = () => ({ proforma: 0, invoicedUndelivered: 0, onOrder: 0 });
    for (const row of proformaAgg) {
      if (!row._id) continue;
      summary[row._id.toString()] = { ...row0(), proforma: row.proforma };
    }
    for (const row of invoicedAgg) {
      if (!row._id) continue;
      const key = row._id.toString();
      if (!summary[key]) summary[key] = row0();
      summary[key].invoicedUndelivered = row.undelivered;
    }
    for (const row of onOrderAgg) {
      const key = row._id.toString();
      if (!summary[key]) summary[key] = row0();
      summary[key].onOrder = row.onOrder;
    }
    res.json(summary); // { [productId]: { proforma, invoicedUndelivered, onOrder } }
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id', requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Not found' });
    res.json(product);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/', requireAuth, requirePermission('inventory', 'purchases'), async (req, res) => {
  try {
    if (typeof req.body.brand === 'string') req.body.brand = req.body.brand.trim();
    // SKU is unique but optional: an empty one is left out, or a second product without SKU would clash on ""
    if (!String(req.body.sku ?? '').trim()) delete req.body.sku;
    else await releaseSku(req.body.sku);
    if (req.body.trackStock === false) Object.assign(req.body, { stock: 0, looseStock: 0, locationStock: [], minStock: 0, allowLoose: false });
    // Opening stock: whole units + loose (e.g. 2 bags + 3 kg)
    const b = req.body;
    if ((Number(b.stock) || 0) < 0 || (Number(b.looseStock) || 0) < 0) return res.status(400).json({ error: "Opening stock can't be negative" });
    if (b.allowLoose && Number(b.looseConversion) > 0) Object.assign(b, Product.splitLoose(b.stock, b.looseStock, b.looseConversion));
    else b.looseStock = 0;
    const product = new Product(req.body);
    await product.save();
    res.status(201).json(product);
  } catch (err) { res.status(400).json({ error: dupSku(err) || err.message }); }
});

router.put('/:id', requireAuth, requirePermission('inventory'), async (req, res) => {
  try {
    const data = req.body;
    if (typeof data.brand === 'string') data.brand = data.brand.trim();
    if ('sku' in data && !String(data.sku ?? '').trim()) { delete data.sku; data.$unset = { sku: 1 }; }
    else if ('sku' in data) await releaseSku(data.sku, req.params.id);
    // Untracked: keep the old stock numbers untouched (ignored while untracked, shown again if switched back)
    if (data.trackStock === false) { delete data.stock; delete data.looseStock; delete data.locationStock; }
    // Stock adjustments (body without trackStock) aren't allowed on an untracked item
    else if (data.trackStock === undefined && ['stock', 'looseStock', 'locationStock'].some(k => k in data)
      && await Product.exists({ _id: req.params.id, trackStock: false }))
      return res.status(400).json({ error: "Stock isn't tracked for this item" });
    // Resolve location names for locationStock
    if (data.locationStock && data.locationStock.length > 0) {
      for (const ls of data.locationStock) {
        if (ls.location && !ls.locationName) {
          const loc = await StoreLocation.findById(ls.location);
          if (loc) ls.locationName = loc.name;
        }
      }
      // Recompute total stock from locations
      data.stock = data.locationStock.reduce((s, l) => s + (l.stock || 0), 0);
    }
    // Keep the loose part below one whole unit, using this product's conversion (changed or not)
    if (!data.locationStock && ['stock', 'looseStock', 'looseConversion', 'allowLoose'].some(k => k in data)) {
      const cur = await Product.findById(req.params.id);
      if (cur) {
        const allow = 'allowLoose' in data ? !!data.allowLoose : cur.allowLoose;
        const conv = Number('looseConversion' in data ? data.looseConversion : cur.looseConversion) || 0;
        if (allow && conv > 0) {
          if ('stock' in data || 'looseStock' in data) {
            Object.assign(data, Product.splitLoose('stock' in data ? data.stock : cur.stock, 'looseStock' in data ? data.looseStock : cur.looseStock, conv));
          } else if ((cur.looseStock || 0) >= conv) {
            // Only the conversion changed: move whole units out of the loose part without
            // rewriting the unit count (a sale since the form was opened must not be undone)
            const n = Product.splitLoose(0, cur.looseStock, conv);
            data.looseStock = n.looseStock;
            data.$inc = { stock: n.stock };
          }
        }
      }
    }
    // Cost with tax: blank = none; a cost changed by hand without it makes the purchase's figure out of date
    if ('costInclTax' in data && (data.costInclTax === '' || data.costInclTax === null || !(Number(data.costInclTax) >= 0))) {
      delete data.costInclTax; data.$unset = { ...(data.$unset || {}), costInclTax: 1 };
    }
    if ('costPrice' in data) {
      const cur = await Product.findById(req.params.id).select('costPrice costInclTax').lean();
      const same = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) < 0.005;
      if (cur && !same(cur.costPrice, data.costPrice) && cur.costInclTax !== undefined && cur.costInclTax !== null
          && 'costInclTax' in data && same(cur.costInclTax, data.costInclTax)) { delete data.costInclTax; data.$unset = { ...(data.$unset || {}), costInclTax: 1 }; }
    }
    const product = await Product.findByIdAndUpdate(req.params.id, data, { new: true, runValidators: true });
    if (!product) return res.status(404).json({ error: 'Not found' });
    res.json(product);
  } catch (err) { res.status(400).json({ error: dupSku(err) || err.message }); }
});

router.patch('/:id/stock', requireAuth, async (req, res) => {
  try {
    const { adjustment } = req.body;
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Not found' });
    if (product.trackStock === false) return res.status(400).json({ error: "Stock isn't tracked for this item" });
    product.stock += Number(adjustment);
    await product.save();
    res.json(product);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.delete('/:id', requireAuth, requirePermission('inventory'), sw('deleteMasterData'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    // Kept (not erased) because invoices and purchases point to it; hidden everywhere, and its SKU is freed
    const p = await Product.findById(req.params.id);
    if (!p) return res.status(404).json({ error: 'Not found' });
    const update = { $set: { active: false } };
    if (p.sku) { update.$set.archivedSku = p.sku; update.$unset = { sku: 1 }; }
    await Product.updateOne({ _id: p._id }, update);
    res.json({ message: 'Product deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});


// GET product movement history (from ledger)
router.get('/:id/movements', requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID' });
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Not found' });

    const Invoice  = require('../models/Invoice');
    const Purchase = require('../models/Purchase');

    // Get invoice movements (sales) — one row PER DELIVERY EVENT, since that's the
    // moment stock actually moved. An invoice with 3 partial deliveries on different
    // dates produces 3 separate movement rows here, each dated correctly.
    const invoices = await Invoice.find({'items.product': req.params.id, type: 'invoice'}).sort({date:-1}).limit(100);
    const sales = [];
    for (const inv of invoices) {
      for (const item of inv.items) {
        if (item.product?.toString() === req.params.id) {
          const deliveryEvents = item.deliveries && item.deliveries.length ? item.deliveries : [];
          for (const d of deliveryEvents) {
            sales.push({
              type: 'sale', date: d.date, ref: inv.invoiceNo,
              qty: d.qty, unit: item.unit,
              looseMode: item.looseMode||false,
              unitPrice: item.unitPrice, total: d.qty * item.unitPrice,
              pendingQty: Invoice.pendingQty(item)
            });
          }
        }
      }
    }

    // Get purchase movements (incoming)
    const purchases = await Purchase.find({'items.product': req.params.id}).sort({date:-1}).limit(100);
    const purchased = [];
    for (const po of purchases) {
      for (const item of po.items) {
        if (item.product?.toString() === req.params.id) {
          purchased.push({
            type: 'purchase', date: po.date, ref: po.poNumber||po._id,
            qty: item.qty, unit: item.unit||product.unit,
            unitCost: item.unitCost, total: item.lineTotal,
          });
        }
      }
    }

    const movements = [...sales, ...purchased].sort((a,b)=>new Date(b.date)-new Date(a.date));
    res.json({ product, movements });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET drill-down breakdown for a single product's Proforma / Invoiced-Undelivered totals
router.get('/:id/commitments', requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID' });
    const Invoice = require('../models/Invoice');
    if (await Product.exists({ _id: req.params.id, trackStock: false })) return res.json({ proforma: [], invoiced: [], onOrder: [] });

    // Open proformas for this product (not yet converted)
    const openDocs = await Invoice.find({
      type: 'proforma',
      converted: { $ne: true },
      'items.product': req.params.id
    }).sort({ date: -1 });

    const proforma = [];
    for (const doc of openDocs) {
      for (const item of doc.items) {
        if (item.product?.toString() === req.params.id) {
          proforma.push({
            invoiceId: doc._id, invoiceNo: doc.invoiceNo, type: doc.type,
            customerName: doc.customerName, qty: item.qty, date: doc.date
          });
        }
      }
    }

    // Confirmed invoices with an outstanding pending quantity for this product
    const openInvoices = await Invoice.find({
      type: 'invoice',
      'items.product': req.params.id
    }).sort({ date: -1 });

    const invoiced = [];
    for (const doc of openInvoices) {
      for (const item of doc.items) {
        if (item.product?.toString() === req.params.id) {
          const pendingQty = Invoice.pendingQty(item);
          if (pendingQty > 0.0001) {
            invoiced.push({
              invoiceId: doc._id, invoiceNo: doc.invoiceNo,
              customerName: doc.customerName,
              invoicedQty: item.qty, deliveredQty: item.deliveredQty || 0, pendingQty,
              date: doc.date
            });
          }
        }
      }
    }

    // Staged purchases with goods still to arrive for this product
    const Purchase = require('../models/Purchase');
    const openPOs = await Purchase.find({ receiptMode: 'staged', 'items.product': req.params.id }).sort({ date: -1 });
    const onOrder = [];
    for (const po of openPOs) {
      for (const item of po.items) {
        if (item.product?.toString() !== req.params.id) continue;
        const outstanding = item.qty - (item.receivedQty || 0);
        if (outstanding > 0.0001)
          onOrder.push({ purchaseId: po._id, purchaseNo: po.purchaseNo, supplierName: po.supplierName,
                         ordered: item.qty, received: item.receivedQty || 0, outstanding, date: po.date });
      }
    }

    res.json({ proforma, invoiced, onOrder });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
