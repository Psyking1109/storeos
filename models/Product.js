const mongoose = require('mongoose');

const locationStockSchema = new mongoose.Schema({
  location:     { type: mongoose.Schema.Types.ObjectId, ref: 'StoreLocation', required: true },
  locationName: { type: String, default: '' },
  stock:        { type: Number, default: 0 },  // stock in BASE units (bags)
  looseStock:   { type: Number, default: 0 },  // stock in LOOSE units (kg)
}, { _id: false });

const productSchema = new mongoose.Schema({
  name:             { type: String, required: true, trim: true },
  sku:              { type: String, unique: true, sparse: true, trim: true },
  archivedSku:      { type: String, default: '' },   // SKU it had when deleted (the SKU itself is freed for reuse)
  category:         { type: String, default: 'General', trim: true },
  brand:            { type: String, default: '', trim: true },   // optional
  unit:             { type: String, default: 'pcs' },       // base unit e.g. "bag"

  // Loose selling config
  allowLoose:       { type: Boolean, default: false },
  looseUnit:        { type: String, default: '' },          // e.g. "kg"
  looseConversion:  { type: Number, default: 1 },           // loose units per base unit (e.g. 25 kg/bag)

  // Prices
  costPrice:        { type: Number, default: 0 },
  // The last purchase's cost with the taxes that are claimed back (VAT…): for pricing with tax. Not used in the books
  costInclTax:      { type: Number },
  sellingPrice:     { type: Number, default: 0 },
  priceInclTax:     { type: Boolean },                       // the selling price includes tax (asked on the product form; for the margin)           // price per BASE unit
  looseSellingPrice:{ type: Number, default: 0 },           // price per LOOSE unit

  // Stock in BASE units + loose remainder
  stock:            { type: Number, default: 0 },           // e.g. 20 bags
  looseStock:       { type: Number, default: 0 },           // e.g. 5 kg loose (partial bag)
  locationStock:    [locationStockSchema],
  minStock:         { type: Number, default: 0 },
  defaultTaxCodes:  [{ type: String }],
  description:      { type: String, default: '' },
  active:           { type: Boolean, default: true },
  // false = services, labour, delivery etc.: stock is never counted, moved or warned about.
  // Raw queries/aggregates don't apply defaults — always filter with trackStock: { $ne: false }.
  trackStock:       { type: Boolean, default: true }
}, { timestamps: true });

productSchema.index({ name: 1 });
productSchema.index({ category: 1, active: 1 });
productSchema.index({ brand: 1 });

// Whole units + loose remainder, with the loose part always below one whole unit
// (2 bags + 30 kg at 25 kg/bag → 3 bags + 5 kg; 2 bags − 3 kg → 1 bag + 22 kg)
productSchema.statics.splitLoose = function(stock, looseStock, conversion) {
  const r3 = n => Math.round(n * 1000) / 1000;
  let bags = Number(stock) || 0, loose = Number(looseStock) || 0;
  const conv = Number(conversion) || 0;
  if (!(conv > 0)) return { stock: r3(bags), looseStock: r3(loose) };
  const carry = Math.floor((loose + 1e-9) / conv);   // negative loose borrows whole units
  bags += carry; loose = r3(loose - carry * conv);
  if (loose < 0) { bags -= 1; loose = r3(loose + conv); }      // float edges
  if (loose >= conv) { bags += 1; loose = r3(loose - conv); }
  return { stock: r3(bags) || 0, looseStock: loose || 0 };   // (|| 0 drops a -0)
};

// Calculate looseSellingPrice if not set
productSchema.pre('save', function(next) {
  if (this.allowLoose && this.looseConversion > 0 && !this.looseSellingPrice && this.sellingPrice) {
    this.looseSellingPrice = this.sellingPrice / this.looseConversion;
  }
  next();
});

module.exports = mongoose.model('Product', productSchema);
