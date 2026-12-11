// Accounts → Credit Notes: every return (credit note) with the bill it is for, the customer, and how its money
// went back — taken off what was still owed on the bill, or refunded (cash, bank, our cheque, kept as their
// credit, or used on another of their bills). Refunds are customer receipts (utils/customerReceipts.js).
const router   = require('express').Router();
const mongoose = require('mongoose');
const Invoice  = require('../models/Invoice');
const Customer = require('../models/Customer');
const CustomerReceipt = require('../models/CustomerReceipt');
const receipts = require('../utils/customerReceipts');
const { hasPermission, noAccess } = require('../middleware/auth');

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.004;
const send = (res, err, code = 400) => res.status(err.status || code).json({ error: err.message });
const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const withState = receipts.creditNoteFigures;

// GET list: ?search= (credit note / bill no / customer) &status=due|refunded|offbill &from &to &bill=<invoice id>
router.get('/', async (req, res) => {
  try {
    const q = { type: 'credit_note' };
    const { search, from, to, bill, status } = req.query;
    if (search && String(search).trim()) {
      const rx = { $regex: escapeRegex(String(search).trim()), $options: 'i' };
      q.$or = [{ invoiceNo: rx }, { creditNoteForNo: rx }, { customerName: rx }];
    }
    if (from || to) { q.date = {}; if (from) q.date.$gte = new Date(from); if (to) { const d = new Date(to); d.setHours(23, 59, 59, 999); q.date.$lte = d; } }
    if (bill) { if (!mongoose.isValidObjectId(bill)) return res.status(400).json({ error: 'Invalid bill' }); q.creditNoteFor = bill; }
    let list = await withState(await Invoice.find(q).sort({ date: -1, createdAt: -1 }).lean());
    if (['due', 'refunded', 'offbill'].includes(status)) list = list.filter(x => x.status === status);
    const totals = { count: list.length, total: r2(list.reduce((s, x) => s + (x.total || 0), 0)),
      refunded: r2(list.reduce((s, x) => s + x.refunded, 0)), due: r2(list.reduce((s, x) => s + x.due, 0)), offBill: r2(list.reduce((s, x) => s + x.offBill, 0)) };
    res.json({ creditNotes: list, totals });
  } catch (err) { send(res, err, 500); }
});

// GET one: the credit note, its bill, its refunds, and (to refund) the customer's credit and other unpaid bills
router.get('/:id', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid ID format' });
    const cn = await Invoice.findById(req.params.id).lean();
    if (!cn || cn.type !== 'credit_note') return res.status(404).json({ error: 'Credit note not found' });
    const mine = await receipts.creditNoteState(cn);
    const refunds = await CustomerReceipt.find({ creditNote: cn._id }).sort({ date: 1, createdAt: 1 }).lean();
    const billCustomer = cn.creditNoteFor ? (await Invoice.findById(cn.creditNoteFor).select('customer').lean() || {}).customer : null;
    const c = billCustomer ? await Customer.findById(billCustomer).select('name balance advance').lean() : null;
    const openBills = c ? await Invoice.find({ customer: c._id, type: 'invoice', balance: { $gt: EPS }, _id: { $ne: cn.creditNoteFor } })
      .sort({ date: 1, createdAt: 1 }).select('invoiceNo date total balance').lean() : [];
    res.json({ ...mine, refunds, customerAccount: c ? { _id: c._id, name: c.name, balance: r2(c.balance), advance: r2(c.advance) } : null,
      openBills: openBills.map(b => ({ _id: b._id, invoiceNo: b.invoiceNo, date: b.date, total: r2(b.total), balance: r2(b.balance) })) });
  } catch (err) { send(res, err, 500); }
});

// POST a refund. Body: { amount, date, paymentMode: cash | bank | cheque | credit | bill, cashAccount, bankAccount,
//                        chequeNo, chequeDate, invoice, reference, note }
router.post('/:id/refunds', async (req, res) => {
  try {
    // walk-in or not, the refund belongs to the bill's customer (checked inside)
    const rc = await receipts.refundCreditNote(req.params.id, req.body || {});
    res.status(201).json(rc);
  } catch (err) { send(res, err); }
});

// DELETE undo a refund: the money comes back (cheque only while it is not cleared), the credit is back on the bill
router.delete('/:id/refunds/:rid', async (req, res) => {
  try {
    if (!hasPermission(req, 'undoPayments')) return res.status(403).json({ error: noAccess('undoPayments') });
    if (!mongoose.isValidObjectId(req.params.rid)) return res.status(400).json({ error: 'Invalid ID format' });
    const rc = await CustomerReceipt.findById(req.params.rid);
    if (!rc || String(rc.creditNote) !== String(req.params.id)) return res.status(404).json({ error: 'Refund not found' });
    await receipts.undoReceipt(rc);
    res.json({ message: 'Undone' });
  } catch (err) { send(res, err, 500); }
});

module.exports = router;
