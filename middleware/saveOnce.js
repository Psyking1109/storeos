// Stop repeat saves. The screen sends a one-time code with each save (header Idempotency-Key):
//   first time      the save runs; a good answer is kept with the code
//   same code again the kept answer is sent back (header Idempotent-Replay: true) and nothing is saved again
//   while the first is still running   refused (409): "already being saved"
// A save that failed (4xx / 5xx) drops its code, so pressing Save again tries again. Requests without a code
// are not affected. Sign-in and sign-out are never kept.
const SaveKey = require('../models/SaveKey');

const STUCK_MS = 2 * 60 * 1000;   // a first try that never answered (server restarted): let it run again
const MAX_BODY = 512 * 1024;       // big answers are not kept, only that it was done

function saveOnce(req, res, next) {
  const key = String(req.get('Idempotency-Key') || '').trim();
  if (!key || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || /^\/api\/auth(\/|$)/.test(req.originalUrl)) return next();
  if (key.length > 200) return res.status(400).json({ error: 'Invalid save code' });
  (async () => {
    try {
      await SaveKey.create({ _id: key, method: req.method, path: req.originalUrl.split('?')[0] });
    } catch (e) {
      if (e && e.code !== 11000) throw e;
      const k = await SaveKey.findById(key).lean();
      if (k && k.status === 'done') {
        res.set('Idempotent-Replay', 'true');
        return res.status(k.code || 200).json(k.body === undefined || k.body === null ? { ok: true, replayed: true } : k.body);
      }
      if (k && Date.now() - new Date(k.createdAt).getTime() < STUCK_MS)
        return res.status(409).json({ error: 'This is already being saved. Wait a moment, then check before saving again.' });
      // the first try never answered: run again under the same code
      await SaveKey.updateOne({ _id: key }, { $set: { status: 'pending', createdAt: new Date() } }, { upsert: true });
    }
    // keep the result before the answer goes out, so a repeat right after it already finds it
    let kept = false;
    const keep = async (code, body) => {
      kept = true;
      const ok = code >= 200 && code < 300;
      try {
        if (!ok) await SaveKey.deleteOne({ _id: key });
        else {
          let b = null;
          if (body !== undefined) { const s = JSON.stringify(body); b = s && s.length <= MAX_BODY ? JSON.parse(s) : null; }
          await SaveKey.updateOne({ _id: key }, { $set: { status: 'done', code, body: b } });
        }
      } catch (err) { console.error('Save code:', err.message); }
    };
    const json = res.json.bind(res);
    res.json = body => { keep(res.statusCode, body).then(() => json(body)); return res; };
    res.on('finish', () => { if (!kept) keep(res.statusCode); });   // answers that weren't JSON
    next();
  })().catch(err => res.status(500).json({ error: err.message }));
}

module.exports = saveOnce;
