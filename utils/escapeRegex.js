// Match typed text literally inside a Mongo $regex ("Paint (5L)", "PVC 1/2+")
module.exports = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
