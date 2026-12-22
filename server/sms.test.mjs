import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createApp,businessDate} from './index.mjs';
import {createSmsClient} from './sms.mjs';

const messageSid='SM'+'a'.repeat(32);
async function fixture(t){
  const state={sends:0,creates:0,failure:null,receipt:null,order:null,configured:true};
  const sms={
    get configured(){return state.configured;},testTo:'+15555550123',
    settings(){return{configured:state.configured,enabled:state.configured,mode:'test',testRecipient:this.testTo};},
    requireConfigured(){if(!state.configured)throw Object.assign(new Error('SMS not configured.'),{status:409,safe:true});},
    async connection(){return{connected:true};},
    async send(body){
      state.sends++;state.body=body;
      if(state.failure==='definite')throw Object.assign(new Error('Recipient not verified.'),{status:502,safe:true});
      state.receipt={sid:messageSid,status:'queued',errorCode:null};
      if(state.failure==='uncertain')throw Object.assign(new Error('Connection lost.'),{status:502,safe:true,uncertain:true});
      return state.receipt;
    },
    async getMessage(){return state.receipt;},async findMessage(){return state.receipt;}
  };
  const square={configured:true,locationId:'test-location',requireConfigured(){},
    async createCheckout(order,lines,key,amount){state.creates++;state.order={id:'square-order',location_id:'test-location',total_money:{amount,currency:'USD'},state:'OPEN',tenders:[]};return{id:'link',orderId:'square-order',url:'https://sandbox.square.link/u/test'};},
    async getOrder(){return state.order;},async getPayment(){throw new Error('No payment expected');}
  };
  const instance=createApp({dbPath:':memory:',adminPassword:'sms-test-password',demo:false,square,sms});
  const server=instance.app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));instance.close();});
  const base=`http://127.0.0.1:${server.address().port}/api`;let cookie='';
  async function request(path,method='GET',body,auth=true){
    const response=await fetch(base+path,{method,headers:{...(auth?{cookie}:{}),...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return{status:response.status,body:await response.json()};
  }
  const login=await fetch(base+'/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'sms-test-password'})});cookie=login.headers.get('set-cookie').split(';')[0];
  const date=businessDate();const item=await request('/admin/items','POST',{date,name:'Test item',unit:'each',category:'Other',price_cents:100,quantity:3,published:true});
  await request('/orders','POST',{date,customer:{name:'Private customer name',phone:'2025550100',notes:'Private note'},items:[{id:item.body.id,quantity:1}],idempotencyKey:randomUUID()});
  const order=(await request('/admin/orders')).body.orders[0];const path='/admin/orders/'+order.id;
  return{state,instance,request,order,path,send:()=>request(path+'/confirm-and-text','POST',{total_cents:100}),saved:()=>instance.db.prepare('SELECT * FROM orders WHERE id=?').get(order.id)};
}
test('confirm-and-text requires authentication and configured SMS before changing the request',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request(f.path+'/confirm-and-text','POST',{total_cents:100},false)).status,401);
  f.state.configured=false;assert.equal((await f.send()).status,409);
  assert.equal(f.saved().status,'pending');assert.equal(f.state.creates,0);assert.equal(f.state.sends,0);
});
test('confirm-and-text creates checkout and one text without exporting customer details',async t=>{
  const f=await fixture(t);const result=await f.send();
  assert.equal(result.status,200);assert.equal(result.body.sms.status,'queued');assert.equal(result.body.sms.recipient,'+15555550123');
  assert.equal(f.saved().status,'confirmed');assert.equal(f.state.creates,1);assert.equal(f.state.sends,1);
  assert.match(f.state.body,/TEST - Dock of the Bay/);assert.match(f.state.body,/Pay \$1\.00/);
  assert.equal(f.state.body.includes('Private'),false);assert.equal(f.state.body.includes('2025550100'),false);
  assert.equal((await f.request('/admin/orders')).body.orders[0].sms.status,'queued');
});
test('concurrent retries cannot create duplicate texts or checkout links',async t=>{
  const f=await fixture(t);const results=await Promise.all([f.send(),f.send(),f.send()]);
  assert.deepEqual(results.map(x=>x.status),[200,200,200]);assert.equal(f.state.sends,1);assert.equal(f.state.creates,1);
});
test('uncertain SMS submission is not resent; provider lookup can recover the message ID',async t=>{
  const f=await fixture(t);f.state.failure='uncertain';
  assert.equal((await f.send()).status,502);assert.equal((await f.send()).status,409);assert.equal(f.state.sends,1);
  assert.equal((await f.request(f.path+'/sms-status','POST',{})).body.sms.status,'queued');
  f.state.failure=null;assert.equal((await f.send()).status,200);assert.equal(f.state.sends,1);
});
test('a definite SMS rejection can be retried without losing the confirmed request or checkout',async t=>{
  const f=await fixture(t);f.state.failure='definite';assert.equal((await f.send()).status,502);
  assert.equal(f.saved().status,'confirmed');assert.ok(f.saved().square_checkout_url);
  assert.equal((await f.request('/admin/orders')).body.orders[0].sms.status,'failed');
  f.state.failure=null;assert.equal((await f.send()).status,200);assert.equal(f.state.sends,2);assert.equal(f.state.creates,1);
});
test('queued SMS is distinguished from delivery; paid orders cannot be texted again',async t=>{
  const f=await fixture(t);await f.send();f.state.receipt.status='delivered';
  assert.equal((await f.request(f.path+'/sms-status','POST',{})).body.sms.status,'delivered');
  f.instance.db.prepare("UPDATE orders SET payment_status='paid' WHERE id=?").run(f.order.id);
  assert.equal((await f.send()).status,409);assert.equal(f.state.sends,1);
});
test('Twilio API key authentication sends only to the configured test destination',async()=>{
  let sent;
  const client=createSmsClient({enabled:true,mode:'test',testTo:'+15555550123',from:'+15555550124',accountSid:'AC'+'1'.repeat(32),apiKeySid:'SK'+'2'.repeat(32),apiKeySecret:'private-secret',fetchImpl:async(url,options)=>{
    sent={url,options};return Response.json({sid:messageSid,status:'queued'});
  }});
  await client.send('TEST payment link');
  assert.ok(sent.url.startsWith('https://api.twilio.com/2010-04-01/Accounts/AC'));
  const values=new URLSearchParams(sent.options.body);
  assert.equal(values.get('To'),'+15555550123');assert.equal(values.get('From'),'+15555550124');assert.equal(values.get('Body'),'TEST payment link');
  assert.equal(Buffer.from(sent.options.headers.Authorization.slice(6),'base64').toString(),'SK'+'2'.repeat(32)+':private-secret');
  assert.equal(JSON.stringify(client.settings()).includes('private-secret'),false);
});
test('Twilio timeout is marked uncertain and raw authentication errors stay private',async()=>{
  const options={enabled:true,testTo:'+15555550123',from:'+15555550124',accountSid:'AC'+'1'.repeat(32),apiKeySid:'SK'+'2'.repeat(32),apiKeySecret:'private-secret'};
  const timeout=createSmsClient({...options,fetchImpl:async()=>{throw new Error('network failure');}});
  await assert.rejects(timeout.send('test'),error=>error.uncertain===true);
  const rejected=createSmsClient({...options,fetchImpl:async()=>Response.json({message:'private-secret'},{status:403})});
  await assert.rejects(rejected.send('test'),error=>!error.message.includes('private-secret')&&!error.uncertain);
});
test('Twilio trial template restriction explains that payment-link SMS was not sent',async()=>{
  const client=createSmsClient({enabled:true,testTo:'+15555550123',from:'+15555550124',accountSid:'AC'+'1'.repeat(32),apiKeySid:'SK'+'2'.repeat(32),apiKeySecret:'private-secret',fetchImpl:async()=>Response.json({code:572006,message:'Raw provider details'},{status:400})});
  await assert.rejects(client.send('TEST payment link'),error=>error.safe && !error.uncertain && /preset messages/.test(error.message) && /not sent/.test(error.message) && !error.message.includes('Raw provider details'));
});
