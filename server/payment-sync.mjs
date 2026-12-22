// Background reconciliation works on localhost without a public webhook URL.
// Completed payments stop polling; refund/cancellation actions still recheck
// Square explicitly, and configured webhooks also reconcile refund events.
export function startPaymentSync({ db, payments, enabled, intervalMs = 20000, onError = () => {} }) {
  let running = false;
  let stopped = false;
  async function runOnce() {
    if (!enabled || stopped || running) return { checked:0, failed:0, skipped:true };
    running = true;
    let checked = 0, failed = 0;
    try {
      const orders = db.prepare(`SELECT id,reference FROM orders
        WHERE square_order_id IS NOT NULL AND status IN ('confirmed','ready')
        AND payment_status IN ('unpaid','pending','review_required','partially_refunded')
        ORDER BY COALESCE(payment_sync_attempted_at,''),created_at,id LIMIT 5`).all();
      for (const order of orders) {
        if (stopped) break;
        try {
          await payments.run(order.id, async () => {
            const current = payments.get(order.id);
            if (!['confirmed','ready'].includes(current.status) || ['paid','refunded'].includes(current.payment_status)) return;
            await payments.sync(order.id);
            checked++;
          });
        } catch (error) { failed++; onError(order,error); }
      }
      return {checked,failed};
    } finally { running = false; }
  }
  const timer = enabled && intervalMs > 0 ? setInterval(()=>{void runOnce().catch(()=>{});},intervalMs).unref() : null;
  return {runOnce,stop() {stopped=true;if(timer)clearInterval(timer);} };
}
