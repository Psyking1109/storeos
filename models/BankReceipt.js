const mongoose = require('mongoose');

// Money that came into a bank before there was a bill for it (often a walk-in or one-time customer).
// It is recorded first, and linked later to one or more bills and/or a customer expense (utils/bankReceipts.js).
const linkSchema = new mongoose.Schema({
  kind:         { type: String, enum: ['invoice', 'held', 'customer'], required: true },
  date:         { type: Date, required: true },
  amount:       { type: Number, required: true },
  invoice:      { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  invoiceNo:    { type: String, default: '' },
  customerName: { type: String, default: '' },
  held:         { type: mongoose.Schema.Types.ObjectId, ref: 'HeldMoney' },   // customer expense (Expenses page)
  purpose:      { type: String, default: '' },
  // linked to a customer: their opening balance first, the rest kept as advance (a customer receipt)
  customer:     { type: mongoose.Schema.Types.ObjectId, ref: 'Customer' },
  receipt:      { type: mongoose.Schema.Types.ObjectId, ref: 'CustomerReceipt' },
  receiptNo:    { type: String, default: '' },
  opening:      { type: Number, default: 0 },
  advance:      { type: Number, default: 0 },
}, { timestamps: true });

const bankReceiptSchema = new mongoose.Schema({
  receiptNo:   { type: String, required: true, unique: true },   // BREC-0001
  date:        { type: Date, required: true },
  bankAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount', required: true },
  bankName:    { type: String, default: '' },
  amount:      { type: Number, required: true },
  from:        { type: String, default: '', trim: true },   // who paid (as on the bank slip / statement)
  reference:   { type: String, default: '', trim: true },
  note:        { type: String, default: '', trim: true },
  links:       [linkSchema],
  linked:      { type: Number, default: 0 },
}, { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } });

bankReceiptSchema.virtual('left').get(function () { return Math.round(((this.amount || 0) - (this.linked || 0)) * 100) / 100; });
bankReceiptSchema.index({ 'links.invoice': 1 });
bankReceiptSchema.index({ date: -1 });

module.exports = mongoose.model('BankReceipt', bankReceiptSchema);
