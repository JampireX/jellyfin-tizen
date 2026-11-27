import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

// Errors of the Rust commands are messages: { code, params, text }
function toMessage(err) {
  if (err && typeof err === 'object' && typeof err.code === 'string') return err;
  const text = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err);
  return { code: 'internal', params: { detail: text }, text: `Internal error: ${text}` };
}

export function invoke(cmd, args) {
  return new Promise((resolve, reject) => {
    let call;
    try {
      call = tauriInvoke(cmd, args || {});
    } catch (err) {
      reject(toMessage(err));
      return;
    }
    call.then(resolve, (err) => reject(toMessage(err)));
  });
}

export function on(event, handler) {
  let unlisten = null;
  let cancelled = false;
  listen(event, (ev) => {
    if (!cancelled) handler(ev.payload, ev);
  }).then(
    (fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    },
    () => {},
  );
  return () => {
    cancelled = true;
    if (unlisten) {
      unlisten();
      unlisten = null;
    }
  };
}

function copyTextLegacy(value) {
  if (typeof document === 'undefined' || !document.body) return false;
  const area = document.createElement('textarea');
  area.value = value;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.left = '0';
  area.style.opacity = '0';
  document.body.appendChild(area);
  let ok = false;
  try {
    area.focus();
    area.select();
    ok = document.execCommand('copy') === true;
  } catch (_) {
    ok = false;
  }
  document.body.removeChild(area);
  return ok;
}

export function copyText(text) {
  const value = text == null ? '' : String(text);
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null;
  if (!clipboard || typeof clipboard.writeText !== 'function') return Promise.resolve(copyTextLegacy(value));
  return clipboard.writeText(value).then(
    () => true,
    () => copyTextLegacy(value),
  );
}
