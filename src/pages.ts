import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';
@Component({
  imports: [RouterLink],
  template: `
    <section class="hero">
      <div class="hero-box"><h1>Welcome to<br>Dock of the Bay Seafood</h1><a class="button" routerLink="/order">See prices & request pickup</a><a class="hero-phone" href="tel:4109915331">Or call 410-991-5331</a></div>
    </section>
    <section class="intro wrap">
      <img class="stand-photo" src="/media/store_image.jpg" alt="The Dock of the Bay seafood stand" width="600" height="400">
      <div><p>Dock of the Bay Seafood has been catching and selling fresh seafood out of southern Maryland since 1982.</p><p>We sell regular and jumbo male crabs and female crabs by the dozen or bushel, soft crabs by the dozen, and J.O. Crab Spice.</p><a class="text-link" routerLink="/location">Location</a></div>
    </section>
    <section class="pickup-note wrap"><div><h2>Pickup orders</h2><p>Choose from the daily list and send a pickup request. We'll call to confirm your order, availability, and pickup details. Pay at the stand when you collect it.</p></div><a class="button" routerLink="/order">Prices & pickup orders</a></section>
    <section class="mailing wrap"><h2>Sign Up for our Mailing List</h2><form action="https://squareup.com/outreach/Da4Ly3/subscribe" method="POST" target="_blank"><label for="mail">Email address</label><div class="inline-form"><input id="mail" name="email_address" type="email" autocomplete="email" placeholder="you@example.com" required><input type="hidden" name="embed" value="true"><button>Join the mailing list</button></div></form></section>
  `
})
export class Home {}
@Component({
  template: `
    <section class="page-heading wrap"><h1>Location</h1><p>4 Friendship Road, Friendship, MD 20758</p></section>
    <section class="visit wrap"><div><p>We are located on Friendship Road, just off the traffic circle (at the intersection of Route 2 and Friendship Road). The truck is adjacent to the Friendship Post Office.</p><p>Call for current hours and availability.</p><a class="button" href="https://www.google.com/maps/search/?api=1&query=4+Friendship+Road+Friendship+MD+20758" target="_blank" rel="noopener">Open directions</a><p><a href="tel:4109915331">410-991-5331</a></p><h3>Order pickup</h3><p>Bring your order reference and wait for our phone confirmation before making the trip.</p></div><img src="/media/store_image.jpg" alt="Our roadside seafood stand" width="600" height="450"></section>
    <section class="photo-strip wrap"><img src="/media/bill.jpeg" alt="Bill at the stand" loading="lazy"><img src="/media/bushel.JPG" alt="A bushel of Maryland blue crabs" loading="lazy"><img src="/media/dad_old.JPG" alt="A photo from the family's waterman history" loading="lazy"></section>
  `
})
export class Visit {}
@Component({ template: `
  <section class="page-heading wrap"><h1>Pictures</h1></section>
  <div class="gallery wrap"><figure><img src="/media/bushel.JPG" alt="A bushel of Maryland crabs"></figure><figure><img src="/media/bill.jpeg" alt="Bill at work"></figure><figure><img src="/media/store_image.jpg" alt="The seafood stand"></figure><figure><img src="/media/dad_old.JPG" alt="Family photo from years on the water"></figure></div>
` })
export class Photos {}
