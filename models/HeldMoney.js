const mongoose = require('mongoose');

// Money a customer paid on top of a bill to cover something else for them (transport, labour…).
// It is not part of the bill: it sits in "Customer Funds Held" until it is paid out (utils/heldMoney.js).
const moneyFields = {
  paymentMode: { type: String, enum: ['cash', 'bank', 'cheque'], required: true },
  cashAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'CashAccount' },
  bankAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount' },
  accountName: { type: String, default: '' },
};

const payoutSchema = new mongoose.Schema({
  date:     { type: Date, required: true },
  amount:   { type: Number, required: true },
  ...moneyFields,
  paidTo:   { type: String, default: '' },     // driver, labourers…
  note:     { type: String, default: '' },
  // Paid by our own cheque (Cheques page, issued). If it is cancelled / bounces, the money is held again
  cheque:   { type: mongoose.Schema.Types.ObjectId, ref: 'Cheque' },
  chequeNo: { type: String, default: '' },
  returned: { type: Boolean, default: false },
}, { timestamps: true });

const heldMoneySchema = new mongoose.Schema({
  heldNo:       { type: String, required: true, unique: true },   // HOLD-0001
  invoice:      { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  invoiceNo:    { type: String, default: '' },   // the bill — or the bank money (BREC-0001) it was linked from
  bankReceipt:  { type: mongoose.Schema.Types.ObjectId, ref: 'BankReceipt' },
  customer:     { type: mongoose.Schema.Types.ObjectId, ref: 'Customer' },
  customerName: { type: String, default: '' },
  date:         { type: Date, required: true },
  amount:       { type: Number, required: true },
  purpose:      { type: String, required: true, trim: true },
  // where it came in (a bill paid part cash, part transfer can bring it in both)
  received:     [{ ...moneyFields, amount: { type: Number, required: true } }],
  payouts:      [payoutSchema],
  paidOut:      { type: Number, default: 0 },   // payouts not returned
}, { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } });

heldMoneySchema.virtual('remaining').get(function () { return Math.round(((this.amount || 0) - (this.paidOut || 0)) * 100) / 100; });
heldMoneySchema.index({ invoice: 1 });
heldMoneySchema.index({ date: -1 });

module.exports = mongoose.model('HeldMoney', heldMoneySchema);
