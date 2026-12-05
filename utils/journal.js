// Journal entries (Chart of Accounts "Post Entry", Daily Report "+ Journal Entry").
//
// A journal is always exactly two ledger rows that share one sourceId (sourceType 'journal'):
// a debit side and a credit side. Each side is a ledger account, or where the money moved:
//   cash  — the cash account itself (its real name, type 'cash'); the till balance moves
//   bank  — the bank account itself (type 'bank'); the bank balance moves
//   cheque — Cheques Receivable (money in) / Cheques Payable (money out), plus a Cheque record
//            so it can be deposited / cleared on the Cheques page like any other cheque
//   credit — Accounts Receivable (money in) / Accounts Payable (money out): not paid yet
//
// Journals saved before this module wrote the cash/bank side as "Cash - <name>" / "Bank - <name>"
// with no link between the rows, and then moved the balance through the adjust route, which
// posted the same money again (to the account and to Cash Over/Short / Bank Adjustments).
// legacyGroup() finds those rows; normalizeLegacy() rewrites them into the shape above.
const mongoose      = require('mongoose');
const Ledger        = require('../models/Ledger');
const LedgerAccount = require('../models/LedgerAccount');
const CashAccount   = require('../models/CashAccount');
const BankAccount   = require('../models/BankAccount');
const Cheque        = require('../models/Cheque');

const MONEY_TYPES = ['cash', 'bank'];
const LEGACY_MONEY = /^(Cash|Bank) - (.+)$/;
const ADJ_ACCOUNTS = ['Cash Over/Short', 'Bank Adjustments'];

function fail(msg) { const e = new Error(msg); e.status = 400; throw e; }
const money = (type, name) => (type === 'cash' ? CashAccount : BankAccount).findOne({ name });

// side: { ledgerAccount } | { cashAccount } | { bankAccount } | { method: 'cheque' | 'credit' }
// isDebit: which side of the entry this is (debit = money comes in for cash/bank/cheque/credit)
async function resolveSide(side, isDebit) {
  side = side || {};
  if (side.ledgerAccount) {
    if (!mongoose.isValidObjectId(side.ledgerAccount)) fail('Select the account');
    const a = await LedgerAccount.findById(side.ledgerAccount);
    if (!a) fail('Account not found');
    return { account: a.name, accountType: a.type, ledgerAccountId: a._id };
  }
  if (side.cashAccount || side.bankAccount) {
    const isCash = !!side.cashAccount, id = side.cashAccount || side.bankAccount;
    if (!mongoose.isValidObjectId(id)) fail(`Select the ${isCash ? 'cash' : 'bank'} account`);
    const a = await (isCash ? CashAccount : BankAccount).findById(id);
    if (!a) fail(`${isCash ? 'Cash' : 'Bank'} account not found`);
    return { account: a.name, accountType: isCash ? 'cash' : 'bank', moneyId: a._id };
  }
  if (side.method === 'cheque') return { account: isDebit ? 'Cheques Receivable' : 'Cheques Payable', accountType: 'cheque', cheque: true };
  if (side.method === 'credit') return isDebit ? { account: 'Accounts Receivable', accountType: 'receivable' } : { account: 'Accounts Payable', accountType: 'payable' };
  fail(isDebit ? 'Choose where the money went / which account is debited' : 'Choose where the money came from / which account is credited');
}

// Move a cash/bank balance for one ledger row (a debit raises the balance)
async function moveBalance(row, sign) {
  if (!MONEY_TYPES.includes(row.accountType)) return;
  const delta = sign * ((row.debit || 0) - (row.credit || 0));
  if (!delta) return;
  const acc = await money(row.accountType, row.account);
  if (acc) await (row.accountType === 'cash' ? CashAccount : BankAccount).updateOne({ _id: acc._id }, { $inc: { currentBalance: delta } });
}

// body: { date, amount, description, reference, debit: side, credit: side, chequeNo, chequeDate, party }
async function postJournal(body) {
  const amount = Math.round((Number(body.amount) || 0) * 100) / 100;
  if (!(amount > 0)) fail('Amount must be greater than 0');
  if (!body.description) fail('Description is required');
  const dr = await resolveSide(body.debit, true);
  const cr = await resolveSide(body.credit, false);
  if (dr.account === cr.account && dr.accountType === cr.accountType) fail('Debit and credit must be different accounts');
  if ((dr.cheque || cr.cheque) && !body.chequeNo) fail('Enter the cheque number');

  const groupId = new mongoose.Types.ObjectId();
  const date = body.date ? new Date(body.date) : new Date();
  const base = { date, description: body.description, reference: body.reference || '', sourceType: 'journal', sourceId: groupId, narration: 'journal' };
  const rows = [
    { ...base, account: dr.account, accountType: dr.accountType, debit: amount, credit: 0 },
    { ...base, account: cr.account, accountType: cr.accountType, debit: 0, credit: amount },
  ];
  if (dr.cheque || cr.cheque) {
    const other = dr.cheque ? cr : dr;
    await Cheque.create({
      chequeNo: body.chequeNo, direction: dr.cheque ? 'received' : 'issued', amount, date,
      dueDate: body.chequeDate || date, party: body.party || body.description, reference: body.reference || '',
      status: 'pending', postedBy: 'journal', contraAccount: other.account, contraType: other.accountType,
      notes: `journal:${groupId}`, history: [{ date: new Date(), action: 'created', note: 'From journal entry' }],
    });
  }
  const saved = await Ledger.insertMany(rows);
  for (const r of saved) await moveBalance(r, 1);
  return saved;
}

