// Money in a bank to link to bills later (Banking → "+ Money to link", "To link" tab)
const router      = require('express').Router();
const BankReceipt = require('../models/BankReceipt');
const { record, link, unlink, remove } = require('../utils/bankReceipts');
const { hasPermission, noAccess } = require('../middleware/auth');

const send = (res, e) => res.status(e.status || 500).json({ error: e.message });
const canDelete = (req, res) => { if (hasPermission(req, 'canDeleteRecords')) return true; res.status(403).json({ error: noAccess('canDeleteRecords') }); return false; };

router.get('/', async (req, res) => {
  try {
    const list = await BankReceipt.find().sort({ date: -1, createdAt: -1 }).limit(500);
    res.json(req.query.open ? list.filter(r => (r.amount || 0) - (r.linked || 0) > 0.004) : list);
  } catch (e) { send(res, e); }
});
router.post('/', async (req, res) => { try { res.status(201).json(await record(req.body || {})); } catch (e) { send(res, e); } });
router.post('/:id/links', async (req, res) => { try { res.status(201).json(await link(req.params.id, req.body || {})); } catch (e) { send(res, e); } });
router.delete('/:id/links/:linkId', async (req, res) => {
  try { if (!hasPermission(req, 'undoPayments')) return res.status(403).json({ error: noAccess('undoPayments') }); res.json(await unlink(req.params.id, req.params.linkId)); } catch (e) { send(res, e); }
});
router.delete('/:id', async (req, res) => {
  try { if (canDelete(req, res)) { await remove(req.params.id); res.json({ message: 'Deleted' }); } } catch (e) { send(res, e); }
});
module.exports = router;
