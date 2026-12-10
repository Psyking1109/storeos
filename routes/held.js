// Customer money held for their expenses (the extra paid on a bill: transport, labour…) — Expenses page
const router    = require('express').Router();
const HeldMoney = require('../models/HeldMoney');
const { payout, deletePayout, markLeftovers, removeLeftover } = require('../utils/heldMoney');
const { hasPermission, noAccess } = require('../middleware/auth');

const send = (res, e) => res.status(e.status || 500).json({ error: e.message });

// GET ?open=1 → only those with money still held
router.get('/', async (req, res) => {
  try {
    let list = await HeldMoney.find().sort({ date: -1, createdAt: -1 }).limit(500);
    if (req.query.open) list = list.filter(h => (h.amount || 0) - (h.paidOut || 0) > 0.004);
    const left = await markLeftovers(list);
    res.json(list.map(h => ({ ...h.toJSON(), leftover: left.has(String(h._id)) })));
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

// Remove held money left behind by a payment that was undone (or a bill deleted)
router.delete('/:id', async (req, res) => {
  try {
    if (!hasPermission(req, 'canDeleteRecords')) return res.status(403).json({ error: noAccess('canDeleteRecords') });
    res.json(await removeLeftover(req.params.id));
  } catch (e) { send(res, e); }
});

module.exports = router;
