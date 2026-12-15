// One-time job (Dec 2026): products whose cost was last set by a purchase before "cost incl. tax" existed get it
// from that purchase. Only when the product's cost is still that purchase's cost (a cost changed by hand is
// left alone). Costs, stock value and the books are not changed. Runs once: marked done in Counter.
const Counter  = require('../models/Counter');
const Product  = require('../models/Product');
const Purchase = require('../models/Purchase');
const MARK = 'job:cost-incl-tax';

async function fillCostInclTax({ force = false, log = console.log } = {}) {
  if (!force && await Counter.exists({ _id: MARK })) return null;
  const purchases = require('../routes/purchases');
  const { savedBreakdown, fullCost, looseConv } = purchases;
  const r2 = x => Math.round(x * 100) / 100;
  const missing = new Set((await Product.find({ costInclTax: null }).select('_id').lean()).map(p => String(p._id)));
  const out = { filled: 0, skipped: 0, failed: 0 };
  if (missing.size) {
    // the purchase line that last put each product on the shelf (its cost went to the product then)
    const last = {};   // product id → { po, k, when }
    for (const po of await Purchase.find({ 'items.product': { $in: [...missing] } })) {
      po.items.forEach((it, k) => {
        const id = it.product && String(it.product);
        if (!id || !missing.has(id)) return;
        let when = null;
        if (po.receiptMode === 'staged') {
          for (const rc of po.receipts || []) if ((rc.lines || []).some(l => Number(l.lineIndex) === k) && (!when || rc.date > when)) when = rc.date;
        } else if (po.updateStock !== false) when = po.date;
        if (!when) return;
        const t = new Date(when).getTime() * 1e3 + (new Date(po.createdAt || 0).getTime() % 1e3);
        if (!last[id] || t >= last[id].t) last[id] = { po, k, t };
      });
    }
    const cache = new Map();
    for (const [id, { po, k }] of Object.entries(last)) {
      try {
        const prod = await Product.findById(id).select('costPrice').lean();
        const it = po.items[k];
        if (!prod || Math.abs((prod.costPrice || 0) - fullCost(it)) > 0.01) { out.skipped++; continue; }   // changed since
        if (!cache.has(String(po._id))) cache.set(String(po._id), await savedBreakdown(po));
        const b = cache.get(String(po._id))[k], conv = looseConv(it) || 1;
        if (!b || Math.abs(b.cost * conv - fullCost(it)) > 0.01) { out.skipped++; continue; }   // works out differently now
        await Product.updateOne({ _id: id }, { $set: { costInclTax: r2(b.costIncl * conv) } });
        out.filled++;
      } catch (e) { out.failed++; log(`cost incl. tax: ${id}: ${e.message}`); }
    }
  }
  await Counter.updateOne({ _id: MARK }, { $set: { seq: 1, period: new Date().toISOString() } }, { upsert: true });
  log(`✅ Cost incl. tax filled in for ${out.filled} product(s); ${out.skipped} left as they are (cost changed since), ${out.failed} failed`);
  return out;
}
module.exports = fillCostInclTax;
