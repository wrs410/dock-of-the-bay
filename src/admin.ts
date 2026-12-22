import { Component, inject, signal, OnInit, OnDestroy, afterNextRender, ElementRef, Injector, viewChild } from '@angular/core';
import { CurrencyPipe, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Api, ApiError, Item, Order, SquareSettings, SmsSettings, today, friendlyDay } from './api';

interface Draft {
  id?: number; name: string; description: string; category: string; unit: string;
  price: number | null; quantity: number | null; published: boolean; image: string;
}
@Component({ imports: [CurrencyPipe, DatePipe, FormsModule], templateUrl: './admin.html' })
export class Admin implements OnInit, OnDestroy {
  api = inject(Api); signedIn = signal(false); checking = signal(true); busy = signal(false);
  error = signal(''); message = signal(''); tab = signal('orders');
  items = signal<Item[]>([]); orders = signal<Order[]>([]); editing = signal(false);
  date = today(); password = ''; demo = false; copyFrom = '';
  square = signal<SquareSettings>({configured:false,environment:'sandbox',webhooks:false});
  sms = signal<SmsSettings>({configured:false,enabled:false,mode:'test',testRecipient:null});
  paymentAmounts: Record<string, number | null> = {};
  autoUpdateError = signal('');
  private refreshTimer?: ReturnType<typeof setInterval>;
  private refreshing = false;
  private loadSequence = 0;
  private destroyed = false;
  private injector = inject(Injector);
  private itemEditor = viewChild<ElementRef<HTMLFormElement>>('itemEditor');
  private itemName = viewChild<ElementRef<HTMLInputElement>>('itemName');
  private onFocus = () => { void this.autoRefresh(); };
  draft: Draft = this.blank(); friendlyDay = friendlyDay;
  blank(): Draft { return { name: '', description: '', category: 'Crabs', unit: 'dozen', price: null, quantity: null, published: false, image: 'bushel.JPG' }; }
  async ngOnInit() {
    try { const session = await this.api.call<{today:string;demo:boolean;square:SquareSettings;sms:SmsSettings}>('/admin/session'); this.date = session.today; this.demo = session.demo; this.square.set(session.square); this.sms.set(session.sms); this.signedIn.set(true); await this.load(); }
    catch (e) { if (!(e instanceof ApiError && e.status === 401)) this.error.set('Cannot reach the stand database. Please try again.'); }
    finally {
      this.checking.set(false);
      if (!this.destroyed) {
        this.refreshTimer = setInterval(()=>{void this.autoRefresh();},10000);
        window.addEventListener('focus',this.onFocus);
        document.addEventListener('visibilitychange',this.onFocus);
      }
    }
  }
  ngOnDestroy() {
    this.destroyed = true; this.loadSequence++;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    window.removeEventListener('focus',this.onFocus);
    document.removeEventListener('visibilitychange',this.onFocus);
  }
  async autoRefresh() {
    if (this.destroyed || !this.signedIn() || this.busy() || this.editing() || this.refreshing || document.visibilityState !== 'visible') return;
    this.refreshing = true;
    try { await this.load(); this.autoUpdateError.set(''); }
    catch (e) {
      if (e instanceof ApiError && e.status === 401) { this.signedIn.set(false); this.error.set('Your session has expired. Please sign in again.'); }
      else this.autoUpdateError.set('Automatic list refresh is temporarily unavailable. Retrying shortly.');
    } finally { this.refreshing = false; }
  }
  async login() {
    await this.action(async () => {
      await this.api.call('/admin/login', 'POST', { password: this.password });
      this.password = ''; this.signedIn.set(true);
      const session = await this.api.call<{demo:boolean;today:string;square:SquareSettings;sms:SmsSettings}>('/admin/session'); this.demo = session.demo; this.date = session.today; this.square.set(session.square); this.sms.set(session.sms);
      await this.load();
    });
  }
  async logout() { await this.action(async () => { await this.api.call('/admin/logout','POST',{}); this.signedIn.set(false); this.items.set([]); this.orders.set([]); }); }
  async action(fn: () => Promise<void>, message = '') {
    if (this.busy()) return;
    this.busy.set(true); this.error.set(''); this.message.set('');
    try { await fn(); if (message) this.message.set(message); }
    catch (e) { if (e instanceof ApiError && e.status === 401) this.signedIn.set(false); this.error.set(e instanceof Error ? e.message : 'Please try again.'); }
    finally { this.busy.set(false); }
  }
  async load() {
    const date = this.date;
    const sequence = ++this.loadSequence;
    const [items, orders] = await Promise.all([
      this.api.call<{items:Item[]}>('/admin/items?date='+date),
      this.api.call<{orders:Order[]}>('/admin/orders?date='+date)
    ]);
    if (this.destroyed || date !== this.date || sequence !== this.loadSequence) return;
    this.items.set(items.items); this.orders.set(orders.orders);
    for (const order of orders.orders) {
      // Preserve a total the admin is typing while background refreshes arrive.
      if (order.square_checkout_started || this.paymentAmounts[order.id] === undefined) this.paymentAmounts[order.id] = (order.payment_total_cents ?? order.total_cents) / 100;
    }
  }
  changeDate() { this.editing.set(false); this.action(() => this.load()); }
  refresh() { this.action(() => this.load(), 'List refreshed.'); }
  private openItemEditor() {
    this.editing.set(true); this.error.set(''); this.message.set('');
    // The editor is above the inventory. Wait until it exists before scrolling
    // so Edit still visibly opens it when the selected item is far down the list.
    afterNextRender({write: () => {
      if (!this.editing() || this.tab() !== 'items') return;
      this.itemEditor()?.nativeElement.scrollIntoView({block:'start'});
      this.itemName()?.nativeElement.focus({preventScroll:true});
    }}, {injector:this.injector});
  }
  newItem() { this.draft = this.blank(); this.openItemEditor(); }
  edit(item: Item) {
    this.draft = { id: item.id, name: item.name, description: item.description, category: item.category, unit: item.unit, price: item.price_cents/100, quantity: item.quantity ?? 0, published: !!item.published, image: item.image };
    this.openItemEditor();
  }
  saveItem() {
    if (this.draft.price === null || this.draft.quantity === null) { this.error.set('Enter a price and total stock quantity.'); return; }
    this.action(async () => {
      await this.api.call('/admin/items' + (this.draft.id ? '/'+this.draft.id : ''), this.draft.id ? 'PUT' : 'POST', {
        ...this.draft, date: this.date, price_cents: Math.round(Number(this.draft.price) * 100), quantity: Number(this.draft.quantity)
      });
      this.editing.set(false); await this.load();
    }, 'Item saved.');
  }
  copyMenu() {
    this.action(async () => { await this.api.call('/admin/copy-menu','POST',{from:this.copyFrom,to:this.date}); await this.load(); }, 'Items copied as hidden drafts. Check quantities and prices, then publish each item.');
  }
  changeStatus(order: Order, status: string) {
    if (status === 'cancelled' && !window.confirm(`Cancel ${order.reference} and return its stock to the daily list?`)) return;
    this.action(async () => { await this.api.call('/admin/orders/'+order.id,'PATCH',{status}); await this.load(); }, status === 'confirmed' ? 'Order confirmed. Please call the customer to let them know.' : 'Order updated.');
  }
  checkSquareConnection() {
    this.action(async () => {
      const result = await this.api.call<{location:string}>('/admin/square/connection','POST',{});
      this.message.set('Square Sandbox connected: '+result.location+'. No real payments will be taken.');
    });
  }
  createPaymentLink(order: Order) {
    const amount = this.paymentAmounts[order.id];
    if (amount === null || !Number.isFinite(amount) || amount <= 0) { this.error.set('Enter a positive payment total.'); return; }
    this.action(async () => {
      await this.api.call('/admin/orders/'+order.id+'/payment-link','POST',{total_cents:Math.round(amount*100)});
      await this.load();
    }, 'Square test checkout created. Open or copy the link below, then use the Sandbox Test Payment control. No real payment will be taken.');
  }
  confirmAndText(order:Order) {
    const amount=this.paymentAmounts[order.id];
    if(amount===null || !Number.isFinite(amount) || amount<=0){this.error.set('Enter a positive agreed payment total.');return;}
    this.action(async()=>{
      try{
        const result=await this.api.call<{sms:{status:string}}>('/admin/orders/'+order.id+'/confirm-and-text','POST',{total_cents:Math.round(amount*100)});
        this.message.set('Test SMS status: '+this.smsLabel(result.sms.status)+'. Destination: '+this.sms().testRecipient+'.');
      }finally{await this.load();}
    });
  }
  checkSmsConnection(){
    this.action(async()=>{await this.api.call('/admin/sms/connection','POST',{});this.message.set('Twilio messaging connection verified. Test texts go only to '+this.sms().testRecipient+'.');});
  }
  checkSms(order:Order){
    this.action(async()=>{await this.api.call('/admin/orders/'+order.id+'/sms-status','POST',{});await this.load();},'SMS delivery status refreshed.');
  }
  smsLabel(value:string){return({queued:'Queued with Twilio',accepted:'Accepted by Twilio',sending:'Sending',sent:'Sent to carrier',delivered:'Delivered',failed:'Failed',undelivered:'Not delivered',unknown:'Outcome unknown - check Twilio logs'} as Record<string,string>)[value]||value;}
  checkPayment(order: Order) {
    this.action(async () => {
      const result = await this.api.call<{payment_status:string}>('/admin/orders/'+order.id+'/payment-status','POST',{});
      await this.load();
      this.message.set('Square payment status: '+this.paymentLabel(result.payment_status)+'.');
    });
  }
  async copyPaymentLink(order: Order) {
    if (!order.square_checkout_url) return;
    try { await navigator.clipboard.writeText(order.square_checkout_url); this.message.set('Payment link copied.'); }
    catch { this.error.set('Copy the payment link from the link field below.'); }
  }
  paymentLabel(value: string) { return ({unpaid:'Unpaid',pending:'Payment pending',paid:'Paid',refunded:'Refunded',partially_refunded:'Partially refunded',review_required:'Needs payment review'} as Record<string,string>)[value] || value; }
  pending() { return this.orders().filter(x => x.status === 'pending').length; }
  active() { return this.orders().filter(x => !['cancelled','picked_up'].includes(x.status)).length; }
  statusLabel(value: string) { return ({pending:'Needs confirmation',confirmed:'Confirmed',ready:'Ready for pickup',picked_up:'Picked up',cancelled:'Cancelled'} as Record<string,string>)[value] || value; }
}
