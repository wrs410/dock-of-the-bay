import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp, businessDate } from './index.mjs';

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dock-test-'));
  const dbPath = join(directory, 'test.sqlite');
  const instance = createApp({ dbPath, adminPassword: 'test-only-password', demo: false });
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  t.after(async () => { await new Promise(resolve => server.close(resolve)); instance.close(); rmSync(directory, { recursive: true, force: true }); });
  async function request(path, method='GET', body, authenticated=true, headers={}) {
    const response = await fetch(base + '/api' + path, { method, headers: { ...(body === undefined ? {} : {'Content-Type':'application/json'}), ...(authenticated && cookie ? {cookie} : {}), ...headers }, ...(body === undefined ? {} : {body: JSON.stringify(body)}) });
    const payload = await response.json();
    return { status: response.status, payload, response };
  }
  const login = await request('/admin/login','POST',{password:'test-only-password'});
  cookie = login.response.headers.get('set-cookie').split(';')[0];
  const date = businessDate();
  const item = { date, name:'Blue crabs', description:'Test catch', category:'Crabs', unit:'dozen', price_cents:4500, quantity:3, published:true, image:'bushel.JPG' };
  const added = await request('/admin/items','POST',item);
  assert.equal(added.status,201);
  const id = added.payload.id;
  const order = (quantity=1, key=randomUUID()) => ({ date, customer:{name:'Test Customer',phone:'4105550100',notes:''}, items:[{id,quantity}],idempotencyKey:key });
  return {request, date, id, item, order, instance, dbPath};
}

test('admin data requires authentication; cross-site writes are rejected', async t => {
  const f=await fixture(t);
  assert.equal((await f.request('/admin/orders', 'GET', undefined, false)).status,401);
  assert.equal((await f.request('/admin/items','POST',f.item,false)).status,401);
  assert.equal((await f.request('/admin/items','POST',f.item,true,{origin:'https://another-site.test'})).status,403);
  assert.equal((await f.request('/admin/logout','POST',{})).status,200);
  assert.equal((await f.request('/admin/session')).status,401);
});
test('request prices come from the database and retries do not duplicate inventory holds', async t => {
  const f=await fixture(t), input=f.order(2);
  input.items[0].price_cents=1;
  const first=await f.request('/orders','POST',input);
  assert.equal(first.status,201); assert.equal(first.payload.status,'pending'); assert.equal(first.payload.total_cents,9000);
  const retry=await f.request('/orders','POST',input);
  assert.equal(retry.payload.reference,first.payload.reference);
  assert.equal((await f.request('/menu')).payload.items[0].available,1);
  assert.equal((await f.request('/orders','POST',{...input,customer:{name:'Changed',phone:'4105550100'}})).status,409);
  assert.equal(f.instance.db.prepare('SELECT count(*) AS n FROM orders').get().n,1);
});
test('competing requests cannot oversell the last units', async t => {
  const f=await fixture(t);
  const results=await Promise.all([f.request('/orders','POST',f.order(2)),f.request('/orders','POST',f.order(2))]);
  assert.deepEqual(results.map(x=>x.status).sort(),[201,409]);
  assert.equal((await f.request('/menu')).payload.items[0].available,1);
});
test('a mixed basket fails atomically when one item is unavailable', async t => {
  const f=await fixture(t), input=f.order(1);
  input.items.push({id:999999,quantity:1});
  assert.equal((await f.request('/orders','POST',input)).status,409);
  assert.equal((await f.request('/menu')).payload.items[0].available,3);
  assert.equal(f.instance.db.prepare('SELECT count(*) AS n FROM orders').get().n,0);
});
test('cancellation returns stock exactly once and stock edits respect existing holds', async t => {
  const f=await fixture(t);
  await f.request('/orders','POST',f.order(2));
  const order=(await f.request('/admin/orders')).payload.orders[0];
  assert.equal((await f.request('/admin/items/'+f.id,'PUT',{...f.item,quantity:1})).status,409);
  assert.equal((await f.request('/admin/orders/'+order.id,'PATCH',{status:'cancelled'})).status,200);
  assert.equal((await f.request('/menu')).payload.items[0].available,3);
  assert.equal((await f.request('/admin/orders/'+order.id,'PATCH',{status:'cancelled'})).status,409);
  assert.equal((await f.request('/menu')).payload.items[0].available,3);
});
test('confirmation and pickup retain consumed inventory and immutable order prices', async t => {
  const f=await fixture(t);
  await f.request('/orders','POST',f.order(1));
  let order=(await f.request('/admin/orders')).payload.orders[0];
  await f.request('/admin/items/'+f.id,'PUT',{...f.item,price_cents:6000});
  assert.equal((await f.request('/admin/orders/'+order.id,'PATCH',{status:'picked_up'})).status,409);
  for (const status of ['confirmed','ready','picked_up']) assert.equal((await f.request('/admin/orders/'+order.id,'PATCH',{status})).status,200);
  order=(await f.request('/admin/orders')).payload.orders[0];
  assert.equal(order.total_cents,4500); assert.equal(order.items[0].price_cents,4500);
  assert.equal((await f.request('/menu')).payload.items[0].available,2);
});
test('menu copying creates hidden drafts; persisted requests survive database reopening', async t => {
  const f=await fixture(t);
  const to=new Date(Date.parse(f.date+'T12:00:00Z')+86400000).toISOString().slice(0,10);
  assert.equal((await f.request('/admin/copy-menu','POST',{from:f.date,to})).status,200);
  assert.equal((await f.request('/menu?date='+to)).payload.items.length,0);
  assert.equal((await f.request('/admin/items?date='+to)).payload.items[0].published,0);
  assert.equal((await f.request('/admin/copy-menu','POST',{from:f.date,to})).status,409);
  await f.request('/orders','POST',f.order(1));
  const reopened=createApp({dbPath:f.dbPath,adminPassword:'test-only-password',demo:false});
  assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM orders').get().n,1);
  assert.equal(reopened.db.prepare('SELECT reserved FROM items WHERE id=?').get(f.id).reserved,1);
  reopened.close();
});
test('invalid quantities, dates, phone numbers, and unpublished items are rejected', async t => {
  const f=await fixture(t);
  for (const quantity of [0,-1,1.5,'1']) assert.equal((await f.request('/orders','POST',f.order(quantity))).status,400);
  assert.equal((await f.request('/orders','POST',{...f.order(),date:'2026-02-31'})).status,400);
  assert.equal((await f.request('/orders','POST',{...f.order(),customer:{name:'Test',phone:'123'}})).status,400);
  await f.request('/admin/items/'+f.id,'PUT',{...f.item,published:false});
  assert.equal((await f.request('/orders','POST',f.order())).status,409);
});
