const mongoose = require('mongoose');
// Setup → Tax Rates → Import taxes: the lines on a Customs assessment notice (CID, PAL, VAT…), named by you.
// taxCode links a line to one of your Tax Rates (e.g. VAT): that line goes to the tax's own account.
// Not linked: just a label, its amount becomes part of what the goods cost.
const importTaxSchema = new mongoose.Schema({
  code:    { type: String, required: true, unique: true, trim: true },
  name:    { type: String, required: true, trim: true },
  taxCode: { type: String, default: '', trim: true },
  order:   { type: Number, default: 0 },
}, { timestamps: true });
module.exports = mongoose.model('ImportTax', importTaxSchema);
