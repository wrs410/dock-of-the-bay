import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createApp, businessDate } from './index.mjs';
import { createSquareClient } from './square.mjs';
import { createPaymentService } from './payments.mjs';

function fakeSquare() {
  const state = { creates:0, deletes:0, reads:0, lostCreate:false, lostDelete:false, race:false, keys:new Map(), order:null, payment:null };
  const square = {
    configured:true, environment:'sandbox', locationId:'sandbox-location',
    requireConfigured() {},
    async connection() { return {connected:true,environment:'sandbox',location:'Test stand'}; },
    async createCheckout(order,lines,key,amount) {
      if (!state.keys.has(key)) {
        state.creates++;
        state.keys.set(key,{id:'link-'+state.creates,orderId:'sq-order-'+state.creates,url:'https://sandbox.square.link/u/test-'+state.creates});
        state.order={id:'sq-order-'+state.creates,location_id:'sandbox-location',state:'OPEN',total_money:{amount,currency:'USD'},tenders:[]};
      }
      if (state.lostCreate) { state.lostCreate=false; throw Object.assign(new Error('Square did not respond.'),{status:502,safe:true}); }
      return state.keys.get(key);
    },
    async getOrder() { state.reads++; return structuredClone(state.order); },
    async getPayment() { return structuredClone(state.payment); },
    async deleteCheckout(id) {
      state.deletes++;
      if (state.race) { pay(); return {id}; }
      state.order.state='CANCELED';
      if (state.lostDelete) { state.lostDelete=false; throw Object.assign(new Error('Square did not respond.'),{status:502,safe:true}); }
      return {id,cancelled_order_id:state.order.id};
    }
  };
  function pay(status='COMPLETED', amount=state.order.total_money.amount) {
    state.order.state = status === 'COMPLETED' ? 'COMPLETED' : 'OPEN';
    state.order.tenders=[{payment_id:'test-payment'}];
    state.payment={id:'test-payment',order_id:state.order.id,location_id:'sandbox-location',status,amount_money:{amount,currency:'USD'}};
  }
  return {square,state,pay};
}
async function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'dock-square-test-'));
  const dbPath=join(directory,'store.sqlite');
  const mock=fakeSquare();
  const webhookKey='local-test-signature-key';
  const webhookUrl='https://test.invalid/api/square/webhook';
  const instance=createApp({dbPath,adminPassword:'local-test-password',demo:false,square:mock.square,webhookKey,webhookUrl});
  const server=instance.app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  const base=`http://127.0.0.1:${server.address().port}`;
  let cookie='';
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));instance.close();rmSync(directory,{recursive:true,force:true});});
  async function request(path,method='GET',body,auth=true,headers={}) {
    const response=await fetch(base+'/api'+path,{method,headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...(auth?{cookie}:{}),...headers},...(body===undefined?{}:{body:typeof body==='string'?body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json()};
  }
  const login=await fetch(base+'/api/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'local-test-password'})});
  cookie=login.headers.get('set-cookie').split(';')[0];
  const date=businessDate();
  const item=await request('/admin/items','POST',{date,name:'Test crabs',category:'Crabs',description:'',unit:'dozen',price_cents:4500,quantity:3,published:true,image:''});
  await request('/orders','POST',{date,customer:{name:'Test only',phone:'4105550100'},items:[{id:item.body.id,quantity:1}],idempotencyKey:randomUUID()});
  const order=(await request('/admin/orders')).body.orders[0];
  const path='/admin/orders/'+order.id;
  const confirm=()=>request(path,'PATCH',{status:'confirmed'});
  const checkout=(amount=4500)=>request(path+'/payment-link','POST',{total_cents:amount});
  const check=()=>request(path+'/payment-status','POST',{});
  const cancel=()=>request(path,'PATCH',{status:'cancelled'});
  const saved=()=>instance.db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
  const available=()=>instance.db.prepare('SELECT quantity-reserved AS n FROM items WHERE id=?').get(item.body.id).n;
  return {...mock,request,instance,dbPath,order,path,confirm,checkout,check,cancel,saved,available,webhookKey,webhookUrl};
}

test('payment actions require admin sign-in and confirmation',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request(f.path+'/payment-link','POST',{total_cents:4500},false)).status,401);
  assert.equal((await f.checkout()).status,409); assert.equal(f.state.creates,0);
  await f.confirm();
  assert.equal((await f.checkout()).status,200);
});
test('concurrent checkout requests reuse one persisted key and fixed total',async t=>{
  const f=await fixture(t);await f.confirm();
  const result=await Promise.all([f.checkout(),f.checkout()]);
  assert.deepEqual(result.map(x=>x.status),[200,200]);
  assert.equal(result[0].body.url,result[1].body.url); assert.equal(f.state.creates,1);
  assert.equal((await f.checkout(4600)).status,409);
  const visible=(await f.request('/admin/orders')).body.orders[0];
  assert.equal('square_checkout_key' in visible,false);
});
test('a lost create response is recovered from the database after service restart',async t=>{
  const f=await fixture(t);await f.confirm();f.state.lostCreate=true;
  assert.equal((await f.checkout()).status,502);
  const key=f.saved().square_checkout_key;
  const reopened=new DatabaseSync(f.dbPath);
  const service=createPaymentService(reopened,f.square);
  try {await service.run(f.order.id,()=>service.createCheckout(f.order.id,4500));}finally{reopened.close();}
  assert.equal(f.state.creates,1); assert.equal(f.saved().square_checkout_key,key);
  assert.ok(f.saved().square_checkout_url);
});
test('payment checks verify completion, location, currency, and agreed amount',async t=>{
  const f=await fixture(t);await f.confirm();await f.checkout(4600);
  f.pay('APPROVED');await f.check();assert.equal(f.saved().payment_status,'pending');
  f.pay();await f.check();assert.equal(f.saved().payment_status,'paid');
  f.state.payment.location_id='another-location';await f.check();assert.equal(f.saved().payment_status,'review_required');
  f.state.payment.location_id='sandbox-location';f.state.payment.amount_money.currency='CAD';await f.check();assert.equal(f.saved().payment_status,'review_required');
  f.state.payment.amount_money.currency='USD';f.state.payment.amount_money.amount=999999;await f.check();assert.equal(f.saved().payment_status,'review_required');
  assert.equal(f.available(),2);
});
test('unpaid checkout is cancelled in Square before inventory is released',async t=>{
  const f=await fixture(t);await f.confirm();await f.checkout();
  assert.equal((await f.cancel()).status,200);
  assert.equal(f.state.order.state,'CANCELED');assert.equal(f.available(),3);
  assert.equal(f.saved().square_checkout_url,null);
  assert.equal((await f.cancel()).status,409);assert.equal(f.available(),3);
});
test('a lost cancellation response retains stock until cancellation can be reconciled',async t=>{
  const f=await fixture(t);await f.confirm();await f.checkout();f.state.lostDelete=true;
  assert.equal((await f.cancel()).status,502);assert.equal(f.available(),2);
  assert.equal((await f.cancel()).status,200);assert.equal(f.available(),3);assert.equal(f.state.deletes,1);
});
test('payment winning the cancellation race keeps stock reserved',async t=>{
  const f=await fixture(t);await f.confirm();await f.checkout();f.state.race=true;
  assert.equal((await f.cancel()).status,409);
  assert.equal(f.saved().payment_status,'paid');assert.equal(f.saved().status,'confirmed');assert.equal(f.available(),2);
});
test('paid and partially refunded orders cannot be cancelled; full refunds permit cancellation',async t=>{
  const f=await fixture(t);await f.confirm();await f.checkout();f.pay();
  assert.equal((await f.cancel()).status,409);
  f.state.payment.refunded_money={amount:100,currency:'USD'};
  assert.equal((await f.cancel()).status,409);assert.equal(f.saved().payment_status,'partially_refunded');
  f.state.payment.refunded_money.amount=4500;
  assert.equal((await f.cancel()).status,200);assert.equal(f.saved().payment_status,'refunded');assert.equal(f.available(),3);
});
test('Square checkout orders require a completed payment before pickup',async t=>{
  const f=await fixture(t);await f.confirm();await f.checkout();await f.request(f.path,'PATCH',{status:'ready'});
  assert.equal((await f.request(f.path,'PATCH',{status:'picked_up'})).status,409);
  f.pay();assert.equal((await f.request(f.path,'PATCH',{status:'picked_up'})).status,200);assert.equal(f.available(),2);
});
test('signed webhooks reconcile current API state; invalid signatures and replays cannot forge payment',async t=>{
  const f=await fixture(t);await f.confirm();await f.checkout();
  const raw=JSON.stringify({event_id:'same-event',type:'payment.updated',data:{object:{payment:{id:'test-payment',status:'COMPLETED'}}}});
  assert.equal((await f.request('/square/webhook','POST',raw,false,{'x-square-hmacsha256-signature':'bad'})).status,403);
  assert.equal(f.saved().payment_status,'unpaid');
  const signature=createHmac('sha256',f.webhookKey).update(f.webhookUrl).update(raw).digest('base64');
  f.pay();
  for(let i=0;i<2;i++) assert.equal((await f.request('/square/webhook','POST',raw,false,{'x-square-hmacsha256-signature':signature})).status,200);
  assert.equal(f.saved().payment_status,'paid');
  f.state.payment.refunded_money={amount:4500,currency:'USD'};
  await f.request('/square/webhook','POST',raw,false,{'x-square-hmacsha256-signature':signature});
  assert.equal(f.saved().payment_status,'refunded');assert.equal(f.available(),2);
});
test('Square client only calls Sandbox and creates itemized checkout without customer personal data',async()=>{
  const calls=[];
  const client=createSquareClient({environment:'sandbox',accessToken:'fake-secret-token',locationId:'sandbox-location',fetchImpl:async(url,options)=>{
    calls.push({url,options});return Response.json({payment_link:{id:'test-link',order_id:'test-order',url:'https://sandbox.square.link/u/test'}});
  }});
  const order={id:'local-order',reference:'DB-TEST',date:businessDate(),total_cents:1000,customer_name:'Private name',phone:'Private phone'};
  await client.createCheckout(order,[{name:'Crabs',unit:'each',quantity:2,price_cents:500}],'stable-key',900);
  assert.ok(calls[0].url.startsWith('https://connect.squareupsandbox.com/'));
  const body=JSON.parse(calls[0].options.body);
  assert.equal(body.idempotency_key,'stable-key');assert.equal(body.order.discounts[0].amount_money.amount,100);
  assert.equal(calls[0].options.body.includes('Private'),false);
  await client.createCheckout(order,[{name:'Crabs',unit:'each',quantity:2,price_cents:500}],'another-key',1200);
  assert.equal(JSON.parse(calls[1].options.body).order.line_items.at(-1).base_price_money.amount,200);
  let called=false;
  const production=createSquareClient({environment:'production',accessToken:'fake-secret-token',locationId:'id',fetchImpl:async()=>{called=true;}});
  await assert.rejects(production.connection(),/Production payments are disabled/);assert.equal(called,false);
});
test('Square errors do not expose access tokens or raw provider details',async()=>{
  const client=createSquareClient({environment:'sandbox',accessToken:'fake-secret-token',locationId:'id',fetchImpl:async()=>Response.json({errors:[{code:'UNAUTHORIZED',detail:'fake-secret-token'}]},{status:401})});
  await assert.rejects(client.connection(),error=>!error.message.includes('fake-secret-token')&&error.message.includes('Sandbox credentials'));
});

