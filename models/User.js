const mongoose = require('mongoose');
const bcrypt   = require('bcryptjs');

// Roles and what they can access:
// admin    — everything, user management, settings
// manager  — sales, purchases, inventory, reports, tax, accounts (no user mgmt)
// cashier  — invoices, cash book, inventory, customers only (no purchases, no reports)
// viewer   — dashboard + inventory read-only only

const userSchema = new mongoose.Schema({
  name:     { type: String, required: true, trim: true },
  username: { type: String, required: true, unique: true, trim: true, lowercase: true },
  password: { type: String, required: true },
  role:     { type: String, enum: ['admin','manager','cashier','viewer'], default: 'cashier' },
  active:   { type: Boolean, default: true },
  lastLogin:{ type: Date },
  permissions: {
    _id: false,
    dashboard:          { type: Boolean },
    invoices:           { type: Boolean },
    proformas:          { type: Boolean },
    undelivered:        { type: Boolean },
    customers:          { type: Boolean },
    purchases:          { type: Boolean },
    suppliers:          { type: Boolean },
    inventory:          { type: Boolean },
    categories:         { type: Boolean },
    cashAccounts:       { type: Boolean },
    expenses:           { type: Boolean },
    banking:            { type: Boolean },
    cheques:            { type: Boolean },
    creditNotes:        { type: Boolean },
    ledger:             { type: Boolean },
    chartOfAccounts:    { type: Boolean },
    trialBalance:       { type: Boolean },
    taxAccounts:        { type: Boolean },
    dailyReport:        { type: Boolean },
    taxReport:          { type: Boolean },
    monthlyTax:         { type: Boolean },
    invoiceSettings:    { type: Boolean },
    locations:          { type: Boolean },
    taxRates:           { type: Boolean },
    userManagement:     { type: Boolean },
    companySettings:    { type: Boolean },
    canDeleteRecords:   { type: Boolean },
    canEditPastEntries: { type: Boolean },
    editOpeningBalances:{ type: Boolean },  // change the opening balance of a cash / bank account or customer
    editInvoices:       { type: Boolean },  // change a saved bill's items, prices, taxes
    deleteInvoices:     { type: Boolean },  // delete a bill
    undoPayments:       { type: Boolean },  // undo payments, receipts, transfers, bank matches
    deleteMasterData:   { type: Boolean }   // delete customers, suppliers, products, categories, locations, accounts
  }
}, { timestamps: true });

userSchema.pre('save', async function(next) {
  if (!this.isModified('password')) return next();
  this.password = await bcrypt.hash(this.password, 10);
  next();
});

userSchema.methods.comparePassword = function(plain) {
  return bcrypt.compare(plain, this.password);
};

// Strip password from JSON output
userSchema.methods.toJSON = function() {
  const obj = this.toObject();
  delete obj.password;
  return obj;
};

// Signed-in users are cached briefly by middleware/auth.js: any change must reach the next request
const clearAuth = () => { const U = mongoose.models.User; if (U && U.clearAuthCache) U.clearAuthCache(); };
userSchema.post('save', clearAuth);
userSchema.post('deleteOne', { document: true, query: true }, clearAuth);
userSchema.post(['updateOne', 'updateMany', 'findOneAndUpdate', 'findOneAndDelete', 'deleteMany'], clearAuth);

module.exports = mongoose.model('User', userSchema);
