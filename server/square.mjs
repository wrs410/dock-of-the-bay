// All requests are restricted to Square Sandbox. Secrets stay on the server.
export const SQUARE_API_VERSION = '2026-11-18';
export function squareError(message, status = 502) {
  return Object.assign(new Error(message), { status, safe: true });
}
export function createSquareClient({ environment = process.env.SQUARE_ENVIRONMENT || 'sandbox', accessToken = process.env.SQUARE_ACCESS_TOKEN || '', locationId = process.env.SQUARE_LOCATION_ID || '', fetchImpl = fetch } = {}) {
  const configured = environment === 'sandbox' && !!accessToken.trim() && !!locationId.trim();
  function requireConfigured() {
    if (environment !== 'sandbox') throw squareError('This integration supports Square Sandbox only. Production payments are disabled.', 409);
    if (!configured) throw squareError('Add the Square Sandbox access token and location ID to the server settings.', 409);
  }
  async function request(path, method = 'GET', body) {
    requireConfigured();
    let response;
    try {
      response = await fetchImpl('https://connect.squareupsandbox.com/v2' + path, {
        method, signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${accessToken}`, 'Square-Version': SQUARE_API_VERSION, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
    } catch { throw squareError('Square did not respond. Please retry; an existing checkout will be reused.'); }
    let result;
    try { result = await response.json(); } catch { throw squareError('Square returned an unreadable response. Please retry.'); }
    if (!response.ok || result.errors?.length) {
      // Never return raw Square responses, credentials, or card information.
      const code = result.errors?.[0]?.code;
      if (['UNAUTHORIZED','ACCESS_TOKEN_EXPIRED','ACCESS_TOKEN_REVOKED','FORBIDDEN'].includes(code) || [401,403].includes(response.status)) throw squareError('Square could not authorize the Sandbox credentials. Check the access token and location ID.');
      throw squareError(`Square could not complete the request${typeof code === 'string' && /^[A-Z_]+$/.test(code) ? ' ('+code+')' : ''}. Please check the order and retry.`);
    }
    return result;
  }
  return {
    configured, environment, locationId, requireConfigured, request,
    async connection() {
      const { locations } = await request('/locations');
      const location = locations?.find(x=>x.id===locationId);
      if (!location || location.id !== locationId || location.currency !== 'USD' || location.status !== 'ACTIVE') throw squareError('Choose an active USD location from the same Square Sandbox account.', 409);
      return { connected: true, environment: 'sandbox', location: location.name || 'Sandbox location' };
    },
    async createCheckout(order, lines, key, amount) {
      const lineItems = lines.map((x,i) => ({ uid: 'item-'+i, name: `${x.name} (${x.unit})`, quantity: String(x.quantity), base_price_money: { amount: x.price_cents, currency: 'USD' } }));
      const difference = amount - order.total_cents;
      if (difference > 0) lineItems.push({ uid: 'adjustment', name: 'Confirmed total adjustment', quantity: '1', base_price_money: {amount:difference,currency:'USD'} });
      const squareOrder = { location_id: locationId, reference_id: order.id, line_items: lineItems,
        ...(difference < 0 ? {discounts:[{uid:'adjustment',name:'Confirmed total adjustment',scope:'ORDER',type:'FIXED_AMOUNT',amount_money:{amount:-difference,currency:'USD'}}]} : {})
      };
      const result = await request('/online-checkout/payment-links','POST',{
        idempotency_key: key, order: squareOrder,
        checkout_options: { allow_tipping:false, ask_for_shipping_address:false },
        payment_note: `Dock of the Bay ${order.reference}; pickup ${order.date} at 4 Friendship Road.`
      });
      const link = result.payment_link;
      let url;
      try { url = new URL(link?.url); } catch { throw squareError('Square did not return a valid checkout link. Retry to recover it.'); }
      if (!link.id || !link.order_id || url.protocol !== 'https:' || url.hostname !== 'sandbox.square.link') throw squareError('Square returned an unexpected Sandbox checkout link.');
      return { id:link.id, orderId:link.order_id, url:link.url };
    },
    async getOrder(id) { return (await request('/orders/' + encodeURIComponent(id))).order; },
    async getPayment(id) { return (await request('/payments/' + encodeURIComponent(id))).payment; },
    async deleteCheckout(id) { return request('/online-checkout/payment-links/' + encodeURIComponent(id),'DELETE'); }
  };
}
