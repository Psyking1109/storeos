const jwt  = require('jsonwebtoken');
const User = require('../models/User');

const JWT_SECRET = process.env.JWT_SECRET || 'storeos-secret-change-in-production';

// Default permissions per role — used as fallback for users with no permissions set
const ROLE_PRESETS = {
  admin: {
    dashboard:true,invoices:true,proformas:true,undelivered:true,customers:true,purchases:true,suppliers:true,
    inventory:true,categories:true,cashAccounts:true,expenses:true,banking:true,cheques:true,creditNotes:true,
    ledger:true,chartOfAccounts:true,trialBalance:true,dailyReport:true,
    taxReport:true,taxAccounts:true,monthlyTax:true,invoiceSettings:true,locations:true,
    taxRates:true,userManagement:true,companySettings:true,canDeleteRecords:true,canEditPastEntries:true,editOpeningBalances:true,
    editInvoices:true,deleteInvoices:true,undoPayments:true,deleteMasterData:true
  },
  manager: {
    dashboard:true,invoices:true,proformas:true,undelivered:true,customers:true,purchases:true,suppliers:true,
    inventory:true,categories:true,cashAccounts:true,expenses:true,banking:true,cheques:true,creditNotes:true,
    ledger:true,chartOfAccounts:true,trialBalance:true,dailyReport:true,
    taxReport:true,taxAccounts:true,monthlyTax:true,invoiceSettings:true,locations:true,
    taxRates:true,userManagement:false,companySettings:false,canDeleteRecords:false,canEditPastEntries:false,editOpeningBalances:false,
    editInvoices:false,deleteInvoices:false,undoPayments:false,deleteMasterData:false
  },
  cashier: {
    dashboard:true,invoices:true,proformas:true,undelivered:true,customers:true,purchases:false,suppliers:false,
    inventory:true,categories:true,cashAccounts:true,expenses:true,banking:false,cheques:false,creditNotes:true,
    ledger:false,chartOfAccounts:false,trialBalance:false,dailyReport:false,
    taxReport:false,taxAccounts:false,monthlyTax:false,invoiceSettings:false,locations:false,
    taxRates:false,userManagement:false,companySettings:false,canDeleteRecords:false,canEditPastEntries:false,editOpeningBalances:false,
    editInvoices:false,deleteInvoices:false,undoPayments:false,deleteMasterData:false
  },
  viewer: {
    dashboard:true,invoices:false,proformas:false,undelivered:false,customers:false,purchases:false,suppliers:false,
    inventory:true,categories:true,cashAccounts:false,expenses:false,banking:false,cheques:false,creditNotes:false,
    ledger:false,chartOfAccounts:false,trialBalance:false,dailyReport:false,
    taxReport:false,taxAccounts:false,monthlyTax:false,invoiceSettings:false,locations:false,
    taxRates:false,userManagement:false,companySettings:false,canDeleteRecords:false,canEditPastEntries:false,editOpeningBalances:false,
    editInvoices:false,deleteInvoices:false,undoPayments:false,deleteMasterData:false
  }
};

// Returns true if the user's permissions object has at least one key explicitly set
function hasCustomPermissions(perms) {
  if (!perms) return false;
  const obj = perms.toObject ? perms.toObject() : perms;
  return Object.values(obj).some(v => v !== undefined && v !== null);
}

// The signed-in user, kept for a few seconds so a busy screen doesn't ask the database on every
// request. Any change to a user (save / delete, see models/User.js) clears it at once.
const USER_TTL = 20000;
const userCache = new Map();
async function cachedUser(id) {
  const hit = userCache.get(String(id));
  if (hit && Date.now() - hit.at < USER_TTL) return hit.user;
  const user = await User.findById(id).select('-password');
  if (user) userCache.set(String(id), { user, at: Date.now() }); else userCache.delete(String(id));
  return user;
}
User.clearAuthCache = () => userCache.clear();

