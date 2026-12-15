import { createRoot } from 'react-dom/client';
import '@xdev-asia/ui/styles.css';
import './app.css';
import { App } from './ui/App';

// No StrictMode: the page trades a one-time code on start, and a second mount would trade it again.
createRoot(document.getElementById('root')!).render(<App />);
