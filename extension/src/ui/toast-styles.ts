/**
 * Self-contained stylesheet for the injected toast (inlined into the toast bundle; no external fetch).
 * Token values mirror ui/tokens.css; `test/ui-tokens.test.ts` keeps them in sync.
 */
export const TOAST_TOKENS_LIGHT = `
  --bs-bg: #ffffff;
  --bs-surface: #f5f6f8;
  --bs-raised: #ffffff;
  --bs-ink: #17202a;
  --bs-muted: #55606d;
  --bs-line: #e0e4e9;
  --bs-control: #8a939e;
  --bs-primary: #0e6a64;
  --bs-primary-hover: #0a5550;
  --bs-on-primary: #ffffff;
  --bs-primary-soft: #e2f1ef;
  --bs-focus: #0e6a64;
  --bs-positive: #1c6a2e;
  --bs-caution: #855500;
  --bs-negative: #a2262b;
  --bs-shadow: 0 8px 28px rgb(16 24 32 / 18%), 0 1px 3px rgb(16 24 32 / 12%);
`;

export const TOAST_TOKENS_DARK = `
  --bs-bg: #12171d;
  --bs-surface: #1a2129;
  --bs-raised: #212a34;
  --bs-ink: #e7ecf1;
  --bs-muted: #a3aebb;
  --bs-line: #2f3944;
  --bs-control: #6b7886;
  --bs-primary: #5ec3b9;
  --bs-primary-hover: #7fd2c9;
  --bs-on-primary: #0a1c1a;
  --bs-primary-soft: #173230;
  --bs-focus: #5ec3b9;
  --bs-positive: #7dd298;
  --bs-caution: #e4b35a;
  --bs-negative: #ff8a84;
  --bs-shadow: 0 8px 28px rgb(0 0 0 / 45%), 0 1px 3px rgb(0 0 0 / 35%);
`;

export const TOAST_CSS = `
:host {
  all: initial !important;
  position: fixed !important;
  inset: auto 16px 16px auto !important;
  z-index: 2147483647 !important;
  display: block !important;
  width: min(340px, calc(100vw - 32px)) !important;
  contain: layout style;
  ${TOAST_TOKENS_LIGHT}
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :host { ${TOAST_TOKENS_DARK} color-scheme: dark; }
}
* { box-sizing: border-box; }
.toast {
  font: 13px/1.45 system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  color: var(--bs-ink);
  background: var(--bs-raised);
  border: 1px solid var(--bs-line);
  border-radius: 12px;
  box-shadow: var(--bs-shadow);
  max-height: min(70vh, 560px);
  overflow: auto;
  overscroll-behavior: contain;
  overflow-wrap: anywhere;
  text-align: start;
  animation: bs-in 180ms cubic-bezier(0.2, 0.7, 0.2, 1) both;
}
@keyframes bs-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .toast { animation: none; } }
.head {
  position: sticky; top: 0; z-index: 1;
  display: flex; align-items: flex-start; gap: 8px;
  padding: 12px 8px 10px 14px;
  background: var(--bs-raised);
  border-bottom: 1px solid var(--bs-line);
}
.mark { flex: none; width: 20px; height: 20px; margin-top: 1px; }
.mark-bg { fill: var(--bs-primary); }
.mark-fg { fill: none; stroke: var(--bs-on-primary); stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
.title { flex: 1; margin: 0; font-size: 14px; font-weight: 650; line-height: 1.35; }
.close {
  flex: none; display: inline-grid; place-items: center;
  width: 28px; height: 28px; margin: -4px 0 0; padding: 0;
  border: 0; border-radius: 6px; background: transparent; color: var(--bs-muted);
  font: inherit; font-size: 18px; line-height: 1; cursor: pointer;
}
.close:hover { background: var(--bs-surface); color: var(--bs-ink); }
.group { padding: 10px 14px 12px; border-top: 1px solid var(--bs-line); }
.group:first-of-type { border-top: 0; }
.platform {
  display: flex; align-items: center; gap: 6px; margin: 0 0 6px;
  font-size: 11px; font-weight: 650; letter-spacing: 0.02em; color: var(--bs-muted);
}
.dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--accent, var(--bs-control)); }
ul { list-style: none; margin: 0; padding: 0; }
.offer { padding: 8px 0 8px 10px; border-left: 3px solid var(--accent, var(--bs-control)); margin: 0 0 6px; }
.offer:last-child { margin-bottom: 0; }
.merchant { margin: 0; font-weight: 650; }
.benefit { margin: 1px 0 0; }
.state { margin: 3px 0 0; font-size: 11px; font-weight: 600; color: var(--bs-muted); }
.state[data-state='orderable'] { color: var(--bs-positive); }
.state[data-state='unconfirmed'], .state[data-state='not_yet_open'] { color: var(--bs-caution); }
.state[data-state='sold_out'], .state[data-state='closed'] { color: var(--bs-negative); }
.note { margin: 3px 0 0; font-size: 11px; color: var(--bs-muted); }
.link {
  padding: 0; border: 0; background: none; color: var(--bs-primary); font: inherit; font-size: 11px;
  text-decoration: underline; text-underline-offset: 2px; cursor: pointer;
}
.actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.btn {
  min-height: 28px; padding: 3px 12px; border-radius: 999px; cursor: pointer;
  font: inherit; font-size: 12px; font-weight: 600;
  border: 1px solid var(--bs-control); background: var(--bs-raised); color: var(--bs-ink);
}
.btn:hover { background: var(--bs-surface); }
.btn.primary { background: var(--bs-primary); border-color: var(--bs-primary); color: var(--bs-on-primary); }
.btn.primary:hover { background: var(--bs-primary-hover); border-color: var(--bs-primary-hover); }
.btn[aria-pressed='true'] { background: var(--bs-primary-soft); border-color: var(--bs-primary); color: var(--bs-ink); }
.more, .msg { margin: 8px 0 0; font-size: 11px; color: var(--bs-muted); }
.msg:empty { display: none; }
:focus-visible { outline: 2px solid var(--bs-focus); outline-offset: 2px; }
@media (pointer: coarse) { .btn, .close { min-height: 44px; } .close { width: 44px; } }
@media (forced-colors: active) {
  .toast { border-color: CanvasText; }
  .offer { border-left-color: CanvasText; }
  .btn, .close { border: 1px solid ButtonText; }
  :focus-visible { outline-color: Highlight; }
}
`;
