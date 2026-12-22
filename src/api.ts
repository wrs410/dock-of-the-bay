import { Injectable, signal } from '@angular/core';

export interface Item {
  id: number; date: string; name: string; description: string; category: string;
  unit: string; price_cents: number; available: number; image: string;
  quantity?: number; reserved?: number; published?: number;
}
export interface Menu { date: string; today: string; dates: string[]; demo: boolean; location: string; items: Item[]; }
export interface Order {
  id: string; reference: string; date: string; customer_name: string; phone: string; notes: string;
  status: string; total_cents: number; payment_status: string; created_at: string;
  items: { name: string; unit: string; price_cents: number; quantity: number }[];
  payment_provider: string; square_checkout_url: string | null; payment_total_cents: number | null;
  payment_checked_at: string | null; square_checkout_started: number;
  sms: {status:string;last_error:string|null;updated_at:string} | null;
}
export interface SquareSettings { configured: boolean; environment: string; webhooks: boolean; }
export interface SmsSettings {configured:boolean;enabled:boolean;mode:string;testRecipient:string|null;}
export interface Receipt { reference: string; status: string; total_cents: number; date: string; }
export class ApiError extends Error { constructor(message: string, public status: number) { super(message); } }
@Injectable({ providedIn: 'root' })
export class Api {
  async call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetch('/api' + path, {
      method, credentials: 'same-origin',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    });
    const result = await response.json();
    if (!response.ok) throw new ApiError(result.message || 'Please try again.', response.status);
    return result;
  }
}
export function today(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
export function friendlyDay(value: string): string {
  return new Date(value + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}
@Injectable({ providedIn: 'root' })
export class Basket {
  lines = signal<{ item: Item; quantity: number }[]>([]);
  date = signal('');
  set(item: Item, quantity: number) {
    if (item.date !== this.date()) { this.lines.set([]); this.date.set(item.date); }
    const availableQuantity = Math.max(0, Math.min(quantity, item.available));
    this.lines.update(lines => [...lines.filter(x => x.item.id !== item.id), ...(availableQuantity > 0 ? [{ item, quantity: availableQuantity }] : [])]);
  }
  quantity(id: number) { return this.lines().find(x => x.item.id === id)?.quantity || 0; }
  total() { return this.lines().reduce((sum, x) => sum + x.item.price_cents * x.quantity, 0); }
  count() { return this.lines().reduce((sum,x) => sum+x.quantity, 0); }
  clear() { this.lines.set([]); this.date.set(''); }
}
