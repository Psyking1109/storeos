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

module.exports = { periodKey, nextCounter, format, takeNumber, setNextNumber, storedKey };
