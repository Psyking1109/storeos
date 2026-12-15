const mongoose = require('mongoose');

// One save (a bill, a payment…) sent with a one-time code: a repeat of the same save — a double click, or
// Save pressed again after "Cannot reach server" when the first one did go through — gets the first answer
// instead of being done again (middleware/saveOnce.js). Kept for a day.
const saveKeySchema = new mongoose.Schema({
  _id:       { type: String },            // the code the screen sent
  status:    { type: String, enum: ['pending', 'done'], default: 'pending' },
  method:    { type: String, default: '' },
  path:      { type: String, default: '' },
  code:      { type: Number },            // the first answer's HTTP status
  body:      { type: mongoose.Schema.Types.Mixed },
  createdAt: { type: Date, default: Date.now, expires: 86400 },
});

module.exports = mongoose.model('SaveKey', saveKeySchema);
