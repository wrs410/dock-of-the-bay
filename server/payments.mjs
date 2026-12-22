import { randomUUID } from 'node:crypto';
import { squareError } from './square.mjs';

export function paymentForPickup() {
  return { provider: 'pay_at_pickup', status: 'unpaid', squarePaymentId: null };
}

export function migratePayments(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(orders)').all().map(x=>x.name));
  for (const [name,type] of Object.entries({square_order_id:'TEXT',square_payment_link_id:'TEXT',square_checkout_url:'TEXT',square_checkout_key:'TEXT',payment_total_cents:'INTEGER',payment_checked_at:'TEXT',payment_sync_attempted_at:'TEXT'})) {
    if (!columns.has(name)) db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${type}`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS orders_square_id ON orders(square_order_id)');
}

export function createPaymentService(db, square) {
  const locks = new Map();
  const get = id => {
    const order = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
    if (!order) throw squareError('Order not found.',404);
    return order;
  };
  async function run(id, fn) {
    const prior = locks.get(id) || Promise.resolve();
    const current = prior.catch(()=>{}).then(fn);
    locks.set(id,current);
    try { return await current; } finally { if (locks.get(id) === current) locks.delete(id); }
  }
  async function ensureCheckout(id, amount) {
    square.requireConfigured();
    let order = get(id);
    if (order.square_checkout_url) return order;
    if (!order.square_checkout_key) {
      db.prepare('UPDATE orders SET square_checkout_key=?,payment_total_cents=?,payment_provider=? WHERE id=?').run(randomUUID(),amount,'square_sandbox',id);
      order = get(id);
    }
    // Persist the key and amount before contacting Square. A lost response or
    // restart can be retried without producing a second checkout.
    const lines = db.prepare('SELECT * FROM order_items WHERE order_id=? ORDER BY item_id').all(id);
    const link = await square.createCheckout(order,lines,order.square_checkout_key,order.payment_total_cents);
    db.prepare('UPDATE orders SET square_order_id=?,square_payment_link_id=?,square_checkout_url=? WHERE id=?').run(link.orderId,link.id,link.url,id);
    return get(id);
  }
  async function sync(id) {
    const order = get(id);
    if (!order.square_order_id) return { order, squareOrder:null };
    db.prepare('UPDATE orders SET payment_sync_attempted_at=? WHERE id=?').run(new Date().toISOString(),id);
    const squareOrder = await square.getOrder(order.square_order_id);
    if (!squareOrder || squareOrder.id !== order.square_order_id || squareOrder.location_id !== square.locationId || squareOrder.total_money?.currency !== 'USD' || squareOrder.total_money.amount !== order.payment_total_cents) throw squareError('Square order details do not match the saved checkout. Stock has been kept on hold.',409);
    const paymentIds = [...new Set([...(squareOrder.tenders || []).map(x=>x.payment_id || x.id),order.square_payment_id].filter(Boolean))];
    if (paymentIds.length > 10) throw squareError('This order needs a manual payment review.',409);
    let completed = 0, refunded = 0, pending = false, invalid = false;
    for (const paymentId of paymentIds) {
      const payment = await square.getPayment(paymentId);
      if (!payment || payment.order_id !== order.square_order_id || payment.location_id !== square.locationId || payment.amount_money?.currency !== 'USD' || !Number.isSafeInteger(payment.amount_money.amount) || payment.amount_money.amount < 0) { invalid = true; continue; }
      if (payment.status === 'COMPLETED') {
        completed += payment.amount_money.amount;
        const refund = payment.refunded_money;
        if (refund && (refund.currency !== 'USD' || !Number.isSafeInteger(refund.amount) || refund.amount < 0 || refund.amount > payment.amount_money.amount)) invalid = true;
        else refunded += refund?.amount || 0;
      } else if (['PENDING','APPROVED'].includes(payment.status)) pending = true;
    }
    let status = 'unpaid';
    if (invalid || completed > order.payment_total_cents || (squareOrder.state === 'COMPLETED' && !completed)) status = 'review_required';
    else if (completed && refunded === completed && !pending) status = 'refunded';
    else if (refunded) status = 'partially_refunded';
    else if (pending) status = 'pending';
    else if (completed === order.payment_total_cents) status = 'paid';
    else if (completed) status = 'pending';
    db.prepare('UPDATE orders SET payment_status=?,square_payment_id=?,payment_checked_at=? WHERE id=?').run(status,paymentIds[0] || null,new Date().toISOString(),id);
    return { order:get(id), squareOrder };
  }
  async function closeCheckout(id) {
    let order = get(id);
    if (!order.square_checkout_key) return;
    // Recover an uncertain creation before cancelling, so no live link is lost.
    if (!order.square_order_id) order = await ensureCheckout(id,order.payment_total_cents);
    let result = await sync(id);
    if (!['unpaid','refunded'].includes(result.order.payment_status)) throw squareError('Payment is paid, pending, or needs review. Refund it in Square and check its status before cancelling.',409);
    if (result.squareOrder.state !== 'CANCELED' && result.order.payment_status !== 'refunded') {
      await square.deleteCheckout(order.square_payment_link_id);
      result = await sync(id);
    }
    // A deletion alone is not proof of cancellation: the buyer might have paid
    // at the same time. Reconcile before permitting stock to be released.
    if (!['unpaid','refunded'].includes(result.order.payment_status) || (result.squareOrder.state !== 'CANCELED' && result.order.payment_status !== 'refunded')) throw squareError('Square has not confirmed the checkout is cancelled. Stock is still held; check the payment and retry.',409);
    db.prepare('UPDATE orders SET square_checkout_url=NULL WHERE id=?').run(id);
  }
  return { get, run, sync, closeCheckout,
    async createCheckout(id, amount) {
      const order = get(id);
      if (!['confirmed','ready'].includes(order.status)) throw squareError('Confirm this pickup request before creating a payment link.',409);
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > 10000000) throw squareError('Enter a payment total between $0.01 and $100,000.',400);
      if (order.payment_total_cents !== null && amount !== order.payment_total_cents) throw squareError('The checkout total is already fixed. Use the saved total when retrying.',409);
      if (['paid','partially_refunded','refunded','review_required'].includes(order.payment_status)) throw squareError('This order already has a payment or needs payment review.',409);
      return ensureCheckout(id,amount);
    }
  };
}
