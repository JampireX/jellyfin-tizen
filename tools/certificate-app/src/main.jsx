import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles/global.css';
import './styles/app.css';
import App from './App.jsx';
import { getLanguage } from './lib/i18n.js';
import { applySystemTheme } from './lib/theme.js';

const EDITABLE = 'input, textarea, .selectable';

// No browser context menu or drag outside of text
document.addEventListener('contextmenu', (event) => {
  if (!(event.target && event.target.closest && event.target.closest(EDITABLE))) event.preventDefault();
});
document.addEventListener('dragstart', (event) => {
  if (!(event.target && event.target.closest && event.target.closest(EDITABLE))) event.preventDefault();
});

document.documentElement.lang = getLanguage();
applySystemTheme();
createRoot(document.getElementById('root')).render(<App />);
