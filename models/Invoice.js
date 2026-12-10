const mongoose = require('mongoose');
const invoiceItemSchema = new mongoose.Schema({
  product:      { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
  productName:  { type: String, required: true },
  sku:          { type: String, default: '' },
  qty:          { type: Number, required: true },
  unit:         { type: String, default: 'pcs' },
  unitPrice:    { type: Number, required: true },
  // Whether this line was sold in loose units (e.g. kg) rather than whole base units (e.g. bags)
  looseMode:    { type: Boolean, default: false },
  taxLines:     [{ taxCode: String, taxName: String, rate: Number, amount: Number, businessTax: Boolean, reducedBy: [String] }],
  taxAmount:       { type: Number, default: 0 },
  customerTaxAmount:{ type: Number, default: 0 },
  businessTaxAmount:{ type: Number, default: 0 },
  lineSubtotal: { type: Number, default: 0 },
  lineTotal:    { type: Number, default: 0 },
  location:     { type: mongoose.Schema.Types.ObjectId, ref: 'StoreLocation' },
  locationName: { type: String, default: '' },
  // Copied from the product when the line is created; false = a service / item whose stock isn't counted
  trackStock:   { type: Boolean, default: true },
  // ── Partial delivery tracking (Proforma/Invoice flow) ──
  deliveredQty: { type: Number, default: 0 },
  deliveries:   [{ qty: { type: Number, required: true }, date: { type: Date, default: Date.now } }],
  // ── Returns tracking — how much of this line has already been returned via a credit note ──
  returnedQty:  { type: Number, default: 0 },
  // On credit-note lines: how much of the returned qty was put back into stock
  restockedQty: { type: Number }
}); // _id enabled (default) so each line item can be targeted individually for delivery

const invoiceSchema = new mongoose.Schema({
  invoiceNo:    { type: String, required: true, unique: true },
  // ── Document flow: proforma (quote) → invoice (final); credit_note = return against an invoice ──
  type:         { type: String, enum: ['proforma','invoice','credit_note'], default: 'invoice' },
  // ── Credit note linkage (only set when type === 'credit_note') ──
  creditNoteFor:   { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  creditNoteForNo: { type: String, default: '' },
  returnReason:    { type: String, default: '' },
  restocked:       { type: Boolean, default: false },
  converted:    { type: Boolean, default: false },        // true once this proforma has been turned into an invoice
  convertedFromId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  convertedFromNo: { type: String, default: '' },
  convertedToId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice' },
  convertedToNo:   { type: String, default: '' },
  invoiceType:  { type: mongoose.Schema.Types.ObjectId, ref: 'InvoiceType' },
  invoiceTypeName:{ type: String, default: '' },
  customer:        { type: mongoose.Schema.Types.ObjectId, ref: 'Customer' },
  customerName:    { type: String, default: 'Walk-in Customer' },
  customerTin:     { type: String, default: '' },
  customerAddress: { type: String, default: '' },
  customerPhone:   { type: String, default: '' },
  taxInvoice:      { type: Boolean, default: false },
  // Paid more than the bill (not part of the bill): kept as the customer's advance, or held for another
  // expense of theirs (HeldMoney, Expenses page)
  overpayment:     { amount: { type: Number, default: 0 }, use: { type: String, default: '' }, purpose: { type: String, default: '' } },
  dateOfDelivery:  { type: Date },
  placeOfSupply:   { type: String, default: '' },
  date:            { type: Date, default: Date.now },
  dueDate:      { type: Date },
  items:        [invoiceItemSchema],
  subtotal:          { type: Number, default: 0 },
  discount:          { type: Number, default: 0 },
  vatAmount:         { type: Number, default: 0 },
  ssclAmount:        { type: Number, default: 0 },
  taxAmount:         { type: Number, default: 0 },
  businessTaxAmount: { type: Number, default: 0 },
  taxBreakdown: [{ taxCode: String, taxName: String, rate: Number, amount: Number, businessTax: Boolean }],
  total:             { type: Number, default: 0 },
  paid:         { type: Number, default: 0 },
  credited:     { type: Number, default: 0 },   // total of credit notes (returns) raised against this invoice
  balance:      { type: Number, default: 0 },
  status:       { type: String, enum: ['draft','pending','paid','partial','overdue'], default: 'pending' },
  notes:        { type: String, default: '' },
  taxInclusive: { type: Boolean, default: false },
  paymentMode:  { type: String, default: 'cash' },
  cashAccount:  { type: mongoose.Schema.Types.ObjectId, ref: 'CashAccount' },
  cashAccountName:{ type: String, default: '' },
  bankAccount:  { type: mongoose.Schema.Types.ObjectId, ref: 'BankAccount' },
  chequeNo:     { type: String, default: '' },
  // Changes made after the bill was saved (PUT /invoices/:id): who, when, what
  edits:        [{ at: { type: Date, default: Date.now }, by: { type: String, default: '' }, oldTotal: Number, newTotal: Number, changes: [String] }]
}, { timestamps: true });

invoiceSchema.index({ type: 1, date: -1 });          // Invoices/Proformas list filter + sort
invoiceSchema.index({ customer: 1 });                 // customer statement / balance lookups
invoiceSchema.index({ 'items.product': 1, type: 1 }); // commitments-summary aggregation (Inventory page)

invoiceSchema.pre('save', function(next) {
  this.balance = this.total - this.paid - (this.credited || 0);
  if (this.balance <= 0.001) this.status = 'paid';
  else if (this.paid > 0.001) this.status = 'partial';
  // nothing paid (again — a payment undone, a cheque bounced): back to pending; a proforma's draft stays
  else if (this.status === 'paid' || this.status === 'partial') this.status = 'pending';
  next();
});

// Quantity still to hand over. A return comes out of what was delivered first (same rule the
// return route uses for restocking); whatever is returned beyond that cancels undelivered goods.
invoiceSchema.statics.pendingQty = function(item) {
  if (item.trackStock === false) return 0;   // nothing physical to hand over
  return Math.max(0, (item.qty || 0) - Math.max(item.deliveredQty || 0, item.returnedQty || 0));
};

// Per-line delivery status: 'not_delivered' | 'partial' | 'fully_delivered'
invoiceSchema.methods.lineDeliveryStatus = function(item) {
  if (this.constructor.pendingQty(item) <= 0.0001) return 'fully_delivered';
  if ((item.deliveredQty || 0) <= 0) return 'not_delivered';
  return 'partial';
};

// Overall document delivery status, derived from all line items (proforma has no delivery concept)
invoiceSchema.methods.overallDeliveryStatus = function() {
  if (this.type !== 'invoice') return null;
  if (!this.items || !this.items.length) return 'not_delivered';
  const statuses = this.items.map(i => this.lineDeliveryStatus(i));
  if (statuses.every(s => s === 'fully_delivered')) return 'fully_delivered';
  if (statuses.every(s => s === 'not_delivered')) return 'not_delivered';
  return 'partial';
};

// Include computed fields (pendingQty, lineStatus, docDeliveryStatus) whenever this doc is sent as JSON
invoiceSchema.methods.toJSON = function() {
  const obj = this.toObject();
  if (obj.items) {
    obj.items = obj.items.map(item => ({
      ...item,
      pendingQty: this.constructor.pendingQty(item),
      returnableQty: (item.qty || 0) - (item.returnedQty || 0),
      lineDeliveryStatus: this.lineDeliveryStatus(item)
    }));
  }
  obj.overallDeliveryStatus = this.overallDeliveryStatus();
  return obj;
};

module.exports = mongoose.model('Invoice', invoiceSchema);
