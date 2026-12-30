import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import './index.css';
import App from './App.tsx';
import { canonicalHandover, isInstalledApp } from './lib/canonicalOrigin';

// Decided before the app mounts: App reads and strips a ?url= / #url= payload
// on first render, and the handover has to carry it across untouched.
const handover = canonicalHandover({
  location: window.location,
  online: navigator.onLine,
  installed: isInstalledApp(),
});

if (handover) {
  window.location.replace(handover);
} else {
  registerSW({ immediate: true });

  createRoot(document.getElementById('root')!).render(
    <App />,
  );
}
