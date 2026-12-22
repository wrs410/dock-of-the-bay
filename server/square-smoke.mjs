// Explicit opt-in integration check against the real Square Sandbox service.
// Local inventory lives in a temporary database; no real cards or customers.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSquareClient } from './square.mjs';
import { createApp, businessDate } from './index.mjs';

const square=createSquareClient();
square.requireConfigured();
await square.connection();
console.log('Square Sandbox credentials and USD location verified.');
const directory=mkdtempSync(join(tmpdir(),'dock-square-smoke-'));
const instance=createApp({dbPath:join(directory,'store.sqlite'),adminPassword:'smoke-test-only-password',demo:false,square});
const server=instance.app.listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
const base=`http://127.0.0.1:${server.address().port}/api`;
let cookie='';
async function request(path,method='GET',body) {
  const response=await fetch(base+path,{method,headers:{cookie,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const result=await response.json();
  if(!response.ok) throw new Error(result.message || 'Integration request failed.');
  return result;
}
try {
  const login=await fetch(base+'/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'smoke-test-only-password'})});
  cookie=login.headers.get('set-cookie').split(';')[0];
  const date=businessDate();
  const item=await request('/admin/items','POST',{date,name:'Sandbox integration test item',category:'Other',unit:'each',price_cents:100,quantity:2,published:true,image:''});
  await request('/orders','POST',{date,customer:{name:'Sandbox test',phone:'2025550100'},items:[{id:item.id,quantity:1}],idempotencyKey:randomUUID()});
  const order=(await request('/admin/orders')).orders[0];
  const path='/admin/orders/'+order.id;
  await request(path,'PATCH',{status:'confirmed'});
  const checkout=await request(path+'/payment-link','POST',{total_cents:100});
  const retry=await request(path+'/payment-link','POST',{total_cents:100});
  assert.equal(checkout.url,retry.url);
  console.log('Hosted Sandbox checkout created; retry reused the same link.');
  const saved=instance.db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
  // Hosted checkout normally opens its draft when the buyer pays. This API-only
  // test explicitly opens the test order before using Square's test nonce.
  const remoteOrder=await square.getOrder(saved.square_order_id);
  if (remoteOrder.state === 'DRAFT') await square.request('/orders/'+encodeURIComponent(saved.square_order_id),'PUT',{
    idempotency_key:randomUUID(),order:{location_id:square.locationId,version:remoteOrder.version,state:'OPEN'}
  });
  const {payment}=await square.request('/payments','POST',{source_id:'cnon:card-nonce-ok',idempotency_key:randomUUID(),amount_money:{amount:100,currency:'USD'},order_id:saved.square_order_id,location_id:square.locationId});
  assert.equal(payment.status,'COMPLETED');
  console.log('Simulated $1 payment completed; waiting for the automatic background check.');
  const deadline=Date.now()+45000;
  let paymentStatus='unpaid';
  while(Date.now()<deadline) {
    paymentStatus=(await request('/admin/orders')).orders.find(x=>x.id===order.id)?.payment_status;
    if(paymentStatus==='paid')break;
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  assert.equal(paymentStatus,'paid','The background worker should verify payment without a manual check.');
  console.log('Local order updated to paid automatically without a manual payment check.');
  const {refund}=await square.request('/refunds','POST',{idempotency_key:randomUUID(),payment_id:payment.id,amount_money:{amount:100,currency:'USD'},reason:'Sandbox integration test cleanup'});
  assert.ok(['PENDING','COMPLETED'].includes(refund.status));
  console.log('Sandbox refund requested. Test payment and refund remain visible in the Square test account.');
  console.log('Square Sandbox integration check passed. No real payment was taken.');
} finally {
  await new Promise(resolve=>server.close(resolve));instance.close();rmSync(directory,{recursive:true,force:true});
}
