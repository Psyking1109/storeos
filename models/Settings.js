const mongoose = require('mongoose');

// Singleton document — only one Settings row ever exists (fixed _id string 'global')
const settingsSchema = new mongoose.Schema({
  _id: { type: String, default: 'global' },
  // ── IRD Gazette Extraordinary No. 2463/05 invoice numbering (optional, off by default) ──
  irdNumberingEnabled: { type: Boolean, default: false },
  irdBranchCode:       { type: String, default: '', trim: true, uppercase: true },
  // When the IRD serial goes back to 00001: never, every 1 April (financial year) or every 1 January
  irdResetCycle:       { type: String, enum: ['never', 'april', 'january'], default: 'never' },
  // How the IRD number looks: 26NOV_… (joined, the Gazette example) or 26_NOV_…, and 5- or 4-digit serials
  irdMonthStyle:       { type: String, enum: ['joined', 'separated'], default: 'joined' },
  irdSerialDigits:     { type: Number, enum: [4, 5], default: 5 },
  // Standard INV-0001 numbering: the lowest number the next invoice may get (moving over from manual bills)
  invoiceStartNumber:  { type: Number, default: 1, min: 1 },
  // ── Company / Supplier details ──
  companyName: { type: String, default: '' },
  tin:         { type: String, default: '' },
  vrn:         { type: String, default: '' },
  phone:       { type: String, default: '' },
  fax:         { type: String, default: '' },
  email:       { type: String, default: '' },
  address:     { type: String, default: '' },
  website:     { type: String, default: '' },
  footer:      { type: String, default: '' },
  logoData:    { type: String, default: '' }, // base64 data-URI, small logos only
  // Account an extra cost on a purchase (freight, clearing…) posts to unless the row says otherwise
  defaultLandingCostAccount: { type: String, default: 'Landing Costs' },
  // ── Invoice Layout Designer settings ──
  invoiceLayout: {
    logoShow:        { type: Boolean, default: true },
    logoAlign:       { type: String,  default: 'left' },
    supplierSide:    { type: String,  default: 'left' },
    customerSide:    { type: String,  default: 'right' },
    sectionOrder:    { type: [String], default: ['parties','meta','items','totals','payment'] },
    showTaxBreakdown:{ type: Boolean, default: true },
    accentColor:     { type: String,  default: '#204d4a' },
    fontColor:       { type: String,  default: '#12312e' }
  }
}, { timestamps: true });

settingsSchema.statics.getSingleton = async function() {
  let doc = await this.findById('global');
  if (!doc) doc = await this.create({ _id: 'global' });
  return doc;
};

module.exports = mongoose.model('Settings', settingsSchema);
