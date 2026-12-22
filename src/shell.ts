import { Component, inject, signal } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { Basket } from './api';
@Component({
  selector: 'app-root', imports: [RouterLink, RouterLinkActive, RouterOutlet],
  template: `
    <a class="skip" href="#main">Skip to content</a>
    <header class="site-header">
      <a class="brand" routerLink="/" aria-label="Dock of the Bay Seafood home" (click)="open.set(false)">
        <img src="/media/cra-sign-icon.png" alt="Dock of the Bay Seafood crab logo" width="175" height="132">
        <span>Dock of the Bay <small>SEAFOOD</small></span>
      </a>
      <button class="menu-toggle secondary" (click)="open.set(!open())" [attr.aria-expanded]="open()" aria-controls="main-nav">☰ <span>Menu</span></button>
      <nav id="main-nav" aria-label="Main navigation" [class.open]="open()" (click)="open.set(false)">
        <a routerLink="/" routerLinkActive="selected" [routerLinkActiveOptions]="{exact:true}">HOME</a>
        <a routerLink="/order" routerLinkActive="selected">PRICES & ORDER @if (basket.count()) { <span class="basket-count">{{basket.count()}}</span> }</a>
        <a routerLink="/location" routerLinkActive="selected">LOCATION</a>
        <a routerLink="/pictures" routerLinkActive="selected">PICTURES</a>
        <a href="tel:4109915331">CONTACT</a>
        <a class="facebook" href="https://www.facebook.com/BillScerbocrabtruck" aria-label="Our Facebook page"><img src="/media/fb.png" width="28" height="28" alt="Facebook"></a>
      </nav>
    </header>
    <main id="main"><router-outlet /></main>
    <footer>
      <div class="footer-content">
        <div><h3>Phone</h3><a href="tel:4109915331">410-991-5331</a></div>
        <div><h3>Address</h3><p>4 Friendship Road<br>Friendship, MD 20758</p><a routerLink="/location">Directions</a></div>
        <div><h3>Store Hours</h3><p>Please call for current hours.</p><a href="https://www.facebook.com/BillScerbocrabtruck">Facebook</a></div>
      </div>
      <div class="footer-bottom"><span>© {{year}} Dock of the Bay Seafood</span><a routerLink="/admin">Stand admin</a></div>
    </footer>
  `
})
export class App { open = signal(false); basket = inject(Basket); year = new Date().getFullYear(); }
