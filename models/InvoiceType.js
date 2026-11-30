const mongoose = require('mongoose');

const taxConfigSchema = new mongoose.Schema({
  taxCode:    { type: String, required: true },
  taxName:    { type: String, default: '' },
  rate:       { type: Number, required: true },
  creditable: { type: Boolean, default: false },
  // 'always' = auto-applied, hidden from toggling, just adds to tax total
  // 'toggle' = shown as a toggle button on the invoice form
  mode:       { type: String, enum: ['always', 'toggle'], default: 'always' }
}, { _id: false });

const invoiceTypeSchema = new mongoose.Schema({
  name:          { type: String, required: true, trim: true },
  prefix:        { type: String, required: true, trim: true },
  resetCycle:    { type: String, enum: ['never','daily','monthly','yearly'], default: 'daily' },
  // Yearly reset: 'january' = calendar year (1 Jan–31 Dec), 'april' = financial year (1 Apr–31 Mar)
  yearStart:     { type: String, enum: ['january','april'], default: 'january' },
  lastCounter:   { type: Number, default: 0 },
  lastResetDate: { type: String, default: '' },
  periodKey:     { type: String, default: '' },   // the period lastCounter is counting (utils/invoiceNumbering.js)
  padLength:     { type: Number, default: 4 },
  taxConfig:     [taxConfigSchema],   // taxes attached to this invoice type
  active:        { type: Boolean, default: true },
  // Whether invoices created under this type participate in IRD Gazette numbering
  // (only takes effect when the global toggle in Settings is also ON)
  useIrdNumbering: { type: Boolean, default: true },
  notes:         { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('InvoiceType', invoiceTypeSchema);
