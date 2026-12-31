import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { AuthProvider } from './lib/auth';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <App />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
// the scripts loaded: a later version change may retry again (index.html)
try { sessionStorage.removeItem('jj_asset_retry'); } catch { /* storage blocked */ }

// a tab opened before a new version went live asks for page code that the new version renamed: reload once
window.addEventListener('vite:preloadError', e => {
  try {
    if (sessionStorage.getItem('jj_chunk_reload')) return;      // reloaded already: let the error show
    sessionStorage.setItem('jj_chunk_reload', '1');
  } catch { return; }
  e.preventDefault();
  location.reload();
});
setTimeout(() => { try { sessionStorage.removeItem('jj_chunk_reload'); } catch { /* storage blocked */ } }, 10_000);
