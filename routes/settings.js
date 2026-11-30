const router   = require('express').Router();
const Settings = require('../models/Settings');
const Counter  = require('../models/Counter');
const Invoice  = require('../models/Invoice');
const LedgerAccount = require('../models/LedgerAccount');
const { buildIrdNumber } = require('../utils/irdNumbering');

// GET current settings + a live preview of the next invoice number (does not consume a serial)
// Optional ?branchCode=XXX lets the frontend preview an unsaved edit before clicking Save.
router.get('/', async (req, res) => {
  try {
    const settings = await Settings.getSingleton();
    const previewBranch = req.query.branchCode !== undefined
      ? (req.query.branchCode || '').toUpperCase().replace(/\s+/g, '')
      : settings.irdBranchCode;
    let preview = '';
    if ((req.query.branchCode !== undefined ? true : settings.irdNumberingEnabled) && previewBranch) {
      const counterDoc = await Counter.findById(`ird:${previewBranch}`);
      const nextSerial = (counterDoc?.seq || 0) + 1;
      preview = buildIrdNumber(new Date(), previewBranch, String(nextSerial).padStart(5, '0'));
    }
    res.json({ ...settings.toObject(), preview, ...(await numberingInfo(settings)) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// The next standard number (INV-0001) and the next IRD serial, for Invoice Settings
async function numberingInfo(settings) {
  const last = await Invoice.findOne({ invoiceType: null, type: { $nin: ['proforma', 'credit_note'] }, invoiceNo: /^INV-\d+$/ }).sort({ createdAt: -1 }).select('invoiceNo').lean();
  const afterLast = last ? parseInt(last.invoiceNo.split('-')[1] || 0) + 1 : 1;
  const out = { standardNextNumber: Math.max(afterLast, Number(settings.invoiceStartNumber) || 1), standardAfterLast: afterLast };
  if (settings.irdBranchCode) out.irdNextSerial = ((await Counter.findById(`ird:${settings.irdBranchCode}`))?.seq || 0) + 1;
  return out;
}
function wholeNumber(v, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) { const e = new Error(`${label} must be a whole number of 1 or more`); e.status = 400; throw e; }
  return n;
}

// PUT update settings — accepts IRD fields and/or company fields independently
const { effectivePermissions } = require('../middleware/auth');
const COMPANY_FIELDS = ['companyName','tin','vrn','phone','fax','email','address','website','footer','logoData','defaultLandingCostAccount'];

router.put('/', async (req, res) => {
  try {
    const update = {};
    // Invoice numbering and layout belong to Invoice Settings; company details are admin only
    const eff = effectivePermissions(req.user);
    const touches = keys => keys.some(k => req.body[k] !== undefined);
    if (touches(['irdNumberingEnabled', 'irdBranchCode', 'invoiceLayout', 'invoiceStartNumber', 'irdNextSerial']) && !eff.invoiceSettings)
      return res.status(403).json({ error: 'You don\'t have access to Invoice Settings.' });
    if (touches(COMPANY_FIELDS) && !eff.companySettings)
      return res.status(403).json({ error: 'You don\'t have access to Company settings.' });

    // IRD settings (only touched when explicitly sent)
    if (req.body.irdNumberingEnabled !== undefined || req.body.irdBranchCode !== undefined) {
      const { irdNumberingEnabled, irdBranchCode } = req.body;
      const clean = (irdBranchCode || '').toUpperCase().replace(/\s+/g, '');
      if (/\s/.test(irdBranchCode || '')) {
        return res.status(400).json({ error: 'Branch code cannot contain spaces.' });
      }
      const sample = buildIrdNumber(new Date(), clean, '00000');
      if (sample.length > 40) {
        return res.status(400).json({ error: `Branch code too long — resulting invoice number would exceed 40 characters (got ${sample.length}, max 40).` });
      }
      update.irdNumberingEnabled = !!irdNumberingEnabled;
      update.irdBranchCode = clean;
    }

    // Starting numbers when moving over from manual bills (checked before anything is saved)
    if (req.body.invoiceStartNumber !== undefined && req.body.invoiceStartNumber !== '' && req.body.invoiceStartNumber !== null)
      update.invoiceStartNumber = wholeNumber(req.body.invoiceStartNumber, 'Next invoice number');
    let irdSerial = null;
    if (req.body.irdNextSerial !== undefined && req.body.irdNextSerial !== '' && req.body.irdNextSerial !== null)
      irdSerial = wholeNumber(req.body.irdNextSerial, 'Next IRD serial');

    // Company fields (only update fields present in body)
    if (req.body.logoData !== undefined && req.body.logoData.length > 1400000) {
      return res.status(400).json({ error: 'Logo image is too large. Maximum size is 1 MB.' });
    }
    for (const f of ['companyName','tin','vrn','phone','fax','email','address','website','footer','logoData']) {
      if (req.body[f] !== undefined) update[f] = req.body[f];
    }
    if (req.body.invoiceLayout !== undefined) update.invoiceLayout = req.body.invoiceLayout;
    if (req.body.defaultLandingCostAccount !== undefined) {
      const name = String(req.body.defaultLandingCostAccount || '').trim();
      if (!name || !(await LedgerAccount.exists({ name, active: true })))
        return res.status(400).json({ error: 'Choose an active account from the Chart of Accounts for extra costs' });
      update.defaultLandingCostAccount = name;
    }

    const settings = await Settings.findByIdAndUpdate('global', update, { new: true, upsert: true });
    if (irdSerial !== null) {
      if (!settings.irdBranchCode) return res.status(400).json({ error: 'Set the branch code before the next IRD serial' });
      await Counter.findByIdAndUpdate(`ird:${settings.irdBranchCode}`, { $set: { seq: irdSerial - 1 } }, { upsert: true });
    }

    // Include next-invoice-number preview (same as GET handler, for IRD settings page)
    const previewBranch = settings.irdBranchCode;
    let preview = '';
    if (settings.irdNumberingEnabled && previewBranch) {
      const counterDoc = await Counter.findById(`ird:${previewBranch}`);
      const nextSerial = (counterDoc?.seq || 0) + 1;
      preview = buildIrdNumber(new Date(), previewBranch, String(nextSerial).padStart(5, '0'));
    }
    res.json({ ...settings.toObject(), preview, ...(await numberingInfo(settings)) });
  } catch (err) { res.status(err.status || 400).json({ error: err.message }); }
});

module.exports = router;
