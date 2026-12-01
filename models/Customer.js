const mongoose = require('mongoose');
const customerSchema = new mongoose.Schema({
  name:    { type: String, required: true, trim: true },
  phone:   { type: String, default: '', trim: true },
  email:   { type: String, default: '', trim: true },
  address: { type: String, default: '' },
  tin:     { type: String, default: '', trim: true },  // Tax Identification Number
  balance: { type: Number, default: 0 },   // positive = they owe us (invoices + what is left of the opening balance)
  // Balance brought forward from before StoreOS: positive = they owe us, negative = we owe them (advance / credit)
  openingBalance:     { type: Number, default: 0 },
  openingBalanceDate: { type: Date },
  // Money received against (or paid out for) the opening balance; each has its own two ledger rows (sourceId = its _id)
  openingPayments: [{
    date:        { type: Date, required: true },
    amount:      { type: Number, required: true },   // always positive; it moves the opening balance toward zero
    paymentMode: { type: String, enum: ['cash', 'bank', 'advance', 'cheque', 'linked'], required: true },   // linked = bank money linked later (Banking → To link)   // advance = paid from their advance credit
    bounced:     { type: Boolean, default: false },   // paid by a cheque that bounced / came back: no longer counts as paid
    cashAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'CashAccount' },
    bankAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount' },
    accountName: { type: String, default: '' },
    reference:   { type: String, default: '' },
    note:        { type: String, default: '' },
  }],
  // Money they paid in advance and haven't used yet (overpayments kept); it is part of `balance` as a minus
  advance: { type: Number, default: 0 },
  // Money they gave us to pay charges for them (transport, labour…) and not paid out yet. Not part of
  // `balance`: it is not for their bills (books: Customer Funds Held, a liability)
  held:    { type: Number, default: 0 },
  notes:   { type: String, default: '' },
  active:  { type: Boolean, default: true }
}, { timestamps: true });
module.exports = mongoose.model('Customer', customerSchema);
