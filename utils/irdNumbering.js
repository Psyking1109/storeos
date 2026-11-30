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

// The IRD number as set in Invoice Settings: year and month joined (26NOV, as in the Gazette example) or
// separated (26_NOV), and the serial padded to 5 digits (00001) or 4 (0001). A serial longer than that
// simply has more digits.
function formatIrd(settings, date, serial, branchCode) {
  const d = date ? new Date(date) : new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mmm = MONTH_ABBR[d.getMonth()];
  const qqqq = String(branchCode !== undefined ? branchCode : settings.irdBranchCode || '').toUpperCase().replace(/\s+/g, '');
  const sep = settings.irdMonthStyle === 'separated' ? '_' : '';
  const digits = Number(settings.irdSerialDigits) === 4 ? 4 : 5;
  return `${yy}${sep}${mmm}_${qqqq}_${String(serial).padStart(digits, '0')}`;
}

module.exports = { buildIrdNumber, formatIrd, MONTH_ABBR };
