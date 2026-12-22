import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { paymentForPickup, migratePayments, createPaymentService } from './payments.mjs';
import { createSquareClient } from './square.mjs';
import { startPaymentSync } from './payment-sync.mjs';
import { createSmsClient, createSmsService } from './sms.mjs';
import { sampleMenu } from './sample-menu.mjs';

const root = resolve(import.meta.dirname, '..');
export function businessDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
function text(value, label, max = 120, required = true) {
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) fail(`Please enter a valid ${label}.`);
  return value.trim();
}
function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(`${value}T12:00:00Z`)) || new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) !== value) fail('Choose a valid date.');
  return value;
}
function integer(value, label, max = 1000000) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) fail(`Enter a valid ${label}.`);
  return value;
}

export function createApp({ dbPath = process.env.DB_PATH || resolve(root, 'data/store.sqlite'), adminPassword = process.env.ADMIN_PASSWORD, demo = process.env.SEED_DEMO === 'true', secureCookie = process.env.COOKIE_SECURE === 'true', square = createSquareClient(), sms = createSmsClient(), webhookKey = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY || '', webhookUrl = process.env.SQUARE_WEBHOOK_NOTIFICATION_URL || '' } = {}) {
  if (!adminPassword || adminPassword.length < 12) throw new Error('Set ADMIN_PASSWORD to at least 12 characters before starting.');
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY, date TEXT NOT NULL, name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', category TEXT NOT NULL,
      unit TEXT NOT NULL, price_cents INTEGER NOT NULL CHECK(price_cents>=0),
      quantity INTEGER NOT NULL CHECK(quantity>=0), reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved>=0 AND reserved<=quantity),
      published INTEGER NOT NULL DEFAULT 0, image TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, reference TEXT NOT NULL UNIQUE, date TEXT NOT NULL,
      customer_name TEXT NOT NULL, phone TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending', total_cents INTEGER NOT NULL,
      payment_provider TEXT NOT NULL, payment_status TEXT NOT NULL DEFAULT 'unpaid', square_payment_id TEXT,
      idempotency_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE TABLE IF NOT EXISTS order_items (
      order_id TEXT NOT NULL REFERENCES orders(id), item_id INTEGER NOT NULL REFERENCES items(id),
      name TEXT NOT NULL, unit TEXT NOT NULL, price_cents INTEGER NOT NULL, quantity INTEGER NOT NULL,
      PRIMARY KEY(order_id,item_id)
    );
    CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS items_date ON items(date);
    CREATE INDEX IF NOT EXISTS orders_date ON orders(date);
  `);
  migratePayments(db);
  const payments = createPaymentService(db,square);
  const messages = createSmsService(db,sms,payments);
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  if (demo && !db.prepare("SELECT 1 FROM metadata WHERE key='demo_seeded'").get()) transaction(() => {
    if (!db.prepare('SELECT 1 FROM items LIMIT 1').get()) {
      const insert = db.prepare('INSERT INTO items(date,name,description,category,unit,price_cents,quantity,published,image) VALUES(?,?,?,?,?,?,?,1,?)');
      for (const item of sampleMenu) insert.run(businessDate(),item.name,item.description,item.category,item.unit,item.price_cents,item.quantity,item.image);
    }
    db.prepare("INSERT INTO metadata VALUES('demo_seeded','true')").run();
  });
  const app = express();
  app.disable('x-powered-by');
  // Square sends a raw-body signed callback, not a browser form submission.
  // Register before JSON parsing so signature verification sees the exact bytes.
  app.post('/api/square/webhook', express.raw({type:'application/json',limit:'256kb'}), async (req,res,next) => {
    res.set('Cache-Control','no-store');
    if (!webhookKey || !webhookUrl || !square.configured) return res.status(503).json({message:'Square webhooks are not configured.'});
    const received = req.get('x-square-hmacsha256-signature') || '';
    const expected = createHmac('sha256',webhookKey).update(webhookUrl).update(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)).digest('base64');
    if (Buffer.byteLength(received) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(received),Buffer.from(expected))) return res.status(403).json({message:'Invalid signature.'});
    try {
      const event = JSON.parse(req.body.toString('utf8'));
      const paymentId = event.type?.startsWith('payment.') ? event.data?.object?.payment?.id : event.type?.startsWith('refund.') ? event.data?.object?.refund?.payment_id : null;
      if (typeof paymentId === 'string') {
        // Signed event data triggers a fresh API read; old events cannot roll a
        // completed or refunded payment back to an earlier state.
        const payment = await square.getPayment(paymentId);
        const order = db.prepare('SELECT id FROM orders WHERE square_order_id=?').get(payment?.order_id || '');
        if (order) await payments.run(order.id,()=>payments.sync(order.id));
      }
      res.json({ok:true});
    } catch (e) { if (e instanceof SyntaxError) return res.status(400).json({message:'Invalid event.'}); next(e); }
  });
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' });
    if (req.path.startsWith('/api')) res.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (req.get('sec-fetch-site') === 'cross-site') return res.status(403).json({ message: 'Please use the form on this website.' });
      const origin = req.get('origin');
      if (origin && new URL(origin).host !== req.get('host')) return res.status(403).json({ message: 'Please use the form on this website.' });
      if (!req.is('application/json')) return res.status(415).json({ message: 'JSON required.' });
    }
    next();
  });
  app.use(express.json({ limit: '24kb' }));
  app.use('/api', (req,res,next) => {
    if (!['GET','HEAD','OPTIONS'].includes(req.method) && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))) return res.status(400).json({message:'Invalid request.'});
    next();
  });
  const sessions = new Map();
  const attempts = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of sessions) if (value < now) sessions.delete(key);
    for (const [key, value] of attempts) if (value.expires < now) attempts.delete(key);
  }, 60000).unref();
  const limited = (req, prefix, limit) => {
    const key = `${prefix}:${req.ip}`;
    let value = attempts.get(key);
    if (!value || value.expires < Date.now()) { value = { count: 0, expires: Date.now() + 15 * 60000 }; attempts.set(key, value); }
    if (++value.count > limit) fail('Too many attempts. Please try again in 15 minutes.', 429);
  };
  const sessionToken = req => (req.get('cookie') || '').split(';').map(x => x.trim()).find(x => x.startsWith('dock_session='))?.slice(13);
  const requireAdmin = (req, res, next) => {
    if ((sessions.get(sessionToken(req)) || 0) < Date.now()) return res.status(401).json({ message: 'Please sign in again.' });
    next();
  };
  app.get('/api/health', (req, res) => { db.prepare('SELECT 1').get(); res.json({ status: 'ok' }); });
  app.get('/api/menu', (req, res) => {
    const date = day(req.query.date || businessDate());
    const today = businessDate();
    const dates = db.prepare('SELECT DISTINCT date FROM items WHERE published=1 AND date>=? ORDER BY date LIMIT 14').all(today).map(x => x.date);
    res.json({ date, today, dates, demo, location: '4 Friendship Road, Friendship, MD 20758', items: db.prepare('SELECT id,date,name,description,category,unit,price_cents,quantity-reserved AS available,image FROM items WHERE date=? AND published=1 ORDER BY id').all(date) });
  });
  app.post('/api/orders', (req, res) => {
    limited(req, 'order', 40);
    const { customer, items, idempotencyKey } = req.body;
    if (!customer || !Array.isArray(items) || !items.length || items.length > 40) fail('Add at least one item to your order.');
    const date = day(req.body.date);
    if (date < businessDate()) fail('This pickup date has passed. Please choose another date.');
    const name = text(customer.name, 'name', 100);
    const phone = text(customer.phone, 'phone number', 30);
    if (!/^\+?[\d\s().-]{7,30}$/.test(phone) || phone.replace(/\D/g, '').length < 10) fail('Please enter a phone number with at least 10 digits.');
    const notes = text(customer.notes || '', 'notes', 500, false);
    const key = text(idempotencyKey, 'request key', 80);
    if (!/^[a-zA-Z0-9-]{16,80}$/.test(key)) fail('Invalid request key. Please reload and try again.');
    const lines = items.map(x => ({ id: integer(x.id, 'item'), quantity: integer(x.quantity, 'quantity', 1000) })).sort((a,b) => a.id-b.id);
    if (lines.some(x => !x.quantity) || new Set(lines.map(x => x.id)).size !== lines.length) fail('Choose a positive quantity for each item.');
    const fingerprint = createHash('sha256').update(JSON.stringify({date,name,phone,notes,lines})).digest('hex');
    const order = transaction(() => {
      const prior = db.prepare('SELECT * FROM orders WHERE idempotency_key=?').get(key);
      if (prior) { if (prior.fingerprint !== fingerprint) fail('This request key was already used. Please reload.', 409); return prior; }
      const snapshots = lines.map(line => {
        const item = db.prepare('SELECT * FROM items WHERE id=? AND date=? AND published=1').get(line.id, date);
        if (!item || item.quantity - item.reserved < line.quantity) fail('One of your items is no longer available in that quantity. Please review your basket.', 409);
        return { ...item, ordered: line.quantity };
      });
      const id = randomBytes(16).toString('hex');
      const reference = `DB-${randomBytes(4).toString('hex').toUpperCase()}`;
      const total = snapshots.reduce((sum, x) => sum + x.price_cents * x.ordered, 0);
      if (total > 10000000) fail('Please call us to place a large order.');
      const payment = paymentForPickup();
      db.prepare('INSERT INTO orders(id,reference,date,customer_name,phone,notes,total_cents,payment_provider,idempotency_key,fingerprint) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,reference,date,name,phone,notes,total,payment.provider,key,fingerprint);
      for (const item of snapshots) {
        db.prepare('UPDATE items SET reserved=reserved+? WHERE id=?').run(item.ordered,item.id);
        db.prepare('INSERT INTO order_items VALUES(?,?,?,?,?,?)').run(id,item.id,item.name,item.unit,item.price_cents,item.ordered);
      }
      return db.prepare('SELECT * FROM orders WHERE id=?').get(id);
    });
    res.status(201).json({ reference: order.reference, status: order.status, total_cents: order.total_cents, date: order.date, payment_provider: order.payment_provider });
  });
  app.post('/api/admin/login', (req, res) => {
    limited(req, 'login', 10);
    const given = createHash('sha256').update(String(req.body.password || '')).digest();
    const expected = createHash('sha256').update(adminPassword).digest();
    if (!timingSafeEqual(given, expected)) fail('That password was not recognized.', 401);
    const token = randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + 8 * 3600000);
    res.cookie('dock_session', token, { httpOnly: true, sameSite: 'strict', secure: secureCookie, maxAge: 8 * 3600000, path: '/api/admin' });
    res.json({ ok: true });
  });
  app.use('/api/admin', requireAdmin);
  app.get('/api/admin/session', (req, res) => res.json({ ok: true, today: businessDate(), demo, square:{configured:square.configured,environment:'sandbox',webhooks:!!webhookKey && !!webhookUrl},sms:sms.settings() }));
  app.post('/api/admin/square/connection', async (req,res) => res.json(await square.connection()));
  app.post('/api/admin/sms/connection', async (req,res) => res.json(await sms.connection()));
  app.post('/api/admin/logout', (req, res) => { sessions.delete(sessionToken(req)); res.clearCookie('dock_session', { path: '/api/admin' }); res.json({ ok: true }); });
  app.get('/api/admin/items', (req, res) => res.json({ items: db.prepare('SELECT *,quantity-reserved AS available FROM items WHERE date=? ORDER BY id').all(day(req.query.date || businessDate())) }));
  const saveItem = (req, res) => {
    const x = req.body;
    const date = day(x.date);
    const name = text(x.name, 'item name', 100);
    const description = text(x.description || '', 'description', 300, false);
    const category = text(x.category, 'category', 40);
    if (!['Crabs','Seasonings','Seafood','Produce','Other'].includes(category)) fail('Choose a valid category.');
    const unit = text(x.unit, 'unit', 30);
    const price = integer(x.price_cents, 'price', 1000000);
    const quantity = integer(x.quantity, 'stock quantity', 10000);
    const published = x.published === true || x.published === 1 ? 1 : 0;
    const image = text(x.image || '', 'image', 100, false);
    if (image && !['bushel.JPG','softcrabs.jpeg','store_image.jpg','bill.jpeg','background.JPG'].includes(image)) fail('Choose a supported photo.');
    if (req.params.id) {
      const id = integer(Number(req.params.id), 'item');
      const old = db.prepare('SELECT * FROM items WHERE id=?').get(id);
      if (!old) fail('Item not found.', 404);
      if (quantity < old.reserved) fail(`There are already ${old.reserved} units held for orders. Cancel those requests before reducing stock further.`, 409);
      if (old.date !== date) fail('Copy the item to a new date instead.');
      db.prepare('UPDATE items SET name=?,description=?,category=?,unit=?,price_cents=?,quantity=?,published=?,image=? WHERE id=?').run(name,description,category,unit,price,quantity,published,image,id);
      res.json({ id });
    } else {
      const result = db.prepare('INSERT INTO items(date,name,description,category,unit,price_cents,quantity,published,image) VALUES(?,?,?,?,?,?,?,?,?)').run(date,name,description,category,unit,price,quantity,published,image);
      res.status(201).json({ id: Number(result.lastInsertRowid) });
    }
  };
  app.post('/api/admin/items', saveItem);
  app.put('/api/admin/items/:id', saveItem);
  app.post('/api/admin/copy-menu', (req, res) => {
    const from = day(req.body.from), to = day(req.body.to);
    if (from === to) fail('Choose two different dates.');
    const count = transaction(() => {
      if (db.prepare('SELECT 1 FROM items WHERE date=?').get(to)) fail('The destination already has items. Copy to an empty day.', 409);
      const rows = db.prepare('SELECT * FROM items WHERE date=?').all(from);
      if (!rows.length) fail('There are no items on the source date.');
      for (const x of rows) db.prepare('INSERT INTO items(date,name,description,category,unit,price_cents,quantity,published,image) VALUES(?,?,?,?,?,?,?,0,?)').run(to,x.name,x.description,x.category,x.unit,x.price_cents,x.quantity,x.image);
      return rows.length;
    });
    res.json({ count });
  });
  app.get('/api/admin/orders', (req, res) => {
    const rows = db.prepare('SELECT id,reference,date,customer_name,phone,notes,status,total_cents,payment_provider,payment_status,created_at,square_checkout_url,payment_total_cents,payment_checked_at,square_checkout_key IS NOT NULL AS square_checkout_started FROM orders WHERE date=? ORDER BY created_at DESC').all(day(req.query.date || businessDate()));
    res.json({ orders: rows.map(x => ({ ...x, items: db.prepare('SELECT name,unit,price_cents,quantity FROM order_items WHERE order_id=?').all(x.id),sms:db.prepare('SELECT status,last_error,updated_at FROM sms_deliveries WHERE order_id=?').get(x.id) || null })) });
  });
  app.post('/api/admin/orders/:id/confirm-and-text', async(req,res)=>payments.run(req.params.id,async()=>{
    sms.requireConfigured();square.requireConfigured();
    const amount=integer(req.body.total_cents,'payment total',10000000);
    if(amount<1)fail('Enter a positive payment total.');
    const order=payments.get(req.params.id);
    if(!['pending','confirmed','ready'].includes(order.status))fail('This request cannot be confirmed for payment.',409);
    if(order.status==='pending')db.prepare("UPDATE orders SET status='confirmed' WHERE id=? AND status='pending'").run(order.id);
    await payments.createCheckout(order.id,amount);
    const delivery=await messages.send(order.id);
    res.json({sms:delivery});
  }));
  app.post('/api/admin/orders/:id/sms-status',async(req,res)=>res.json({sms:await payments.run(req.params.id,()=>messages.refresh(req.params.id))}));
  app.post('/api/admin/orders/:id/payment-link', async (req,res) => {
    const order = await payments.run(req.params.id,()=>payments.createCheckout(req.params.id,integer(req.body.total_cents,'payment total',10000000)));
    res.json({url:order.square_checkout_url,total_cents:order.payment_total_cents,environment:'sandbox'});
  });
  app.post('/api/admin/orders/:id/payment-status', async (req,res) => {
    const {order} = await payments.run(req.params.id,()=>payments.sync(req.params.id));
    res.json({payment_status:order.payment_status,checked_at:order.payment_checked_at});
  });
  app.patch('/api/admin/orders/:id', async (req, res) => payments.run(req.params.id, async () => {
    const next = req.body.status;
    const transitions = { pending: ['confirmed','cancelled'], confirmed: ['ready','cancelled'], ready: ['picked_up','cancelled'], picked_up: [], cancelled: [] };
    const current = payments.get(req.params.id);
    if (!transitions[current.status].includes(next)) fail('That order can no longer be changed to this status.',409);
    if (next === 'cancelled') await payments.closeCheckout(current.id);
    if (next === 'picked_up' && current.square_checkout_key) {
      const {order} = await payments.sync(current.id);
      if (order.payment_status !== 'paid') fail('Check that the Square payment is completed before marking this order picked up.',409);
    }
    transaction(() => {
      const old = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
      if (!old) fail('Order not found.', 404);
      if (!transitions[old.status].includes(next)) fail('That order can no longer be changed to this status.', 409);
      if (next === 'cancelled') for (const line of db.prepare('SELECT * FROM order_items WHERE order_id=?').all(old.id)) db.prepare('UPDATE items SET reserved=reserved-? WHERE id=?').run(line.quantity,line.item_id);
      db.prepare('UPDATE orders SET status=? WHERE id=?').run(next,old.id);
    });
    res.json({ ok: true });
  }));
  app.use('/api', (req,res) => res.status(404).json({ message: 'Not found.' }));
  app.use('/media', express.static(resolve(root, 'media')));
  // Keep the original site available for comparison, without exposing the repo.
  for (const page of ['index','prices','location','pictures','contact']) app.get(`/legacy/${page}.html`, (req,res) => res.sendFile(resolve(root, `${page}.html`)));
  app.use('/legacy/css', express.static(resolve(root, 'css')));
  app.use('/legacy/media', express.static(resolve(root, 'media')));
  app.use(express.static(resolve(root, 'dist/storefront/browser')));
  app.get(['/', '/order', '/location', '/pictures', '/admin'], (req,res) => res.sendFile(resolve(root, 'dist/storefront/browser/index.html')));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status || 500;
    if (status >= 500 && !err.safe) console.error(err);
    res.status(status).json({ message: status >= 500 && !err.safe ? 'Something went wrong. Please try again or call 410-991-5331.' : err.type === 'entity.parse.failed' ? 'Invalid request.' : err.message });
  });
  const paymentSync = startPaymentSync({db,payments,enabled:square.configured,onError:order=>console.warn('Square payment check will retry for '+order.reference)});
  const smsTimer=sms.configured?setInterval(()=>{void messages.refreshPending().catch(()=>{});},20000).unref():null;
  return { app, db, paymentSync, close: () => { if(smsTimer)clearInterval(smsTimer);paymentSync.stop(); clearInterval(timer); db.close(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { app } = createApp();
  app.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => console.log(`Dock of the Bay: http://localhost:${process.env.PORT || 3000}`));
}
