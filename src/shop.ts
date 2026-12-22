import { Component, inject, signal, computed, OnInit } from '@angular/core';
import { CurrencyPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Api, Basket, Menu, Receipt, Item, friendlyDay } from './api';
@Component({ imports: [CurrencyPipe, FormsModule], templateUrl: './shop.html' })
export class Shop implements OnInit {
  api = inject(Api); basket = inject(Basket);
  menu = signal<Menu | null>(null); loading = signal(true); error = signal('');
  filter = signal('All'); checkingOut = signal(false); submitting = signal(false); receipt = signal<Receipt | null>(null);
  categories = computed(() => ['All', ...new Set((this.menu()?.items || []).map(item => item.category))]);
  visible = computed(() => (this.menu()?.items || []).filter(x => this.filter() === 'All' || x.category === this.filter()));
  name = ''; phone = ''; notes = ''; agreed = false;
  private requestKey = crypto.randomUUID();
  friendlyDay = friendlyDay;
  dates(daily: Menu) { return daily.dates.includes(daily.date) ? daily.dates : [daily.date, ...daily.dates]; }
  async ngOnInit() { await this.load(); }
  async load(date?: string) {
    this.loading.set(true); this.error.set('');
    try {
      const menu = await this.api.call<Menu>('/menu' + (date ? '?date=' + date : ''));
      if (this.basket.date() && this.basket.date() !== menu.date) this.basket.clear();
      this.menu.set(menu);
      if (!this.categories().includes(this.filter())) this.filter.set('All');
      for (const line of this.basket.lines()) {
        const fresh = menu.items.find(x => x.id === line.item.id);
        this.basket.set(fresh || {...line.item, available: 0}, fresh ? line.quantity : 0);
      }
    } catch { this.error.set('We could not load the daily list. Please try again or call 410-991-5331.'); }
    finally { this.loading.set(false); }
  }
  add(item: Item, step: number) { this.basket.set(item, this.basket.quantity(item.id) + step); this.requestKey = crypto.randomUUID(); }
  beginCheckout() { this.checkingOut.set(true); this.error.set(''); setTimeout(() => document.getElementById('checkout')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0); }
  async submit() {
    if (this.submitting() || !this.agreed || !this.basket.count()) return;
    if (!this.name.trim() || this.phone.replace(/\D/g,'').length < 10) { this.error.set('Please enter your name and a phone number with at least 10 digits.'); return; }
    this.submitting.set(true); this.error.set('');
    try {
      const receipt = await this.api.call<Receipt>('/orders', 'POST', {
        date: this.basket.date(), idempotencyKey: this.requestKey,
        customer: { name: this.name, phone: this.phone, notes: this.notes },
        items: this.basket.lines().map(x => ({ id: x.item.id, quantity: x.quantity }))
      });
      this.receipt.set(receipt); this.basket.clear(); this.checkingOut.set(false);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (e) { this.error.set(e instanceof Error ? e.message : 'Please try again.'); }
    finally { this.submitting.set(false); }
  }
}