// Verify token and attach user to request
async function requireAuth(req, res, next) {
  if (req.user) return next();   // already checked earlier on this request (server.js and the route both guard)
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  try {
    const token = header.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await cachedUser(decoded.id);
    if (!user || !user.active) return res.status(401).json({ error: 'Invalid or expired session' });
    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// Role-based guard factory (kept for backward compatibility)
function requireRole(...roles) {
  const allowed = roles.flat();
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    if (!allowed.includes(req.user.role)) {
      return res.status(403).json({ error: `Access denied. Required role: ${allowed.join(' or ')}` });
    }
    next();
  };
}

// What a user can actually use: admins everything; others their own switches (Users screen),
// or their role's preset if none were ever set. The screen uses the same object (GET /auth/me).
// Switches added later start out the same as the switch that used to cover them, so users saved
// before then keep exactly the access they had (Company used to be admin only).
const INHERIT = { proformas: 'invoices', creditNotes: 'invoices', undelivered: 'invoices', categories: 'inventory', taxAccounts: 'taxReport', editOpeningBalances: 'canEditPastEntries',
  editInvoices: 'canEditPastEntries', deleteInvoices: 'canDeleteRecords', undoPayments: 'canDeleteRecords', deleteMasterData: 'canDeleteRecords' };
function effectivePermissions(user) {
  if (!user) return {};
  if (user.role === 'admin') return { ...ROLE_PRESETS.admin };
  const perms = user.permissions;
  const own = hasCustomPermissions(perms) ? (perms.toObject ? perms.toObject() : perms) : (ROLE_PRESETS[user.role] || ROLE_PRESETS.viewer);
  const out = {};
  for (const k of Object.keys(ROLE_PRESETS.admin)) {
    const v = (own[k] === undefined || own[k] === null) && INHERIT[k] ? own[INHERIT[k]] : own[k];
    out[k] = v === true;
  }
  return out;
}

// Permission guard: passes if the user has ANY of the given permissions
function requirePermission(...keys) {
  const need = keys.flat();
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    const eff = effectivePermissions(req.user);
    if (need.some(k => eff[k] === true)) return next();
    return res.status(403).json({ error: 'You don\'t have access to this. Ask an admin to turn it on in Users.' });
  };
}
// Lists other screens need (customers, products, cash accounts…) stay readable; changes need the permission
function permissionForChanges(...keys) {
  const guard = requirePermission(...keys);
  return (req, res, next) => (req.method === 'GET' ? next() : guard(req, res, next));
}

// For checks inside a route (e.g. only when an opening balance actually changes)
const hasPermission = (req, key) => effectivePermissions(req.user)[key] === true;
const NO_ACCESS = { canDeleteRecords: 'You don\'t have permission to delete records. Ask an admin to turn on "Delete entries" in Users.',
  canEditPastEntries: 'You don\'t have permission to edit past entries. Ask an admin to turn on "Edit past entries" in Users.',
  editOpeningBalances: 'You don\'t have permission to change opening balances. Ask an admin to turn on "Edit opening balances" in Users.',
  editInvoices: 'You don\'t have permission to edit bills. Ask an admin to turn on "Edit bills" in Users.',
  deleteInvoices: 'You don\'t have permission to delete bills. Ask an admin to turn on "Delete bills" in Users.',
  undoPayments: 'You don\'t have permission to undo payments. Ask an admin to turn on "Undo payments & receipts" in Users.',
  deleteMasterData: 'You don\'t have permission to delete this. Ask an admin to turn on "Delete customers, suppliers, products & accounts" in Users.' };
// Route guard for one of the switches above, with its own message
const requireSwitch = key => (req, res, next) => hasPermission(req, key) ? next() : res.status(403).json({ error: noAccess(key) });
const noAccess = key => NO_ACCESS[key] || 'You don\'t have access to this.';

module.exports = { hasPermission, noAccess, requireSwitch, requireAuth, requireRole, requirePermission, permissionForChanges, effectivePermissions, JWT_SECRET, ROLE_PRESETS };
