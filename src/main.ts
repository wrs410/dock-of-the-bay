import { bootstrapApplication } from '@angular/platform-browser';
import { provideRouter, Routes, withInMemoryScrolling } from '@angular/router';
import { App } from './shell';
import { Home, Visit, Photos } from './pages';
import { Shop } from './shop';

const routes: Routes = [
  { path: '', component: Home },
  { path: 'order', component: Shop },
  { path: 'location', component: Visit },
  { path: 'pictures', component: Photos },
  { path: 'admin', loadComponent: () => import('./admin').then(x => x.Admin) },
  { path: '**', redirectTo: '' }
];
bootstrapApplication(App, { providers: [provideRouter(routes, withInMemoryScrolling({ scrollPositionRestoration: 'enabled', anchorScrolling: 'enabled' }))] }).catch(console.error);
