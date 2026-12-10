const router = require('express').Router();
const mongoose = require('mongoose');
const Customer = require('../models/Customer');
const Invoice = require('../models/Invoice');
const { requirePermission, hasPermission, noAccess } = require('../middleware/auth');
const { customerStatement } = require('../utils/statement');
const escapeRegex = require('../utils/escapeRegex');
const receipts = require('../utils/customerReceipts');
const { setOpening, addPayment, deletePayment, withOpening, parseOpening, parseDate, checkOpening } = require('../utils/customerOpening');
const { requireSwitch: sw } = require('../middleware/auth');

// The opening balance has its own route logic: never let a plain field update touch it
const OPENING_FIELDS = ['balance', 'openingBalance', 'openingBalanceDate', 'openingPayments', '_id', 'createdAt', 'updatedAt'];
const plainFields = body => { const d = { ...body }; for (const k of OPENING_FIELDS) delete d[k]; return d; };
const send = (res, err, fallback) => res.status(err.status || fallback).json({ error: err.message });

router.get('/', async (req, res) => {
  try {
    const { search } = req.query;
    let query = { active: true };
    if (search) query.name = { $regex: escapeRegex(search), $options: 'i' };
    const customers = await Customer.find(query).sort({ name: 1 });
    res.json(customers.map(withOpening));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET statement of account: ?from=YYYY-MM-DD&to=YYYY-MM-DD (either may be left out for all time)
router.get('/:id/statement', requirePermission('customers'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const customer = await Customer.findById(req.params.id);
    if (!customer) return res.status(404).json({ error: 'Not found' });
    res.json(await customerStatement(customer, req.query));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const customer = await Customer.findById(req.params.id);
    if (!customer) return res.status(404).json({ error: 'Not found' });
    const invoices = await Invoice.find({ customer: req.params.id, type: 'invoice' }).sort({ date: -1 }).limit(20);
    res.json({ customer: withOpening(customer), invoices });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/', async (req, res) => {
  try {
    // The balance moves only through invoices, payments and the opening balance below
    const ob = parseOpening(req.body.openingBalance);
    const obDate = parseDate(req.body.openingBalanceDate, new Date());
    const customer = new Customer(plainFields(req.body));
    await customer.save();
    res.status(201).json(withOpening(ob ? await setOpening(customer, ob, obDate) : customer));
  } catch (err) { send(res, err, 400); }
});

router.put('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const existing = await Customer.findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Not found' });
    // Check the opening balance before saving anything, so a refused change saves nothing
    const hasOpening = req.body.openingBalance !== undefined;
    if (hasOpening) {
      const ob = parseOpening(req.body.openingBalance);
      const d = parseDate(req.body.openingBalanceDate);
      // Changing it (amount, or the date of one that is set) needs the permission; sending it back unchanged doesn't
      const sameDate = !d || !existing.openingBalanceDate || +new Date(existing.openingBalanceDate) === +d;
      const changed = Math.abs(ob - (Number(existing.openingBalance) || 0)) > 0.004 || (ob !== 0 && !sameDate);
      if (changed && !hasPermission(req, 'editOpeningBalances')) return res.status(403).json({ error: noAccess('editOpeningBalances') });
      checkOpening(existing, ob);
    }
    // The form sends back the balance it was opened with; saving it would undo payments made since
    let customer = await Customer.findByIdAndUpdate(req.params.id, plainFields(req.body), { new: true, runValidators: true });
    if (hasOpening) customer = await setOpening(customer, req.body.openingBalance, req.body.openingBalanceDate);
    res.json(withOpening(customer));
  } catch (err) { send(res, err, 400); }
});

// Money received on (or paid back for) the opening balance
router.post('/:id/opening-payments', async (req, res) => {
  try { res.status(201).json(withOpening(await addPayment(req.params.id, req.body))); }
  catch (err) { send(res, err, 500); }
});
router.delete('/:id/opening-payments/:paymentId', async (req, res) => {
  try {
    if (!hasPermission(req, 'undoPayments')) return res.status(403).json({ error: noAccess('undoPayments') });
    res.json(withOpening(await deletePayment(req.params.id, req.params.paymentId)));
  }
  catch (err) { send(res, err, 500); }
});

// Payments over several bills, change given back, and refunds (utils/customerReceipts.js)
router.get('/:id/open-items', async (req, res) => {
  try { res.json(await receipts.openItems(req.params.id)); } catch (err) { send(res, err, 500); }
});
router.get('/:id/receipts', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const c = await Customer.findById(req.params.id);
    if (!c) return res.status(404).json({ error: 'Not found' });
    // Opening-balance payments recorded on their own (before receipts existed) are listed with them
    const older = (c.openingPayments || []).filter(p => !/^receipt:/.test(p.note || ''));
    res.json({ receipts: await receipts.listReceipts(c._id), openingPayments: older });
  } catch (err) { send(res, err, 500); }
});
router.post('/:id/receipts', async (req, res) => {
  try {
    const rc = req.body.kind === 'refund' ? await receipts.recordRefund(req.params.id, req.body)
      : req.body.kind === 'payout' ? await receipts.recordPayout(req.params.id, req.body)
      : Array.isArray(req.body.tenders) && req.body.tenders.length > 1 ? await receipts.recordMultiPayment(req.params.id, req.body)
      : await receipts.recordPayment(req.params.id, req.body);
    res.status(201).json(rc);
  } catch (err) { send(res, err, 500); }
});
router.delete('/:id/receipts/:receiptId', async (req, res) => {
  try {
    if (!hasPermission(req, 'undoPayments')) return res.status(403).json({ error: noAccess('undoPayments') });
    await receipts.deleteReceipt(req.params.id, req.params.receiptId);
    res.json({ message: 'Undone' });
  }
  catch (err) { send(res, err, 500); }
});

router.delete('/:id', sw('deleteMasterData'), async (req, res) => {
  try {
    await Customer.findByIdAndUpdate(req.params.id, { active: false });
    res.json({ message: 'Customer deactivated' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
