const MONTH_ABBR = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];

// Builds YYMMM_QQQQ_XXXXX per IRD Gazette Extraordinary No. 2463/05 (17 Nov 2025)
// - date determines YY/MMM and MUST be the invoice's issue date, not the creation timestamp (backdating support)
// - branchCode is the free-text QQQQ segment set by the user in Invoice Settings
// - serial is the already-formatted, zero-padded running number (caller decides padding)
function buildIrdNumber(date, branchCode, serial) {
  const d = date ? new Date(date) : new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mmm = MONTH_ABBR[d.getMonth()];
  const qqqq = (branchCode || '').toUpperCase().replace(/\s+/g, '');
  return `${yy}${mmm}_${qqqq}_${serial}`;
}

// The IRD number for a serial: YYMMM_QQQQ_XXXXX with the branch code from Invoice Settings (or the one
// given), the serial zero-padded to 5 digits (a serial past 99999 simply has more digits)
function formatIrd(settings, date, serial, branchCode) {
  return buildIrdNumber(date, branchCode !== undefined ? branchCode : settings.irdBranchCode, String(serial).padStart(5, '0'));
}

module.exports = { buildIrdNumber, formatIrd, MONTH_ABBR };
