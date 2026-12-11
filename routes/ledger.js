const router = require('express').Router();
const Ledger       = require('../models/Ledger');
const CashAccount  = require('../models/CashAccount');
const BankAccount  = require('../models/BankAccount');
const Invoice      = require('../models/Invoice');
const Purchase     = require('../models/Purchase');
const Expense      = require('../models/Expense');
const Cheque       = require('../models/Cheque');
const CashTransfer = require('../models/CashTransfer');
const BankTx       = require('../models/BankTx');
const InvoiceType  = require('../models/InvoiceType');
const CustomerReceipt = require('../models/CustomerReceipt');
const BankReceipt = require('../models/BankReceipt');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { postJournal, LEGACY_MONEY } = require('../utils/journal');

// GET daily ledger
router.get('/daily', requireAuth, requirePermission('ledger'), async (req, res) => {
  try {
    const { from, to } = req.query;
    let mf = {};
    if (from || to) { mf.date = {}; if (from) mf.date.$gte = new Date(from); if (to) { const d = new Date(to); d.setHours(23,59,59); mf.date.$lte = d; } }
    const entries = await Ledger.find(mf).sort({ date: 1, createdAt: 1 });
    const grouped = {};
    for (const e of entries) {
      const dk = new Date(e.date).toISOString().slice(0,10);
      if (!grouped[dk]) grouped[dk] = { date: dk, entries: [], totalDebit: 0, totalCredit: 0 };
      grouped[dk].entries.push(e);
      grouped[dk].totalDebit  += e.debit;
      grouped[dk].totalCredit += e.credit;
    }
    res.json(Object.values(grouped));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET trial balance
router.get('/trial-balance', requireAuth, requirePermission('ledger', 'trialBalance'), async (req, res) => {
  try {
    const { from, to } = req.query;
    let mf = {};
    if (from || to) { mf.date = {}; if (from) mf.date.$gte = new Date(from); if (to) { const d = new Date(to); d.setHours(23,59,59); mf.date.$lte = d; } }
    const tb = await Ledger.aggregate([
      { $match: mf },
      { $group: { _id: { account: '$account', accountType: '$accountType' }, totalDebit: { $sum: '$debit' }, totalCredit: { $sum: '$credit' } } },
      { $project: { account: '$_id.account', accountType: '$_id.accountType', totalDebit: 1, totalCredit: 1, balance: { $subtract: ['$totalDebit','$totalCredit'] } } },
      { $sort: { accountType: 1, account: 1 } }
    ]);
    const grandDebit  = tb.reduce((s,r) => s + r.totalDebit, 0);
    const grandCredit = tb.reduce((s,r) => s + r.totalCredit, 0);
    res.json({ rows: tb, grandDebit, grandCredit });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET books check: documents whose own ledger rows don't balance, plus legacy generic rows
router.get('/health', requireAuth, requirePermission('ledger', 'trialBalance'), async (req, res) => {
  try {
    const groups = await Ledger.aggregate([
      { $group: { _id: { t: '$sourceType', id: '$sourceId' },
                  reference: { $first: '$reference' }, description: { $first: '$description' },
                  dr: { $sum: { $ifNull: ['$debit', 0] } }, cr: { $sum: { $ifNull: ['$credit', 0] } } } },
      { $project: { _id: 0, sourceType: '$_id.t', sourceId: '$_id.id', reference: 1, description: 1,
                    difference: { $subtract: ['$dr', '$cr'] } } },
      { $match: { $or: [{ difference: { $gt: 0.005 } }, { difference: { $lt: -0.005 } }] } },
      { $sort: { sourceType: 1, reference: 1 } },
    ]);
    const genericRows = await Ledger.countDocuments({ account: { $in: ['Bank', 'Cash'] } });
    res.json({ unbalancedCount: groups.length, unbalanced: groups.slice(0, 50), genericRows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET account ledger
router.get('/account', requireAuth, requirePermission('ledger', 'trialBalance', 'taxAccounts'), async (req, res) => {
  try {
    const { account, from, to } = req.query;
    if (!account) return res.status(400).json({ error: 'account required' });
    let q = { account };
    if (from || to) { q.date = {}; if (from) q.date.$gte = new Date(from); if (to) { const d = new Date(to); d.setHours(23,59,59); q.date.$lte = d; } }
    const entries = await Ledger.find(q).sort({ date: 1, createdAt: 1 });
    let running = 0;
    const rows = entries.map(e => { running += e.debit - e.credit; return { ...e.toObject(), runningBalance: running }; });
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET accounts list
router.get('/accounts-list', requireAuth, requirePermission('ledger'), async (req, res) => {
  try {
    const accounts = await Ledger.aggregate([
      { $group: { _id: { account: '$account', accountType: '$accountType' } } },
      { $project: { account: '$_id.account', accountType: '$_id.accountType', _id: 0 } },
      { $sort: { accountType: 1, account: 1 } }
    ]);
    res.json(accounts);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST manual journal entry
router.post('/', requireAuth, requirePermission('ledger'), async (req, res) => {
  try {
    const entry = new Ledger({ ...req.body, sourceType: 'manual' });
    await entry.save();
    res.status(201).json(entry);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// ─── DAILY CASH BALANCE REPORT ────────────────────────────────────────────────
router.get('/daily-cash-report', requireAuth, requirePermission('dailyReport'), async (req, res) => {
  try {
    const { date } = req.query;
    if (!date) return res.status(400).json({ error: 'date required (YYYY-MM-DD)' });

    const // Use UTC dates to avoid timezone shifts between client and server
    dayStart = new Date(date + 'T00:00:00.000Z');
    const dayEnd = new Date(date + 'T23:59:59.999Z');
    const df = { $gte: dayStart, $lte: dayEnd };

    const cashAccounts = await CashAccount.find({ active: true });

    // Everything below follows PHYSICAL CASH only:
    //   Credit (In)  = opening cash, today's sales, cash collected on earlier invoices, transfers in
    //   Debit  (Out) = the part of today's sales that did NOT arrive as cash (credit sales, paid into
    //                  the bank, paid by cheque), cash expenses, cash supplier payments, transfers out
    // Credit − Debit = cash in hand at the end of the day.
    const cashNames = cashAccounts.map(a => a.name);
    const transfersToday = await CashTransfer.find({ date: df });

    // Opening = today's balance minus every cash movement from this day onward (works for past dates)
    const fromDay = await Ledger.aggregate([
      // (opening-balance rows are already part of the till's balance, not a movement on their date)
      { $match: { accountType: 'cash', account: { $in: cashNames }, date: { $gte: dayStart }, narration: { $ne: 'opening' } } },
      { $group: { _id: { account: '$account', later: { $gt: ['$date', dayEnd] } }, net: { $sum: { $subtract: ['$debit', '$credit'] } } } },
    ]);
    const netOf = (name, later) => fromDay.filter(r => r._id.account === name && r._id.later === later).reduce((s, r) => s + r.net, 0);
    let totalOpeningBalance = 0, totalClosing = 0;
    const accountOpenings = [];
    for (const acc of cashAccounts) {
      const closing = acc.currentBalance - netOf(acc.name, true);
      const openingBalance = closing - netOf(acc.name, false);
      totalOpeningBalance += openingBalance; totalClosing += closing;
      accountOpenings.push({ ...acc.toObject(), openingBalance, closingBalance: closing });
    }

    const rows = [];
    let totalDebit = 0, totalCredit = 0;
    const credit = (r) => { rows.push({ ...r, debit: null }); totalCredit += r.credit; };
    const debit  = (r) => { rows.push({ ...r, credit: null }); totalDebit += r.debit; };

    credit({ type: 'opening', label: 'Opening Cash Balance', credit: totalOpeningBalance });

    // ── Cheques in hand count as in hand, like cash ──
    // A received cheque is added once, when it comes into hand (cheques in hand at the start of the day,
    // today's sales, or "Cheques Received"), and taken off once, when it leaves (deposited — inside Bank
    // Deposits — passed on, or given back). Kept in the books as Cheques Receivable.
    const RECVN = 'Cheques Receivable';
    const chqBefore = await Ledger.aggregate([
      { $match: { account: RECVN, date: { $lt: dayStart } } },
      { $group: { _id: null, net: { $sum: { $subtract: ['$debit', '$credit'] } } } },
    ]);
    const chqOpening = Math.round(((chqBefore[0] && chqBefore[0].net) || 0) * 100) / 100;
    const chqToday = await Ledger.find({ account: RECVN, date: df }).lean();
    const chqClosing = Math.round((chqOpening + chqToday.reduce((s, r) => s + (r.debit || 0) - (r.credit || 0), 0)) * 100) / 100;
    if (Math.abs(chqOpening) > 0.004)
      credit({ type: 'opening', label: 'Cheques in Hand at Start of Day', credit: chqOpening });

    // Today's sales (invoices only — proformas and credit notes are not sales)
    const todayInvoices = await Invoice.find({ date: df, type: 'invoice' })
      .select('invoiceNo customerName total paid balance status invoiceTypeName invoiceType');
    const todayIds = todayInvoices.map(i => i._id);
    const invIds = new Set(todayIds.map(String));
    const invItem = i => ({ ref: i.invoiceNo, name: i.customerName || 'Walk-in', amount: i.total, paid: i.paid, balance: i.balance || 0, status: i.status, invoiceId: i._id });
    // Sales split by invoice type (ML Sales, VAT, Non-VAT…; invoices with no type are "Standard").
    // By the type itself: bills saved before the type's name was stored on them still go to their type.
    const typeIds = [...new Set(todayInvoices.filter(i => i.invoiceType).map(i => String(i.invoiceType)))];
    const typeNames = new Map((await InvoiceType.find({ _id: { $in: typeIds } }).select('name').lean()).map(t => [String(t._id), t.name]));
    const typeOf = i => (i.invoiceType && typeNames.get(String(i.invoiceType))) || i.invoiceTypeName || 'Standard';
    const groupByType = list => { const m = new Map(); for (const i of list) { const n = typeOf(i); if (!m.has(n)) m.set(n, []); m.get(n).push(i); }
      return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])); };
    for (const [name, list] of groupByType(todayInvoices)) {
      const total = list.reduce((s, i) => s + i.total, 0);
      if (total > 0)
        credit({ type: 'sales', label: `Sales — ${name} (${list.length} invoice${list.length === 1 ? '' : 's'})`, credit: total, invoiceType: name, items: list.map(invItem) });
    }

    // Receipts posted today on invoices, by where the money went
    const receipts = await Ledger.find({ sourceType: 'invoice', date: df, debit: { $gt: 0 }, accountType: { $in: ['bank', 'cheque', 'cash'] } }).lean();

    // Unpaid at the end of THIS day (not today's balance: a later payment must not change a past day's report)
    const paidOnDay = {};
    for (const r of receipts) paidOnDay[String(r.sourceId)] = (paidOnDay[String(r.sourceId)] || 0) + r.debit;
    const creditedOnDay = {};
    for (const cn of await Invoice.find({ type: 'credit_note', date: df, creditNoteFor: { $in: todayIds } }).select('creditNoteFor total').lean())
      creditedOnDay[String(cn.creditNoteFor)] = (creditedOnDay[String(cn.creditNoteFor)] || 0) + (cn.total || 0);
    // Bills paid from the customer's advance credit (Customers → Payment): no money moves, so no ledger row.
    // Not a credit sale; the money came in earlier (as an advance), so it is a debit line of its own below.
    const fromAdvance = [];
    for (const rc of await CustomerReceipt.find({ kind: 'payment', paymentMode: 'advance', date: { $lte: dayEnd }, 'allocations.invoice': { $in: todayIds } }).select('date allocations receiptNo customer').lean())
      for (const a of rc.allocations || []) if (a.kind === 'invoice' && a.invoice && invIds.has(String(a.invoice)) && a.amount > 0) {
        paidOnDay[String(a.invoice)] = (paidOnDay[String(a.invoice)] || 0) + a.amount;
        fromAdvance.push({ inv: a.invoice, amount: a.amount, receiptNo: rc.receiptNo, customer: String(rc.customer) });
      }
    // Bills paid from bank money recorded to link later (Banking → To link): no new money on the link either.
    // Money that came in today → today's sale by transfer (below); money from an earlier day → a debit line.
    const bankUsedToday = {}, fromBankEarlier = [];
    for (const rc of await BankReceipt.find({ 'links.invoice': { $in: todayIds } }).lean())
      for (const l of rc.links || []) if (l.kind === 'invoice' && invIds.has(String(l.invoice)) && new Date(l.date) <= dayEnd && l.amount > 0) {
        paidOnDay[String(l.invoice)] = (paidOnDay[String(l.invoice)] || 0) + l.amount;
        if (new Date(rc.date) >= dayStart) (bankUsedToday[String(rc._id)] = bankUsedToday[String(rc._id)] || []).push({ amount: l.amount, inv: l.invoice });
        else fromBankEarlier.push({ inv: l.invoice, amount: l.amount, receiptNo: rc.receiptNo, bankName: rc.bankName });
      }
    const unpaidOnDay = i => Math.max(0, i.total - (paidOnDay[String(i._id)] || 0) - (creditedOnDay[String(i._id)] || 0));
    const creditInvoices = todayInvoices.filter(i => unpaidOnDay(i) > 0.009);
    const creditSales = creditInvoices.reduce((s, i) => s + unpaidOnDay(i), 0);
    // Credit sales (not yet received) split by invoice type, like the sales
    if (creditSales > 0)
      for (const [name, list] of groupByType(creditInvoices)) {
        const owed = list.reduce((s, i) => s + unpaidOnDay(i), 0);
        if (owed > 0.009)
          debit({ type: 'receivable', label: `Credit Sales — ${name} — Not Yet Received (${list.length})`, debit: owed, invoiceType: name,
            items: list.map(i => ({ ...invItem(i), balance: unpaidOnDay(i) })) });
      }
    const invNo = Object.fromEntries(todayInvoices.map(i => [String(i._id), i]));
    // An advance received TODAY and used on today's bills the same day is not an advance: it paid today's
    // sales. That part comes off the advance lines (cash / transfer / cheque) and off the line below, and a
    // transfer shows in Bank Deposits as today's sale. Today's advance is used first, then older credit.
    const r2 = v => Math.round(v * 100) / 100;
    const advInToday = fromAdvance.length ? await Ledger.find({ date: df, sourceType: 'receipt', narration: 'advance', debit: { $gt: 0 },
      accountType: { $in: ['cash', 'bank', 'cheque'] } }).sort({ createdAt: 1 }).lean() : [];
    const usedOf = {};   // advance ledger row → [{ amount, inv }] used on today's bills today
    if (advInToday.length) {
      const custOf = new Map((await CustomerReceipt.find({ _id: { $in: advInToday.map(r => r.sourceId) } }).select('customer').lean()).map(r => [String(r._id), String(r.customer)]));
      const pool = {};
      for (const r of advInToday) { const c = custOf.get(String(r.sourceId)); if (c) (pool[c] = pool[c] || []).push({ row: r, left: r.debit }); }
      for (const x of fromAdvance) for (const p of pool[x.customer] || []) {
        const take = r2(Math.min(x.amount, p.left)); if (take <= 0.004) continue;
        p.left = r2(p.left - take); x.amount = r2(x.amount - take);
        (usedOf[String(p.row._id)] = usedOf[String(p.row._id)] || []).push({ amount: take, inv: x.inv });
      }
    }
    const usedOn = r => (usedOf[String(r._id)] || []).reduce((t, u) => t + u.amount, 0);
    const advLeft = r => r2((r.debit || 0) - usedOn(r));   // what is still an advance of a row
    const fromAdvanceOld = fromAdvance.filter(x => x.amount > 0.004);
    if (fromAdvanceOld.length)
      debit({ type: 'receivable', label: `Bills Paid from Customer Advance — money received earlier (${fromAdvanceOld.length})`, debit: fromAdvanceOld.reduce((s, x) => s + x.amount, 0),
        items: fromAdvanceOld.map(x => { const i = invNo[String(x.inv)]; return { ref: i.invoiceNo, name: `${i.customerName || 'Walk-in'} · ${x.receiptNo}`, amount: x.amount, balance: x.amount, invoiceId: i._id }; }) });
    if (fromBankEarlier.length)
      debit({ type: 'receivable', label: `Bills Paid from Bank Money Received Earlier (${fromBankEarlier.length})`, debit: fromBankEarlier.reduce((s, x) => s + x.amount, 0),
        items: fromBankEarlier.map(x => { const i = invNo[String(x.inv)]; return { ref: i.invoiceNo, name: `${i.customerName || 'Walk-in'} · ${x.receiptNo} (${x.bankName})`, amount: x.amount, balance: x.amount, invoiceId: i._id }; }) });
    const isToday = r => !!invNo[String(r.sourceId)];
    const recItem = r => ({ ref: r.reference || '—', name: invNo[String(r.sourceId)]?.customerName || r.description, amount: r.debit });

    // ── Money that went into a bank today ─────────────────────────────────────────────────────
    // All of it is one debit line per bank ("Bank Deposits — <bank>", further down), so the day's
    // total deposits are plain to see. Money that didn't come through the till first is credited
    // on its own line, so Credit − Debit is still the cash in hand:
    //   today's sales paid by transfer      already in Sales (credit)
    //   payments on earlier bills, opening balances, advances / held money by transfer
    //                                       credit "Collected by Bank Transfer"
    //   cheques deposited                   credit "Cheques Deposited — from cheques in hand"
    //   cash taken from a till to the bank  already in the till (opening / sales / …)
    const tot2 = list => list.reduce((s, i) => s + i.amount, 0);
    const bankIn = new Map();
    const toBank = (bank, kind, item) => { if (!bankIn.has(bank)) bankIn.set(bank, []); bankIn.get(bank).push({ ...item, name: `${kind} · ${item.name}` }); };
    // the part of an advance transfer that paid today's bills: today's sale by transfer, by bill
    const soldFromAdvance = r => { for (const u of usedOf[String(r._id)] || []) { const i = invNo[String(u.inv)];
      toBank(r.account, 'Today\'s sale by transfer', { ref: i.invoiceNo, name: `${i.customerName || 'Walk-in'} (advance ${r.reference || ''} paid today)`, amount: u.amount, invoiceId: i._id }); } };
    for (const r of receipts.filter(r => r.accountType === 'bank' && isToday(r)))
      toBank(r.account, 'Today\'s sale by transfer', { ...recItem(r), invoiceId: r.sourceId });

    // ── Paid more than the bill (New Invoice): the extra, kept as advance or held for another expense of
    // the customer's (transport, labour…). Credit, listed by bill number; by transfer it is also in Bank Deposits.
    const isOverpay = r => (r.sourceType === 'held' && r.narration === 'held') || (r.sourceType === 'receipt' && r.narration === 'advance' && /^Overpayment on /.test(r.description || ''));
    const overIn = (await Ledger.find({ date: df, accountType: { $in: ['cash', 'bank'] }, debit: { $gt: 0 },
      $or: [{ sourceType: 'held', narration: 'held' }, { sourceType: 'receipt', narration: 'advance' }] }).lean())
      .filter(r => isOverpay(r) && (r.accountType === 'bank' || cashNames.includes(r.account)));
    if (overIn.length) {
      const items = overIn.map(r => ({ ref: r.reference || '—', name: `${r.description.replace(/^Overpayment on \S+ — /, '')} · ${r.accountType === 'bank' ? 'transfer to ' + r.account : 'cash'}`, amount: advLeft(r) }));
      const kept = items.filter(i => i.amount > 0.004);
      if (kept.length) credit({ type: 'collection', label: `Overpayments on Bills — held for customer expenses / kept as advance (${kept.length})`, credit: tot2(kept), items: kept });
      overIn.forEach((r, k) => { if (r.accountType === 'bank') { soldFromAdvance(r); if (items[k].amount > 0.004) toBank(r.account, 'Overpayment by transfer', items[k]); } });
    }
    // Held money paid out for the customer (cash, transfer or our cheque). A transfer / cheque didn't come
    // out of the till, so it is credited back on its own line and the cash in hand stays right.
    const heldOutRows = await Ledger.find({ date: df, sourceType: 'held', narration: /^held-out:/, credit: { $gt: 0 } }).lean();
    if (heldOutRows.length) {
      const how = r => r.accountType === 'cash' ? 'cash' : r.accountType === 'bank' ? 'transfer from ' + r.account : 'our cheque';
      const items = heldOutRows.map(r => ({ ref: r.reference || '—', name: `${r.description} · ${how(r)}`, description: r.description, amount: r.credit }));
      debit({ type: 'expense', label: `Customer Expenses Paid Out — from overpayments (${items.length})`, debit: tot2(items), count: items.length, items });
      const notTill = heldOutRows.map((r, k) => [r, items[k]]).filter(([r]) => !(r.accountType === 'cash' && cashNames.includes(r.account))).map(([, i]) => i);
      if (notTill.length)
        credit({ type: 'collection', label: `Customer Expenses Paid by Transfer / Cheque — not from the till (${notTill.length})`, credit: tot2(notTill), items: notTill });
    }

    // Money into a bank today to link to bills later. The part already linked to today's bills is today's sale.
    const bankMoneyIn = await Ledger.find({ date: df, sourceType: 'bankrcpt', narration: 'in', accountType: 'bank', debit: { $gt: 0 } }).lean();
    const money = v => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const brecToday = new Map((bankMoneyIn.length ? await BankReceipt.find({ _id: { $in: bankMoneyIn.map(r => r.sourceId) } }).lean() : []).map(x => [String(x._id), x]));
    if (bankMoneyIn.length) {
      const items = [];
      for (const r of bankMoneyIn) {
        let left = r.debit;
        for (const u of bankUsedToday[String(r.sourceId)] || []) {
          const i = invNo[String(u.inv)]; left -= u.amount;
          toBank(r.account, 'Today\'s sale by transfer', { ref: i.invoiceNo, name: `${i.customerName || 'Walk-in'} (bank money ${r.reference} linked today)`, amount: u.amount, invoiceId: i._id });
        }
        left = Math.round(left * 100) / 100;
        if (left > 0.004) {
          // what the rest went to so far: earlier bills / a customer expense, and what is still to link
          const rc = brecToday.get(String(r.sourceId));
          const other = (rc ? rc.links : []).filter(l => !(l.kind === 'invoice' && invIds.has(String(l.invoice))) && new Date(l.date) <= dayEnd)
            .map(l => l.kind === 'invoice' ? `${l.invoiceNo} ${money(l.amount)}` : `${l.purpose} ${money(l.amount)}`);
          const toLink = Math.round((left - (rc ? rc.links : []).filter(l => !(l.kind === 'invoice' && invIds.has(String(l.invoice))) && new Date(l.date) <= dayEnd).reduce((t, l) => t + l.amount, 0)) * 100) / 100;
          const who = r.description.replace(/^Money in to link later — /, '').replace(/ \(BREC-\d+\)$/, '');
          const it = { ref: r.reference || '—', name: `${who}${other.length ? ' · linked to ' + other.join(', ') : ''}${toLink > 0.004 ? ' · ' + money(toLink) + ' to link later' : ''}`, amount: left };
          items.push(it); toBank(r.account, 'Bank money in', it);
        }
      }
      if (items.length) credit({ type: 'collection', label: `Bank Money Received — not a bill of today: earlier bills, expenses, to link later (${items.length})`, credit: tot2(items), items });
    }

    // Customer money received by transfer today for anything but today's bills
    const otherBank = [
      ...receipts.filter(r => r.accountType === 'bank' && !isToday(r)),
      ...(await Ledger.find({ date: df, accountType: 'bank', debit: { $gt: 0 },
        $or: [{ sourceType: 'customer', narration: 'opening-payment' }, { sourceType: 'receipt', narration: { $in: ['advance', 'held'] } }] }).lean()).filter(r => !isOverpay(r)),
    ];
    if (otherBank.length) {
      const items = otherBank.map(r => ({ ref: r.reference || '—', name: r.description, amount: advLeft(r), invoiceId: r.sourceType === 'invoice' ? r.sourceId : undefined }));
      const kept = items.filter(i => i.amount > 0.004);
      if (kept.length) credit({ type: 'collection', label: `Collected by Bank Transfer — earlier bills, opening balances, advances (${kept.length})`, credit: tot2(kept), items: kept });
      otherBank.forEach((r, k) => { soldFromAdvance(r); if (items[k].amount > 0.004) toBank(r.account, 'Earlier bill / advance by transfer', items[k]); });
    }

    // Cheques that left hand today: deposited (into that bank's Bank Deposits), or passed on / given back
    const chqOutRows = chqToday.filter(r => (r.credit || 0) > 0);
    const chqSiblings = chqOutRows.length ? await Ledger.find({ sourceId: { $in: chqOutRows.map(r => r.sourceId).filter(Boolean) }, date: df, accountType: 'bank', debit: { $gt: 0 } }).lean() : [];
    const chqGone = [];
    for (const r of chqOutRows) {
      const bankRow = chqSiblings.find(b => String(b.sourceId) === String(r.sourceId) && Math.abs((b.debit || 0) - r.credit) < 0.005);
      const item = { ref: r.reference || '—', name: r.description, amount: r.credit };
      if (bankRow) toBank(bankRow.account, 'Cheque deposited', item); else chqGone.push(item);
    }
    if (chqGone.length)
      debit({ type: 'expense', label: `Cheques Passed On / Returned (${chqGone.length})`, debit: chqGone.reduce((s, i) => s + i.amount, 0), count: chqGone.length, items: chqGone });
    // Cheques that came into hand today for anything but today's bills (earlier bills, opening balances,
    // advances, other income) — today's bills paid by cheque are already in Sales
    const chqInOther = chqToday.filter(r => (r.debit || 0) > 0 && !(r.sourceType === 'invoice' && isToday(r)) && advLeft(r) > 0.004);
    if (chqInOther.length)
      credit({ type: 'collection', label: `Cheques Received — earlier bills, opening balances, advances, other (${chqInOther.length})`,
        credit: chqInOther.reduce((s, r) => s + advLeft(r), 0), items: chqInOther.map(r => ({ ref: r.reference || '—', name: r.description, amount: advLeft(r), invoiceId: r.sourceType === 'invoice' ? r.sourceId : undefined })) });

    // (Today's sales paid by cheque stay in hand with the cash: nothing to take off here)

    // Cash collected today against earlier invoices
    const collected = receipts.filter(r => r.accountType === 'cash' && !isToday(r));
    if (collected.length)
      credit({ type: 'collection', label: `Cash Collected on Earlier Invoices (${collected.length})`, credit: collected.reduce((s, r) => s + r.debit, 0), items: collected.map(r => ({ ref: r.reference || '—', name: r.description, amount: r.debit })) });

    // Cash received on / paid back for customers' opening balances (utils/customerOpening.js)
    const custCash = await Ledger.find({ sourceType: 'customer', narration: 'opening-payment', date: df, accountType: 'cash', account: { $in: cashNames } }).lean();
    const custIn = custCash.filter(r => r.debit > 0), custOut = custCash.filter(r => r.credit > 0);
    const custItem = (r, amount) => ({ ref: r.reference || '—', name: r.description, amount });
    if (custIn.length)
      credit({ type: 'collection', label: `Cash Received on Customer Opening Balances (${custIn.length})`, credit: custIn.reduce((s, r) => s + r.debit, 0), items: custIn.map(r => custItem(r, r.debit)) });
    if (custOut.length)
      debit({ type: 'expense', label: `Opening Credit Paid Back to Customers (${custOut.length})`, debit: custOut.reduce((s, r) => s + r.credit, 0), count: custOut.length, items: custOut.map(r => ({ ...custItem(r, r.credit), description: r.description })) });

    // Refunds paid to customers in cash, change given back from a till, and advances (utils/customerReceipts.js)
    const refundCash = await Ledger.find({ date: df, accountType: 'cash', account: { $in: cashNames },
      $or: [{ sourceType: 'invoice', credit: { $gt: 0 } }, { sourceType: 'receipt' }] }).lean();
    // Money held to pay customers' charges (transport, labour…) is shown on its own lines
    const isHeld = r => r.sourceType === 'receipt' && (r.narration === 'held' || r.narration === 'held-out');
    const heldIn = refundCash.filter(r => isHeld(r) && r.debit > 0), heldOut = refundCash.filter(r => isHeld(r) && r.credit > 0);
    if (heldIn.length)
      credit({ type: 'collection', label: `Received to Pay Customers' Charges — transport, labour… (${heldIn.length})`, credit: heldIn.reduce((s, r) => s + r.debit, 0),
        items: heldIn.map(r => ({ ref: r.reference || '—', name: r.description, amount: r.debit })) });
    if (heldOut.length)
      debit({ type: 'expense', label: `Customers' Charges Paid Out / Held Money Returned (${heldOut.length})`, debit: heldOut.reduce((s, r) => s + r.credit, 0), count: heldOut.length,
        items: heldOut.map(r => ({ ref: r.reference || '—', name: r.description, description: r.description, amount: r.credit })) });
    const rest = refundCash.filter(r => !isHeld(r) && !isOverpay(r));
    const refOut = rest.filter(r => r.credit > 0), refIn = rest.filter(r => r.debit > 0 && advLeft(r) > 0.004);
    if (refOut.length)
      debit({ type: 'expense', label: `Refunds / Change Paid to Customers (${refOut.length})`, debit: refOut.reduce((s, r) => s + r.credit, 0), count: refOut.length,
        items: refOut.map(r => ({ ref: r.reference || '—', name: r.description, description: r.description, amount: r.credit })) });
    if (refIn.length)
      credit({ type: 'collection', label: `Customer Advances / Overpayments Received in Cash (${refIn.length})`, credit: refIn.reduce((s, r) => s + advLeft(r), 0),
        items: refIn.map(r => ({ ref: r.reference || '—', name: r.description, amount: advLeft(r) })) });

    // Cash that went between a till and a bank today: Cash Accounts → Transfer, and Banking → deposit /
    // withdrawal with a cash account. Deposits are one debit line per bank (with the total), withdrawals
    // one credit line per bank, so the cash in hand left is plain to see.
    const bankCash = await BankTx.find({ date: df, type: { $in: ['deposit', 'withdrawal'] }, cashAccountName: { $in: cashNames } }).lean();
    const deposits = new Map(), withdrawals = new Map();
    const addTo = (map, bank, item) => { if (!map.has(bank)) map.set(bank, []); map.get(bank).push(item); };
    for (const t of transfersToday) {
      if (t.fromType === 'cash' && t.toType === 'bank')
        addTo(deposits, t.toAccountName, { ref: t.reference || '—', name: `${t.fromAccountName} → ${t.toAccountName}${t.description ? ' · ' + t.description : ''}`, description: t.description || '', amount: t.amount });
      if (t.fromType === 'bank' && t.toType === 'cash')
        addTo(withdrawals, t.fromAccountName, { ref: t.reference || '—', name: `${t.fromAccountName} → ${t.toAccountName}${t.description ? ' · ' + t.description : ''}`, amount: t.amount });
    }
    for (const x of bankCash)
      addTo(x.type === 'deposit' ? deposits : withdrawals, x.accountName, { ref: x.reference || '—',
        name: x.type === 'deposit' ? `${x.cashAccountName} → ${x.accountName} · ${x.description}` : `${x.accountName} → ${x.cashAccountName} · ${x.description}`, description: x.description, amount: x.amount });
    const tot = list => list.reduce((s, i) => s + i.amount, 0);
    for (const [bank, list] of withdrawals)
      credit({ type: 'transfer_in', label: `Cash Withdrawn from Bank — ${bank} (${list.length})`, credit: tot(list), items: list });

    // (Transfers between two of our own tills are left out: the report covers all tills together, so they
    // change nothing — one till goes down, the other up by the same amount)

    // Expenses paid in cash — grouped by expense account (bank/cheque expenses never touched the till)
    const todayExpFull = await Expense.find({ date: df, paymentMethod: 'cash' }).sort({ amount: -1 });
    const expByAccount = {};
    for (const exp of todayExpFull) {
      const accName = exp.ledgerAccountName || exp.category || 'General Expenses';
      if (!expByAccount[accName]) expByAccount[accName] = { total: 0, items: [] };
      expByAccount[accName].total += exp.amount;
      expByAccount[accName].items.push({ ref: exp.reference || '—', description: exp.description, amount: exp.amount, vendor: exp.vendor || '', paymentMethod: exp.paymentMethod });
    }
    for (const [accName, data] of Object.entries(expByAccount))
      debit({ type: 'expense', label: accName, debit: data.total, count: data.items.length, items: data.items });

    // Supplier payments made in cash today (by payment date, not PO date)
    const purCash = await Ledger.find({ sourceType: 'purchase', date: df, accountType: 'cash', credit: { $gt: 0 } }).lean();
    if (purCash.length)
      debit({ type: 'purchase', label: `Purchase Payments in Cash (${purCash.length})`, debit: purCash.reduce((s, r) => s + r.credit, 0),
        items: purCash.map(r => ({ ref: r.reference || '—', name: r.description, amount: r.credit })) });

    // ── Our own cheques written today (Purchases, Suppliers → Pay, Cheques page, journals) ──
    // Debit: what the cheque paid (a supplier's PO, an expense…). Credit: the cheque itself, pending until it
    // is realized at the bank. Neither touches the till, so together they leave the cash in hand as it is.
    // (Customer expenses paid by our cheque have their own lines above.)
    const ourChqRows = await Ledger.find({ date: df, account: 'Cheques Payable', credit: { $gt: 0 }, $or: [{ sourceType: { $in: ['purchase', 'cheque', 'journal'] } },
      { sourceType: 'invoice', narration: /^receipt:/ }] }).lean();   // (invoice: a credit-note refund by our cheque)
    if (ourChqRows.length) {
      const poIds = [...new Set(ourChqRows.filter(r => r.sourceType === 'purchase').map(r => String(r.sourceId)))];
      const pos = poIds.length ? await Purchase.find({ _id: { $in: poIds } }).select('purchaseNo supplierName paymentStages').lean() : [];
      const stageCheque = new Map();
      for (const po of pos) for (const st of po.paymentStages || []) if (st.cheque) stageCheque.set(String(st._id), { cheque: String(st.cheque), po });
      const chqIdOf = async r => {
        if (r.sourceType === 'purchase') { const m = /^stage:(.+)$/.exec(r.narration || ''); const x = m && stageCheque.get(m[1]); return x ? x.cheque : null; }
        if (r.sourceType === 'cheque') return String(r.sourceId);
        if (r.sourceType === 'invoice') { const c = await Cheque.findOne({ notes: r.narration, direction: 'issued' }).select('_id').lean(); return c ? String(c._id) : null; }
        const c = await Cheque.findOne({ notes: `journal:${r.sourceId}` }).select('_id').lean(); return c ? String(c._id) : null;
      };
      const ids = [];
      for (const r of ourChqRows) ids.push(await chqIdOf(r));
      const chqs = new Map((await Cheque.find({ _id: { $in: ids.filter(Boolean) } }).lean()).map(c => [String(c._id), c]));
      const paidFor = new Map(), written = new Map();
      for (const [k, r] of ourChqRows.entries()) {
        const c = chqs.get(ids[k]);
        if (c && c.opening) continue;   // written before StoreOS: not today's
        // what it paid: the other side of the row
        let what;
        if (r.sourceType === 'purchase') what = 'Purchase Payments by Cheque';
        else if (r.sourceType === 'invoice') what = 'Refunds to Customers by Cheque';
        else {
          const other = await Ledger.findOne({ sourceType: r.sourceType, sourceId: r.sourceId, date: r.date, debit: r.credit, account: { $ne: 'Cheques Payable' } }).select('account').lean();
          what = !other ? 'Paid by Cheque' : other.account === 'Accounts Payable' ? 'Supplier Payments by Cheque' : `${other.account} — paid by cheque`;
        }
        const chNo = c ? c.chequeNo : (r.reference || '—');
        if (!paidFor.has(what)) paidFor.set(what, []);
        paidFor.get(what).push({ ref: r.reference || chNo, name: `${r.description}${c ? ' · cheque #' + c.chequeNo : ''}`, description: r.description, amount: r.credit });
        const key = c ? String(c._id) : 'row' + r._id;
        const w = written.get(key) || { ref: '#' + chNo, name: c ? `${c.party} · ${c.accountName || 'bank not set'} · due ${new Date(c.dueDate).toISOString().slice(0, 10)}${c.status !== 'pending' ? ' · ' + c.status : ''}` : r.description, amount: 0 };
        w.amount = Math.round((w.amount + r.credit) * 100) / 100; written.set(key, w);
      }
      for (const [what, items] of paidFor)
        debit({ type: 'purchase', label: `${what} (${items.length})`, debit: tot2(items), count: items.length, items });
      const wl = [...written.values()];
      if (wl.length) credit({ type: 'cheque_out', label: `Our Cheques Written — pending until realized at the bank (${wl.length})`, credit: tot2(wl), items: wl });
    }
    // ── Paid out of a bank today by transfer (suppliers, expenses, bank charges, refunds, "− Out" entries…) ──
    // Same as our cheques: what it paid in debit, the bank it left in credit, so the cash in hand stays as it is.
    // Left out: money between our own accounts (bank ↔ till, bank ↔ bank), cheques clearing (shown when written),
    // held money paid out (its own lines above), opening balances and balance adjustments.
    const bankOutRows = await Ledger.find({ date: df, accountType: 'bank', credit: { $gt: 0 },
      sourceType: { $nin: ['transfer', 'cheque', 'held', 'adjustment', 'bankrcpt'] }, narration: { $ne: 'opening' } }).lean();
    if (bankOutRows.length) {
      const byWhat = new Map(), byBank = new Map();
      for (const r of bankOutRows) {
        const sibs = await Ledger.find({ sourceType: r.sourceType, sourceId: r.sourceId, debit: { $gt: 0 },
          ...(r.narration ? { narration: r.narration } : {}) }).select('account accountType debit date').lean();
        const other = sibs.find(o => Math.abs((o.debit || 0) - r.credit) < 0.005 && !(o.accountType === 'bank' && o.account === r.account)) || sibs.find(o => o.account !== r.account);
        if (other && (other.accountType === 'cash' || other.accountType === 'bank')) continue;   // between our own accounts
        const acc = other ? other.account : '';
        const what = r.sourceType === 'purchase' || acc === 'Accounts Payable' ? 'Purchase / Supplier Payments by Bank Transfer'
          : acc === 'Accounts Receivable' || ['receipt', 'customer', 'invoice'].includes(r.sourceType) ? 'Refunds / Paid Back to Customers by Bank Transfer'
          : acc ? `${acc} — paid by bank transfer` : 'Paid by Bank Transfer';
        const item = { ref: r.reference || '—', name: r.description, description: r.description, amount: r.credit };
        if (!byWhat.has(what)) byWhat.set(what, []); byWhat.get(what).push(item);
        if (!byBank.has(r.account)) byBank.set(r.account, []); byBank.get(r.account).push({ ...item, name: `${what.replace(/ (—|by) .*$/, '')} · ${r.description}` });
      }
      for (const [what, items] of byWhat) debit({ type: 'expense', label: `${what} (${items.length})`, debit: tot2(items), count: items.length, items });
      for (const [bank, items] of [...byBank.entries()].sort((a, b) => a[0].localeCompare(b[0])))
        credit({ type: 'bank_out', label: `Paid from Bank — ${bank} (${items.length})`, credit: tot2(items), items });
    }

    // Our cheques not yet realized at the end of this day (information only: not in the totals)
    const ourPending = (await Cheque.find({ direction: 'issued', opening: { $ne: true }, date: { $lte: dayEnd },
      $or: [{ status: 'pending' }, { status: 'cleared', clearedDate: { $gt: dayEnd } }] }).select('amount').lean());
    const issuedPending = { count: ourPending.length, total: Math.round(ourPending.reduce((t, c) => t + c.amount, 0) * 100) / 100 };

    // (purchase payments now included in expense block above)

    // Journal entries (Chart of Accounts "Post Entry" / "+ Journal Entry") that moved cash in a till.
    // Only the cash side counts here; it is shown under the account on the other side.
    // Older journals wrote the cash side as "Cash - <till>" with no link to the other row.
    const journalEntries = await Ledger.find({ sourceType: { $in: ['journal', 'manual'] }, date: df }).sort({ createdAt: 1 }).lean();
    const isCashLeg = je => (je.accountType === 'cash' && cashNames.includes(je.account)) ||
      (LEGACY_MONEY.test(je.account) && je.account.startsWith('Cash - ') && cashNames.includes(je.account.slice(7)));
    const journalByAccount = {};
    // A journal between two of our own tills changes nothing in hand (both legs are tills): left out
    const tillToTill = leg => journalEntries.some(o => o !== leg && isCashLeg(o) && (leg.sourceId
      ? String(o.sourceId) === String(leg.sourceId)
      : !o.sourceId && o.description === leg.description && (leg.debit ? o.credit : o.debit) === (leg.debit || leg.credit)));
    for (const leg of journalEntries.filter(isCashLeg)) {
      if (tillToTill(leg)) continue;
      const amt = leg.debit || leg.credit;
      const other = journalEntries.find(o => o !== leg && !isCashLeg(o) && !LEGACY_MONEY.test(o.account) && (leg.sourceId
        ? String(o.sourceId) === String(leg.sourceId)
        : !o.sourceId && o.description === leg.description && (leg.debit ? o.credit : o.debit) === amt));
      const accName = other ? other.account : 'Journal';
      const item = { ref: leg.reference || '—', description: leg.description, amount: amt, name: leg.description };
      if (leg.credit > 0) {   // cash went out of the till
        if (!journalByAccount[accName]) journalByAccount[accName] = { total: 0, items: [] };
        journalByAccount[accName].total += amt;
        journalByAccount[accName].items.push(item);
      } else {                // cash came into the till
        rows.push({ type: 'income', label: accName + ' (Journal)', credit: amt, debit: null, items: [item] });
        totalCredit += amt;
      }
    }
    for (const [accName, data] of Object.entries(journalByAccount)) {
      // Merge with existing expense row if same account, or add new row
      const existingIdx = rows.findIndex(r=>
        (r.type==='expense') && (r.label===accName || r.label===accName+' (Journal)')
      );
      if (existingIdx >= 0) {
        rows[existingIdx].debit = (rows[existingIdx].debit||0) + data.total;
        rows[existingIdx].items = [...(rows[existingIdx].items||[]), ...data.items];
        rows[existingIdx].count = (rows[existingIdx].items||[]).length;
        totalDebit += data.total;  // MUST update totalDebit even when merging
      } else {
        rows.push({ type:'expense', label:accName, debit:data.total, credit:null, count:data.items.length, items:data.items });
        totalDebit += data.total;
      }
    }

    // Bank Deposits (Debit): one line per bank — the day's total into that bank (see "Money that went
    // into a bank today" above), with cash taken from the tills
    for (const [bank, list] of deposits) for (const it of list) toBank(bank, 'Cash from till', it);
    for (const [bank, list] of [...bankIn.entries()].sort((a, b) => a[0].localeCompare(b[0])))
      debit({ type: 'bank_deposit', label: `Bank Deposits — ${bank} (${list.length})`, debit: tot(list), count: list.length, items: list });

    const undepositedCheques = await Cheque.find({ direction: 'received', status: { $in: ['pending'] } });
    const undepositedTotal = undepositedCheques.reduce((s,c) => s + c.amount, 0);
    const bankAccounts = await BankAccount.find({ active: true }).select('name currentBalance');

    // Cash in hand at the end of the chosen day, per the cash accounts
    const cashInHand = totalClosing;

    // Sales last (just before the totals), so the day's other money is read first: the credit sales by
    // type (not yet received), then the sales by type
    const isSales = r => r.type === 'sales', isCreditSales = r => r.type === 'receivable';
    const ordered = [...rows.filter(r => !isSales(r) && !isCreditSales(r)), ...rows.filter(isCreditSales), ...rows.filter(isSales)];

    res.json({
      date,
      rows: ordered,
      totalDebit,
      totalCredit,
      cashInHand,
      // in hand at the end of the day: cash in the tills + cheques not yet deposited / passed on
      chequesInHand: chqClosing,
      chequesAtStart: chqOpening,
      // our own cheques written and not yet realized at the bank (not in the totals)
      issuedPending,
      cashInHandWithCheques: cashInHand + chqClosing,
      undepositedCheques: { count: undepositedCheques.length, total: chqClosing, items: undepositedCheques },
      cashAccounts: accountOpenings.map(a => ({ name: a.name, opening: a.openingBalance, balance: a.closingBalance })),
      reportDifference: Math.round(((totalCredit - totalDebit) - totalClosing - chqClosing) * 100) / 100,
      bankAccounts: bankAccounts.map(a => ({ name: a.name, balance: a.currentBalance }))
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});


// POST a journal entry: both sides at once, moving the cash/bank balance (see utils/journal.js)
router.post('/journal', requireAuth, requirePermission('chartOfAccounts'), async (req, res) => {
  try { res.status(201).json(await postJournal(req.body)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// POST a direct journal entry pair (debit + credit) to Ledger collection
// Used for cash/bank side of journal entries where no LedgerAccount doc exists
router.post('/journal-entry', requireAuth, requirePermission('ledger', 'chartOfAccounts'), async (req, res) => {
  try {
    const { date, account, accountType, debit, credit, description, reference, sourceType } = req.body;
    if (!description) return res.status(400).json({ error: 'Description required' });
    if (!debit && !credit) return res.status(400).json({ error: 'Debit or credit required' });
    const entry = new Ledger({
      date: date || new Date(),
      account: account || 'General',
      accountType: accountType || 'asset',
      debit:  Number(debit)  || 0,
      credit: Number(credit) || 0,
      description,
      reference: reference || '',
      sourceType: sourceType || 'journal',
    });
    await entry.save();
    res.status(201).json(entry);
  } catch(e) { res.status(400).json({ error: e.message }); }
});

module.exports = router;
