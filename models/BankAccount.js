const mongoose = require('mongoose');

const bankAccountSchema = new mongoose.Schema({
  name:          { type: String, required: true, trim: true },  // e.g. "HNB Current Account"
  accountNumber: { type: String, default: '', trim: true },
  bank:          { type: String, default: '', trim: true },
  branch:        { type: String, default: '' },
  currency:      { type: String, default: 'LKR' },
  openingBalance:{ type: Number, default: 0 },
  currentBalance:{ type: Number, default: 0 },
  // Same figures as the bank's own app (routes/banking.js works them out):
  //   current balance            the book balance; negative = overdrawn
  //   overdraft used / approved  max(0, −current) of overdraftLimit
  //   total holds                money the bank is holding back (entered here, as the bank shows it)
  //   total unrealized cheques   received cheques deposited here, not yet cleared (from the Cheques page)
  //   available balance          current + overdraft approved − holds − unrealized cheques
  overdraftLimit:{ type: Number, default: 0, min: [0, 'Overdraft approved can\'t be negative'] },
  holds:         { type: Number, default: 0, min: [0, 'Holds can\'t be negative'] },
  type:          { type: String, enum: ['current','savings','fixed'], default: 'current' },
  active:        { type: Boolean, default: true },
  notes:         { type: String, default: '' }
}, { timestamps: true });

module.exports = mongoose.model('BankAccount', bankAccountSchema);
