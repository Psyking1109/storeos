const mongoose = require('mongoose');

// One money movement with a customer, spread over their bills (utils/customerReceipts.js):
//   payment  money received, applied to unpaid invoices and/or the opening balance; anything over
//            what was applied is given back as change (refund) by cash or bank
//   refund   money paid back to the customer for credit they have (a return on a paid bill, or a
//            negative opening balance)
const allocationSchema = new mongoose.Schema({
  kind:      { type: String, enum: ['invoice', 'opening'], required: true },
  invoice:   { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  invoiceNo: { type: String, default: '' },
  amount:    { type: Number, required: true },
  openingPaymentId: { type: mongoose.Schema.Types.ObjectId },   // the Customer.openingPayments entry it made
}, { _id: false });

const moneySchema = {
  paymentMode: { type: String, enum: ['cash', 'bank'] },
  cashAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'CashAccount' },
  bankAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount' },
  accountName: { type: String, default: '' },
};

const customerReceiptSchema = new mongoose.Schema({
  receiptNo:    { type: String, required: true, unique: true },   // RCPT-0001 / RFND-0001
  kind:         { type: String, enum: ['payment', 'refund'], required: true },
  customer:     { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true },
  customerName: { type: String, default: '' },
  date:         { type: Date, required: true },
  amount:       { type: Number, required: true },   // received (payment) or paid out (refund)
  ...moneySchema,
  reference:    { type: String, default: '' },
  note:         { type: String, default: '' },
  allocations:  [allocationSchema],
  change:       { amount: { type: Number, default: 0 }, ...moneySchema },   // payment only: given back
}, { timestamps: true });

customerReceiptSchema.index({ customer: 1, date: -1 });
customerReceiptSchema.index({ 'allocations.invoice': 1 });

module.exports = mongoose.model('CustomerReceipt', customerReceiptSchema);