// ── Older journals (no shared sourceId) ──────────────────────────────────────
// Finds the rows the old screens wrote for one journal, starting from any of its rows.
async function legacyGroup(row) {
  const near = (d, secs) => ({ $gte: new Date(new Date(d).getTime() - secs * 1000), $lte: new Date(new Date(d).getTime() + secs * 1000) });
  const amt = row.debit || row.credit;
  const twins = await Ledger.find({ sourceType: { $in: ['journal', 'manual'] }, description: row.description, date: row.date,
    createdAt: near(row.createdAt, 15), $or: [{ debit: amt }, { credit: amt }], sourceId: { $exists: false } }).sort({ createdAt: 1 });
  const moneyRow = twins.find(r => LEGACY_MONEY.test(r.account)) || null;
  const other = twins.filter(r => r !== moneyRow && !LEGACY_MONEY.test(r.account));
  // The counterpart is on the opposite side of the money row; without a money row, the opposite of this row
  const pivot = moneyRow || row;
  const counterpart = other.find(r => String(r._id) !== String(pivot._id) && (pivot.debit ? r.credit : r.debit)) || null;
  let adjustments = [];
  if (moneyRow) {
    const [, kind, name] = moneyRow.account.match(LEGACY_MONEY);
    const acc = await money(kind.toLowerCase(), name);
    if (acc) {
      const adj = await Ledger.find({ sourceType: 'adjustment', sourceId: acc._id, description: row.description,
        createdAt: near(moneyRow.createdAt, 60), $or: [{ debit: amt }, { credit: amt }] }).sort({ createdAt: 1 });
      const own = adj.find(r => r.account === acc.name && (moneyRow.debit ? r.debit : r.credit));
      const partner = own && adj.find(r => ADJ_ACCOUNTS.includes(r.account) && Math.abs(r.createdAt - own.createdAt) < 2000);
      if (own && partner) adjustments = [own, partner];
    }
  }
  return { moneyRow, counterpart, adjustments };
}

// Rewrite an older journal into the two-row shape. The money already moved (through the
// adjust route, or the old screens' own balance change), so balances are left alone.
async function normalizeLegacy(g) {
  if (!g.moneyRow || !g.counterpart) return null;
  const [, kind, name] = g.moneyRow.account.match(LEGACY_MONEY);
  if (!(await money(kind.toLowerCase(), name))) return null;
  const groupId = new mongoose.Types.ObjectId();
  await Ledger.updateOne({ _id: g.moneyRow._id }, { $set: { account: name, accountType: kind.toLowerCase(), sourceType: 'journal', sourceId: groupId, narration: 'journal' } });
  await Ledger.updateOne({ _id: g.counterpart._id }, { $set: { sourceType: 'journal', sourceId: groupId, narration: 'journal' } });
  if (g.adjustments.length) await Ledger.deleteMany({ _id: { $in: g.adjustments.map(r => r._id) } });
  return groupId;
}

// The two rows of the journal that `entryId` belongs to (older journals are converted first)
async function journalRows(entryId) {
  if (!mongoose.isValidObjectId(entryId)) fail('Invalid ID');
  const entry = await Ledger.findById(entryId);
  if (!entry) { const e = new Error('Entry not found'); e.status = 404; throw e; }
  if (!['journal', 'manual'].includes(entry.sourceType)) fail('Only journal entries can be changed here');
  let groupId = entry.sourceType === 'journal' && entry.sourceId ? entry.sourceId : null;
  if (!groupId) groupId = await normalizeLegacy(await legacyGroup(entry));
  if (!groupId) return { entry, rows: [entry] };   // a single row with no partner (older one-sided entry)
  return { entry, rows: await Ledger.find({ sourceType: 'journal', sourceId: groupId }) };
}

async function chequeOf(rows) {
  const id = rows[0] && rows[0].sourceId;
  return id && rows.some(r => r.accountType === 'cheque') ? Cheque.findOne({ notes: `journal:${id}` }) : null;
}

async function deleteJournal(entryId) {
  const { rows } = await journalRows(entryId);
  const chq = await chequeOf(rows);
  if (chq && chq.status !== 'pending') fail(`Cheque #${chq.chequeNo} is already ${chq.status}. Reverse it on the Cheques page first.`);
  if (chq && chq.purchase) fail(`Cheque #${chq.chequeNo} is linked to a purchase order. Undo the link there first.`);
  for (const r of rows) await moveBalance(r, -1);
  if (chq) await Cheque.deleteOne({ _id: chq._id });
  await Ledger.deleteMany({ _id: { $in: rows.map(r => r._id) } });
  return rows.length;
}

// changes: { amount?, description?, reference?, date? }
async function updateJournal(entryId, changes) {
  const { rows } = await journalRows(entryId);
  const amount = changes.amount !== undefined && changes.amount !== '' ? Math.round(Number(changes.amount) * 100) / 100 : null;
  if (amount !== null && !(amount > 0)) fail('Amount must be greater than 0');
  const chq = await chequeOf(rows);
  if (chq && amount !== null && chq.status !== 'pending') fail(`Cheque #${chq.chequeNo} is already ${chq.status}; its amount can't change.`);
  for (const r of rows) {
    const set = {};
    if (changes.description) set.description = changes.description;
    if (changes.reference !== undefined) set.reference = changes.reference;
    if (changes.date) set.date = new Date(changes.date);
    if (amount !== null) {
      await moveBalance(r, -1);
      if (r.debit) set.debit = amount; else set.credit = amount;
      await moveBalance({ ...r.toObject(), ...set }, 1);
    }
    if (Object.keys(set).length) await Ledger.updateOne({ _id: r._id }, { $set: set });
  }
  if (chq && amount !== null) await Cheque.updateOne({ _id: chq._id }, { $set: { amount } });
  return rows.length;
}

module.exports = { postJournal, deleteJournal, updateJournal, legacyGroup, normalizeLegacy, LEGACY_MONEY };
