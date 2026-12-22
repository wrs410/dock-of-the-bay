import { randomUUID } from 'node:crypto';

const phonePattern = /^\+[1-9]\d{7,14}$/;
function smsError(message,status=502,uncertain=false) { return Object.assign(new Error(message),{status,safe:true,uncertain}); }

export function createSmsClient({enabled=process.env.SMS_ENABLED==='true',mode=process.env.SMS_MODE || 'test',testTo=process.env.SMS_TEST_TO || '',accountSid=process.env.TWILIO_ACCOUNT_SID || '',apiKeySid=process.env.TWILIO_API_KEY_SID || '',apiKeySecret=process.env.TWILIO_API_KEY_SECRET || '',from=process.env.TWILIO_FROM_NUMBER || '',fetchImpl=fetch}={}) {
  const configured=enabled && mode==='test' && phonePattern.test(testTo) && phonePattern.test(from) && /^AC[0-9a-fA-F]{32}$/.test(accountSid) && /^SK[0-9a-fA-F]{32}$/.test(apiKeySid) && !!apiKeySecret;
  function requireConfigured() {
    if(mode!=='test')throw smsError('Only test SMS delivery is enabled in this build.',409);
    if(!configured)throw smsError('Add the Twilio API key, account SID, sending number, and test recipient to server settings, then enable test SMS.',409);
  }
  async function request(path,method='GET',data) {
    requireConfigured();
    let response;
    try {response=await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}${path}`,{
      method,signal:AbortSignal.timeout(15000),headers:{Authorization:'Basic '+Buffer.from(apiKeySid+':'+apiKeySecret).toString('base64'),...(data?{'Content-Type':'application/x-www-form-urlencoded'}:{})},...(data?{body:new URLSearchParams(data).toString()}:{})
    });}catch{throw smsError('Twilio did not respond. The message may have been accepted; check delivery before retrying.',502,method==='POST');}
    let result;
    try{result=await response.json();}catch{throw smsError('Twilio returned an unreadable response. Check delivery before retrying.',502,method==='POST');}
    if(!response.ok){
      if([401,403].includes(response.status))throw smsError('Twilio rejected the API key or its Messages permissions. Check the key SID, secret, and account SID.');
      if(result.code===21608)throw smsError('Twilio requires the test recipient to be verified on this trial account.');
      if(result.code===572006)throw smsError('Twilio trial accounts only allow preset messages, so this payment-link text was not sent (code 572006). Upgrade Twilio and configure your own sending number before retrying.');
      throw smsError(`Twilio rejected the SMS request${Number.isInteger(result.code)?' (code '+result.code+')':''}. Check the sender setup in Twilio.`,502,response.status>=500 && method==='POST');
    }
    return result;
  }
  const clean=message=>({sid:message.sid,status:message.status,errorCode:message.error_code || null});
  return {configured,testTo,requireConfigured,
    settings(){return{configured,enabled,mode:'test',testRecipient:phonePattern.test(testTo)?testTo:null};},
    async connection(){await request('/Messages.json?PageSize=1');return{connected:true,mode:'test',testRecipient:testTo};},
    async send(body){
      // The caller cannot supply a destination. Customer phone numbers are never
      // used here: every test message goes to the server's explicit allowlist.
      const result=await request('/Messages.json','POST',{To:testTo,From:from,Body:body});
      if(!/^SM[0-9a-fA-F]{32}$/.test(result.sid || ''))throw smsError('Twilio did not return a message ID. Check the message log before retrying.',502,true);
      return clean(result);
    },
    async getMessage(sid){
      if(!/^SM[0-9a-fA-F]{32}$/.test(sid))throw smsError('Invalid message ID.',400);
      const message=await request('/Messages/'+sid+'.json');
      if(message.to!==testTo || message.from!==from)throw smsError('The Twilio message does not match this test sender and recipient.',409);
      return clean(message);
    },
    async findMessage(body,createdAt){
      const query=new URLSearchParams({To:testTo,From:from,PageSize:'50'});
      const result=await request('/Messages.json?'+query);
      const message=result.messages?.find(x=>x.to===testTo && x.from===from && (x.body===body || x.body?.endsWith(body)) && Date.parse(x.date_created)>=Date.parse(createdAt)-60000);
      return message?clean(message):null;
    }
  };
}

export function createSmsService(db,client,payments) {
  db.exec(`CREATE TABLE IF NOT EXISTS sms_deliveries (
    order_id TEXT PRIMARY KEY REFERENCES orders(id),operation_id TEXT NOT NULL,
    recipient TEXT NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL,
    provider_sid TEXT,last_error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,checked_at TEXT
  )`);
  const get=id=>db.prepare('SELECT * FROM sms_deliveries WHERE order_id=?').get(id);
  const view=row=>row?{status:row.status,recipient:row.recipient,last_error:row.last_error,updated_at:row.updated_at}:null;
  async function send(id) {
    client.requireConfigured();
    const order=payments.get(id);
    if(!['confirmed','ready'].includes(order.status) || order.payment_provider!=='square_sandbox' || !order.square_checkout_url || ['paid','refunded','partially_refunded'].includes(order.payment_status))throw smsError('Create an unpaid Square Sandbox checkout for a confirmed request before texting a link.',409);
    const prior=get(id);
    if(prior && !['failed','undelivered'].includes(prior.status)){
      if(['unknown','sending'].includes(prior.status))throw smsError('The previous text may already have been sent. Check SMS delivery before trying again.',409);
      return view(prior);
    }
    const url=new URL(order.square_checkout_url);
    if(url.protocol!=='https:' || url.hostname!=='sandbox.square.link')throw smsError('Test SMS can only contain a Square Sandbox checkout link.',409);
    const body=`TEST - Dock of the Bay ${order.reference}: pickup confirmed. Pay $${(order.payment_total_cents/100).toFixed(2)}: ${url.href}`;
    const now=new Date().toISOString();
    db.prepare(`INSERT INTO sms_deliveries(order_id,operation_id,recipient,body,status,created_at,updated_at) VALUES(?,?,?,?,'sending',?,?)
      ON CONFLICT(order_id) DO UPDATE SET operation_id=excluded.operation_id,recipient=excluded.recipient,body=excluded.body,status='sending',provider_sid=NULL,last_error=NULL,created_at=excluded.created_at,updated_at=excluded.updated_at`).run(id,randomUUID(),client.testTo,body,now,now);
    try{
      const result=await client.send(body);
      db.prepare('UPDATE sms_deliveries SET provider_sid=?,status=?,last_error=?,updated_at=? WHERE order_id=?').run(result.sid,result.status,result.errorCode?'Twilio code '+result.errorCode:null,new Date().toISOString(),id);
      return view(get(id));
    }catch(error){
      db.prepare('UPDATE sms_deliveries SET status=?,last_error=?,updated_at=? WHERE order_id=?').run(error.uncertain?'unknown':'failed',error.safe?error.message:'SMS could not be sent.',new Date().toISOString(),id);
      throw error;
    }
  }
  async function refresh(id){
    const row=get(id);if(!row)return null;
    db.prepare('UPDATE sms_deliveries SET checked_at=? WHERE order_id=?').run(new Date().toISOString(),id);
    const result=row.provider_sid?await client.getMessage(row.provider_sid):await client.findMessage(row.body,row.created_at);
    if(result)db.prepare('UPDATE sms_deliveries SET provider_sid=?,status=?,last_error=?,updated_at=? WHERE order_id=?').run(result.sid,result.status,result.errorCode?'Twilio code '+result.errorCode:null,new Date().toISOString(),id);
    else if(row.status==='sending')db.prepare("UPDATE sms_deliveries SET status='unknown',updated_at=? WHERE order_id=?").run(new Date().toISOString(),id);
    return view(get(id));
  }
  let running=false;
  async function refreshPending(){
    if(!client.configured || running)return;
    running=true;
    try{
      const rows=db.prepare("SELECT order_id FROM sms_deliveries WHERE status IN ('queued','accepted','sending','sent','unknown') ORDER BY COALESCE(checked_at,'') LIMIT 5").all();
      for(const row of rows)try{await payments.run(row.order_id,()=>refresh(row.order_id));}catch{/* Retry delivery checks on the next pass. Never resend automatically. */}
    }finally{running=false;}
  }
  return{send,refresh,refreshPending};
}
