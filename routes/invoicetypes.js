const router = require('express').Router();
const mongoose = require('mongoose');
const InvoiceType = require('../models/InvoiceType');
const { requireAuth, requirePermission } = require('../middleware/auth');

const numbering = require('../utils/invoiceNumbering');

// The counter is moved only by invoices and by "Next number" — never by a form sending back what it loaded
const COUNTER_FIELDS = ['_id', 'lastCounter', 'lastResetDate', 'periodKey', 'nextNumber', 'createdAt', 'updatedAt'];
function clean(body) { const b = { ...body }; for (const k of COUNTER_FIELDS) delete b[k]; return b; }
// What the screens show: the number the next invoice dated today would get
function withNext(t) {
  const o = t.toObject ? t.toObject() : { ...t };
  const { counter } = numbering.nextCounter(o, new Date());
  o.nextNumber = counter;
  o.nextPreview = numbering.format(o, new Date(), counter);
  return o;
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const types = (await InvoiceType.find({ active: true }).sort({ name: 1 })).map(withNext);
    // What the next invoice of each type will really be numbered (IRD numbering may take over)
    for (const t of types) {
      const p = await numbering.previewNumber(t, new Date());
      t.nextPreview = p.number; t.numberScheme = p.scheme;
    }
    res.json(types);
  }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// body may carry nextNumber: the number the next invoice should get (moving over from manual bills)
router.post('/', requireAuth, requirePermission('invoiceSettings'), async (req, res) => {
  try {
    const t = new InvoiceType(clean(req.body));
    t.periodKey = numbering.periodKey(t, new Date());
    if (req.body.nextNumber !== undefined && req.body.nextNumber !== '' && req.body.nextNumber !== null)
      numbering.setNextNumber(t, req.body.nextNumber);
    await t.save();
    res.status(201).json(withNext(t));
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

router.put('/:id', requireAuth, requirePermission('invoiceSettings'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const t = await InvoiceType.findById(req.params.id);
    if (!t) return res.status(404).json({ error: 'Not found' });
    const before = numbering.nextCounter(t, new Date());
    const oldCycle = `${t.resetCycle}/${t.yearStart}`;
    Object.assign(t, clean(req.body));
    if (req.body.nextNumber !== undefined && req.body.nextNumber !== '' && req.body.nextNumber !== null && Number(req.body.nextNumber) !== before.counter) {
      numbering.setNextNumber(t, req.body.nextNumber);
    } else if (`${t.resetCycle}/${t.yearStart}` !== oldCycle) {
      // Reset setting changed: keep counting from where it is; it restarts at the next new period
      t.lastCounter = before.counter - 1;
      t.periodKey = numbering.periodKey(t, new Date());
    }
    await t.save();
    res.json(withNext(t));
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

router.delete('/:id', requireAuth, requirePermission('invoiceSettings'), async (req, res) => {
  try { await InvoiceType.findByIdAndUpdate(req.params.id, { active: false }); res.json({ message: 'Deactivated' }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// POST preview: the number the next invoice would get on body.date (nothing is taken).
// /preview is for Standard (no invoice type); /:id/preview for a type.
router.post('/preview', requireAuth, async (req, res) => {
  try { const p = await numbering.previewNumber(null, req.body.date); res.json({ preview: p.number, scheme: p.scheme }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
router.post('/:id/preview', requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const type = await InvoiceType.findById(req.params.id);
    if (!type) return res.status(404).json({ error: 'Not found' });
    const p = await numbering.previewNumber(type, req.body.date);
    res.json({ preview: p.number, scheme: p.scheme });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
