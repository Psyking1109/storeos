// Customer money held for their expenses (the extra paid on a bill: transport, labour…) — Expenses page
const router    = require('express').Router();
const HeldMoney = require('../models/HeldMoney');
const { payout, deletePayout } = require('../utils/heldMoney');
const { hasPermission, noAccess } = require('../middleware/auth');

const send = (res, e) => res.status(e.status || 500).json({ error: e.message });

// GET ?open=1 → only those with money still held
router.get('/', async (req, res) => {
  try {
    const list = await HeldMoney.find().sort({ date: -1, createdAt: -1 }).limit(500);
    res.json(req.query.open ? list.filter(h => (h.amount || 0) - (h.paidOut || 0) > 0.004) : list);
  } catch (e) { send(res, e); }
});

router.post('/:id/payouts', async (req, res) => {
  try { res.status(201).json(await payout(req.params.id, req.body || {})); } catch (e) { send(res, e); }
});

router.delete('/:id/payouts/:payoutId', async (req, res) => {
  try {
    if (!hasPermission(req, 'canDeleteRecords')) return res.status(403).json({ error: noAccess('canDeleteRecords') });
    res.json(await deletePayout(req.params.id, req.params.payoutId));
  } catch (e) { send(res, e); }
});

module.exports = router;
