const mongoose = require('mongoose');

// One money movement with a customer, spread over their bills (utils/customerReceipts.js):
//   payment  money received, applied to unpaid invoices and/or the opening balance; anything over
//            what was applied is kept as an advance (credit for later bills) or given back as change.
//            paymentMode 'advance' = bills paid from advance credit they already have (no new money)
//   refund   money paid back to the customer for credit they have (a return on a paid bill, a
//            negative opening balance, advance credit, or money held for charges that wasn't needed)
//   payout   money held for their charges, paid out for that use (transport, labour…)
const allocationSchema = new mongoose.Schema({
  kind:      { type: String, enum: ['invoice', 'opening', 'advance', 'held'], required: true },
  invoice:   { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  invoiceNo: { type: String, default: '' },
  amount:    { type: Number, required: true },
  openingPaymentId: { type: mongoose.Schema.Types.ObjectId },   // the Customer.openingPayments entry it made
}, { _id: false });

const moneySchema = {
  // linked = bank money linked from Banking → To link. Refunds on a credit note can also be:
  //   credit = kept as the customer's credit (advance) · bill = used on another of their bills
  paymentMode: { type: String, enum: ['cash', 'bank', 'advance', 'cheque', 'linked', 'credit', 'bill'] },
  cashAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'CashAccount' },
  bankAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount' },
  accountName: { type: String, default: '' },
};

const customerReceiptSchema = new mongoose.Schema({
  receiptNo:    { type: String, required: true, unique: true },   // RCPT-0001 / RFND-0001 / HPAY-0001
  kind:         { type: String, enum: ['payment', 'refund', 'payout'], required: true },
  customer:     { type: mongoose.Schema.Types.ObjectId, ref: 'Customer' },   // none: a walk-in customer's refund (credit note)
  customerName: { type: String, default: '' },
  date:         { type: Date, required: true },
  amount:       { type: Number, required: true },   // received (payment) or paid out (refund)
  ...moneySchema,
  reference:    { type: String, default: '' },
  note:         { type: String, default: '' },
  allocations:  [allocationSchema],
  change:       { amount: { type: Number, default: 0 }, ...moneySchema },   // payment only: given back
  advance:      { type: Number, default: 0 },   // payment only: kept as advance credit
  held:         { type: Number, default: 0 },   // payment only: held to pay charges for them
  heldFor:      { type: String, default: '' },  // what it is for (payment), or what was paid (payout)
  paidTo:       { type: String, default: '' },  // payout only: who was paid (driver, labourers…)
  // Paid by cheque: the cheque (Cheques page). If it bounces / comes back, the bills it paid are unpaid again
  cheque:       { type: mongoose.Schema.Types.ObjectId, ref: 'Cheque' },
  chequeNo:     { type: String, default: '' },
  bounced:      { type: Boolean, default: false },
  // Paid in several parts at once (cheques, transfers, cash): every part's receipt has the same group
  group:        { type: String, default: '' },
  // The extra paid on this bill (New Invoice), kept as advance
  overpayOf:    { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  // Bank money recorded first and linked to this customer later (Banking → To link): undone from there
  bankReceipt:  { type: mongoose.Schema.Types.ObjectId, ref: 'BankReceipt' },
  // Refund of a credit note (Accounts → Credit Notes): which one, and for paymentMode 'bill' the bill it went to
  creditNote:   { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  creditNoteNo: { type: String, default: '' },
  appliedTo:    { invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' }, invoiceNo: { type: String, default: '' } },
}, { timestamps: true });

customerReceiptSchema.index({ customer: 1, date: -1 });
customerReceiptSchema.index({ 'allocations.invoice': 1 });
customerReceiptSchema.index({ creditNote: 1 });

module.exports = mongoose.model('CustomerReceipt', customerReceiptSchema);
