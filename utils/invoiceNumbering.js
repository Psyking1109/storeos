// Invoice Type numbering: PREFIX-DD/MM/YYYY-0001, with the counter restarting each day / month / year
// (calendar year Jan–Dec, or financial year Apr–Mar) or never.
//
// The counter's period is kept as a key that sorts in time order within one reset setting:
//   daily D2026-11-30 · monthly M2026-11 · yearly (January) Y2026 · yearly (April) F2026 = 1 Apr 2026–31 Mar 2027 · never N
// The counter restarts only when an invoice falls in a LATER period than the one it is counting, so a
// back-dated invoice keeps counting instead of restarting an old period's numbers.
const InvoiceType = require('../models/InvoiceType');

const pad2 = n => String(n).padStart(2, '0');

function periodKey(type, date) {
  const d = date ? new Date(date) : new Date();
  const y = d.getFullYear(), m = d.getMonth() + 1;
  switch (type.resetCycle) {
    case 'daily':   return `D${y}-${pad2(m)}-${pad2(d.getDate())}`;
    case 'monthly': return `M${y}-${pad2(m)}`;
    case 'yearly':  return type.yearStart === 'april' ? `F${m >= 4 ? y : y - 1}` : `Y${y}`;
    default:        return 'N';
  }
}

// The period the counter is in now. Types saved before periodKey existed kept the date of their last
// reset in lastResetDate; with neither, the next invoice starts a new period (as it always did).
function storedKey(type) {
  if (type.periodKey) return type.periodKey;
  if (type.resetCycle === 'never') return 'N';
  const last = type.lastResetDate ? new Date(type.lastResetDate) : null;
  return last && !isNaN(last) ? periodKey(type, last) : '';
}

// What the counter becomes for an invoice dated `date` (does not save)
function nextCounter(type, date) {
  const key = periodKey(type, date), stored = storedKey(type);
  const restart = !stored || stored[0] !== key[0] || key > stored;
  return { key: restart ? key : stored, counter: restart ? 1 : (type.lastCounter || 0) + 1 };
}

function format(type, date, counter) {
  const d = date ? new Date(date) : new Date();
  return `${type.prefix}-${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}-${String(counter).padStart(type.padLength || 4, '0')}`;
}

// Take the next number. Only saved if nobody else took a number in between (else try again).
async function takeNumber(typeId, date) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const type = await InvoiceType.findById(typeId);
    if (!type) return null;
    const { key, counter } = nextCounter(type, date);
    const ok = await InvoiceType.findOneAndUpdate(
      { _id: type._id, lastCounter: type.lastCounter || 0, periodKey: type.periodKey || { $in: [null, ''] } },
      { $set: { lastCounter: counter, periodKey: key, lastResetDate: new Date().toISOString() } }, { new: true });
    if (ok) return format(type, date, counter);
  }
  throw new Error('Could not get an invoice number — please try again');
}

// "Next number" typed in Invoice Settings: the next invoice in the current period gets it
function setNextNumber(type, next, today) {
  const n = Number(next);
  if (!Number.isInteger(n) || n < 1) { const e = new Error('Next number must be a whole number of 1 or more'); e.status = 400; throw e; }
  type.lastCounter = n - 1;
  type.periodKey = periodKey(type, today || new Date());
  type.lastResetDate = new Date().toISOString();
}

// ── IRD Gazette serial (YYMMM_QQQQ_XXXXX): one count per branch code, in Counter 'ird:<branch>' ──
// It restarts at 00001 every 1 April or 1 January when Invoice Settings says so (settings.irdResetCycle).
// Counter.period is the year it is counting; a counter with no period yet (it never restarted before)
// just carries on in the current year, so turning the reset on mid-year doesn't restart the count.
function irdPeriod(cycle, date) {
  if (cycle !== 'april' && cycle !== 'january') return 'N';
  return periodKey({ resetCycle: 'yearly', yearStart: cycle }, date);
}
function irdNext(doc, cycle, date) {
  const key = irdPeriod(cycle, date), seq = (doc && doc.seq) || 0, stored = doc && doc.period;
  if (key === 'N') return { period: '', serial: seq + 1 };
  if (!stored || stored[0] !== key[0]) return { period: key, serial: seq + 1 };   // first time with this setting
  return key > stored ? { period: key, serial: 1 } : { period: stored, serial: seq + 1 };
}
const irdId = branch => `ird:${branch}`;
async function peekIrdSerial(branch, cycle, date) {
  const Counter = require('../models/Counter');
  return irdNext(await Counter.findById(irdId(branch)), cycle, date).serial;
}
// Take the next serial. Only saved if nobody else took one in between (else try again).
async function takeIrdSerial(branch, cycle, date) {
  const Counter = require('../models/Counter');
  for (let attempt = 0; attempt < 20; attempt++) {
    const doc = await Counter.findById(irdId(branch));
    const { period, serial } = irdNext(doc, cycle, date);
    if (!doc) {
      try { await Counter.create({ _id: irdId(branch), seq: serial, period }); return serial; }
      catch (e) { if (e.code === 11000) continue; throw e; }   // someone created it first: go again
    }
    const ok = await Counter.findOneAndUpdate({ _id: doc._id, seq: doc.seq || 0, period: doc.period || { $in: [null, ''] } },
      { $set: { seq: serial, period } }, { new: true });
    if (ok) return serial;
  }
  throw new Error('Could not get an IRD invoice number — please try again');
}
// "Next serial" typed in Invoice Settings, or the reset setting changed: count from here in the current year
async function setIrdNext(branch, cycle, next) {
  const Counter = require('../models/Counter');
  const cur = await Counter.findById(irdId(branch));
  const n = next !== undefined ? next : irdNext(cur, cycle, new Date()).serial;
  await Counter.findByIdAndUpdate(irdId(branch), { $set: { seq: n - 1, period: irdPeriod(cycle, new Date()) === 'N' ? '' : irdPeriod(cycle, new Date()) } }, { upsert: true });
}

// What the next invoice would be numbered (nothing is taken). Same order of rules as invoice creation
// (routes/invoices.js): IRD Gazette numbering when it is on and the type uses it, else the type's
// own numbering, else the standard INV-0001 numbering. typeDoc = an InvoiceType, or null for Standard.
async function previewNumber(typeDoc, date) {
  const Settings = require('../models/Settings');
  const Invoice  = require('../models/Invoice');
  const { formatIrd } = require('./irdNumbering');
  const d = date ? new Date(date) : new Date();
  const settings = await Settings.getSingleton();
  if (settings.irdNumberingEnabled && settings.irdBranchCode && (!typeDoc || typeDoc.useIrdNumbering !== false)) {
    const seq = await peekIrdSerial(settings.irdBranchCode, settings.irdResetCycle, d);
    return { number: formatIrd(settings, d, seq), scheme: 'ird' };
  }
  if (typeDoc) return { number: format(typeDoc, d, nextCounter(typeDoc, d).counter), scheme: 'type' };
  const last = await Invoice.findOne({ invoiceType: null, type: { $nin: ['proforma', 'credit_note'] }, invoiceNo: /^INV-\d+$/ }).sort({ createdAt: -1 }).select('invoiceNo').lean();
  const n = Math.max(last ? parseInt(last.invoiceNo.split('-')[1] || 0) + 1 : 1, Number(settings.invoiceStartNumber) || 1);
  return { number: `INV-${String(n).padStart(4, '0')}`, scheme: 'standard' };
}

module.exports = { periodKey, nextCounter, format, takeNumber, setNextNumber, storedKey, previewNumber, irdPeriod, peekIrdSerial, takeIrdSerial, setIrdNext };
