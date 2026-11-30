const mongoose = require('mongoose');

const bankAccountSchema = new mongoose.Schema({
  name:          { type: String, required: true, trim: true },  // e.g. "HNB Current Account"
  accountNumber: { type: String, default: '', trim: true },
  bank:          { type: String, default: '', trim: true },
  branch:        { type: String, default: '' },
  currency:      { type: String, default: 'LKR' },
  openingBalance:{ type: Number, default: 0 },
  currentBalance:{ type: Number, default: 0 },
  // Overdraft the bank has approved on this account (0 = none). Not money in the books: it only adds
  // to what can be drawn.
  overdraftLimit:{ type: Number, default: 0, min: [0, 'Overdraft approved can\'t be negative'] },
  // Part of the current balance the bank hasn't made available yet (funds on hold, as entered).
  // Received cheques deposited here and not yet cleared are worked out from the Cheques page on top of this.
  heldFunds:     { type: Number, default: 0 },
  type:          { type: String, enum: ['current','savings','fixed'], default: 'current' },
  active:        { type: Boolean, default: true },
  notes:         { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('BankAccount', bankAccountSchema);