test('background reconciliation marks an order paid without the manual check endpoint',async t=>{
  const f=await fixture(t);await f.confirm();await f.checkout();f.pay();
  assert.equal(f.saved().payment_status,'unpaid');
  const result=await f.instance.paymentSync.runOnce();
  assert.equal(result.checked,1);assert.equal(result.failed,0);
  assert.equal(f.saved().payment_status,'paid');assert.equal(f.available(),2);
  const reads=f.state.reads;
  await f.instance.paymentSync.runOnce();assert.equal(f.state.reads,reads);
});
test('background reconciliation resumes saved checkouts after a server restart',async t=>{
  const f=await fixture(t);await f.confirm();await f.checkout();f.pay();
  const restarted=createApp({dbPath:f.dbPath,adminPassword:'restart-test-password',demo:false,square:f.square});
  try {await restarted.paymentSync.runOnce();}finally{restarted.close();}
  assert.equal(f.saved().payment_status,'paid');
});
test('background reconciliation retries outages without changing stock or payment status',async t=>{
  t.mock.method(console,'warn',()=>{});
  const f=await fixture(t);await f.confirm();await f.checkout();
  const read=f.square.getOrder;
  f.square.getOrder=async()=>{throw new Error('Temporary outage');};
  const failed=await f.instance.paymentSync.runOnce();
  assert.equal(failed.failed,1);assert.equal(f.saved().payment_status,'unpaid');assert.equal(f.available(),2);
  assert.ok(f.saved().payment_sync_attempted_at);
  f.square.getOrder=read;f.pay();
  assert.equal((await f.instance.paymentSync.runOnce()).checked,1);
  assert.equal(f.saved().payment_status,'paid');
});
test('overlapping background passes do not duplicate a Square check',async t=>{
  const f=await fixture(t);await f.confirm();await f.checkout();
  const read=f.square.getOrder;
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  f.square.getOrder=async()=>{await gate;return read();};
  const first=f.instance.paymentSync.runOnce();
  assert.equal((await f.instance.paymentSync.runOnce()).skipped,true);
  release();await first;
  assert.equal(f.state.reads,1);
});
