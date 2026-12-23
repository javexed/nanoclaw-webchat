/**
 * NanoClaw's own page around an app, at /app-open/<name>/: the app in a
 * sandboxed iframe, so the app's token never shows in the address bar or the
 * history, and a small corner tag that links home. The iframe's writes go by
 * the save relay (relay.ts) when that is on; without it, the page only keeps
 * the address bar in step. The app can't reach, cover or drive this page: it
 * has no allow-same-origin, no allow-top-navigation and no fullscreen.
 */
import { createHash } from 'crypto';

import { WRAPPER_JS } from './relay.js';

/** The save relay off: where the app is, for the address bar. Nothing to relay. */
export const FRAME_JS = String.raw`(function(){var f=document.querySelector('iframe'),B=f.dataset.base,E=f.dataset.entry;
function clean(p){return !/%(2f|5c|2e|00)/i.test(p)&&!/[\\\x00-\x1f\x7f]/.test(p)&&!p.split('/').some(function(s){return s==='..'||s==='.'})}
addEventListener('message',function(ev){var d=ev.data;
if(ev.source!==f.contentWindow||ev.origin!=='null'||!d||typeof d!=='object'||d.k!==B||d.nc!=='at')return;
if(typeof d.p==='string'&&d.p.length<=2048&&/^\/(?![~\/])[\x21-\x7e]*$/.test(d.p)&&clean(d.p.split(/[?#]/)[0]))try{history.replaceState(null,'',E+d.p)}catch(e){}});
f.addEventListener('load',function(){f.focus()});f.src=f.dataset.src+location.hash})();`;

const STYLE = `
:root{--bg:#1a1d24;--text:#e7e9ed;--border:#2c313b;--accent:#5cb8f0;color-scheme:dark}
@media (prefers-color-scheme:light){:root{--bg:#fff;--text:#1b1f24;--border:#d9dee5;--accent:#1f6fd1;color-scheme:light}}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;background:var(--bg);color:var(--text);font:13px/1.3 system-ui,-apple-system,sans-serif}
header{flex:none;display:flex;gap:12px;align-items:center;min-height:36px;padding:0 12px;border-bottom:1px solid var(--border);white-space:nowrap}
iframe{flex:1;min-height:0;width:100%;border:0;background:#fff;color-scheme:normal}
header.tag{position:fixed;left:8px;bottom:8px;z-index:1;min-height:0;max-width:calc(100vw - 16px);padding:0;border:1px solid var(--border);border-radius:999px;background:var(--bg);opacity:.85;font-size:12px;box-shadow:0 1px 4px rgba(0,0,0,.25)}
header.tag:hover,header.tag:focus-within{opacity:1}
header.tag a{display:block;padding:3px 10px;color:var(--text);text-decoration:none;overflow:hidden;text-overflow:ellipsis}
header.tag a:focus-visible{outline:3px solid var(--accent);outline-offset:2px;border-radius:999px}
@media (pointer:coarse){header.tag a{padding:8px 12px}}
@media print{header.tag{display:none}}
`;
const sha = (s: string): string => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
const HASH = {
  style: sha(STYLE),
  relay: sha(WRAPPER_JS),
  frame: sha(FRAME_JS),
};
const FRAME_SCRIPT = { relay: WRAPPER_JS, frame: FRAME_JS } as const;
/** What the page's own script does with the frame: relay its writes, or only follow where it is. */
export type FrameKind = keyof typeof FRAME_SCRIPT;

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * `origin`: NanoClaw's own as the person sees it. The page can load this
 * app's path only, and reach it (the relay) only when it needs to.
 */
export const appPageCsp = (origin: string, name: string, kind: FrameKind): string =>
  `default-src 'none'; script-src ${HASH[kind]}; style-src ${HASH.style}; ` +
  `frame-src ${origin}/apps/${name}/; connect-src ${kind === 'frame' ? "'none'" : `${origin}/apps/${name}/`}; ` +
  `base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

export interface AppPage {
  name: string;
  /** /apps/<name>/~<token>. */
  base: string;
  /** Where in the app, with its query. */
  rest: string;
  /** The app's own CSP sandbox tokens. */
  sandbox: string;
  /** Whether the save relay is on (relay.ts). */
  relay: boolean;
}

/** The page's own script for the frame. */
export const frameKind = (o: Pick<AppPage, 'relay'>): FrameKind => (o.relay ? 'relay' : 'frame');

export function appPage(o: AppPage): string {
  const name = esc(o.name);
  // A small corner tag, not a strip. It marks the page as an agent's app (it
  // is on NanoClaw's own address, so it could otherwise pass for a NanoClaw
  // screen) and links home. Fixed, so it can cover a corner of the app;
  // bottom-left, faded until hovered.
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${name}</title><style>${STYLE}</style></head><body>` +
    `<header class="tag"><a href="/" title="Back to NanoClaw">${name} · NanoClaw</a></header>` +
    `<iframe title="${name}" sandbox="${esc(o.sandbox)}" allow="clipboard-write" ` +
    `data-base="${esc(o.base)}/" data-entry="/app-open/${name}" data-src="${esc(o.base + o.rest)}"></iframe>` +
    `<script>${FRAME_SCRIPT[frameKind(o)]}</script></body></html>`
  );
}
