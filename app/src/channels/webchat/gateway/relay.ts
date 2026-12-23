/**
 * The save relay (WEBCHAT_APP_PATHS_RELAY=1, only with
 * WEBCHAT_APP_PATHS_EDGE_COOKIES=1; off by default, an experiment).
 *
 * App Service's sign-in refuses a write from a sandboxed page (no Referer, no
 * cookie). So /app-open/<name>/… answers with a page of NanoClaw's own
 * (app-bar.ts) that holds the app in a sandboxed iframe; the app's shim hands
 * its writes to that page by postMessage, and it sends them same-origin. What
 * keeps it narrow:
 *
 * - It listens to its own iframe's window only (event.source), in an opaque
 *   origin, and only to a document that knows the token base it was given:
 *   another site shown in the frame does not. Answers go back on the message's
 *   own port, so to that document and no other.
 * - It sends POSTs to /apps/<name>/~<token>/ and nowhere else: checked by the
 *   script, and by the page's CSP (connect-src is that app's path only). The
 *   real method and app headers travel in the envelope paths.ts already unwraps; here only
 *   four plain headers pass.
 * - The server treats it as any request under /apps/: token, allow list,
 *   path checks, upload limit, header allow lists. Cookies and the sign-in
 *   proxy's headers are neither read nor passed on.
 * - Answers return as bytes with a few named headers; nothing of them is put
 *   in this page.
 * - The iframe never gets allow-same-origin or allow-top-navigation, and its
 *   pages carry the same sandbox in their own CSP.
 */
export const appRelayOn = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.WEBCHAT_APP_PATHS_RELAY === '1' && env.WEBCHAT_APP_PATHS_EDGE_COOKIES === '1';

/** Runs in NanoClaw's origin. Constant: its hash is the page's script-src. */
export const WRAPPER_JS = String.raw`(function(){var f=document.querySelector('iframe'),B=f.dataset.base,E=f.dataset.entry,n=0;
function clean(p){return !/%(2f|5c|2e|00)/i.test(p)&&!/[\\\x00-\x1f\x7f]/.test(p)&&!p.split('/').some(function(s){return s==='..'||s==='.'})}
addEventListener('message',function(ev){
if(ev.source!==f.contentWindow||ev.origin!=='null')return;
var d=ev.data;if(!d||typeof d!=='object'||d.k!==B)return;
if(d.nc==='at'){if(typeof d.p==='string'&&d.p.length<=2048&&/^\/(?![~\/])[\x21-\x7e]*$/.test(d.p)&&clean(d.p.split(/[?#]/)[0]))try{history.replaceState(null,'',E+d.p)}catch(e){}return}
var port=ev.ports[0];if(d.nc!=='save'||!port)return;
function no(){port.postMessage({e:1})}
if(typeof d.u!=='string'||d.u.length>16384||!(d.b instanceof ArrayBuffer)||!Array.isArray(d.h)||n>=16)return no();
var u;try{u=new URL(d.u)}catch(e){return no()}
if(u.href!==d.u||u.origin!==location.origin||u.username||u.password||u.hash||u.pathname.indexOf(B)!==0||!clean(u.pathname))return no();
var h={};for(var i=0;i<d.h.length&&i<8;i++){var k=d.h[i]&&d.h[i][0],v=d.h[i]&&d.h[i][1];if(typeof k!=='string'||!/^(accept|accept-language|content-language|content-type)$/.test(k)||typeof v!=='string'||!/^[\x20-\x7e]{0,1024}$/.test(v))return no();h[k]=v}
n++;var ac=new AbortController();port.onmessage=function(){ac.abort()};
fetch(u.pathname+u.search,{method:'POST',headers:h,body:d.b,mode:'same-origin',credentials:'same-origin',redirect:'follow',cache:'no-store',signal:ac.signal}).then(function(r){
if(r.type!=='basic'||new URL(r.url).pathname.indexOf(B)!==0)throw 0;
return r.arrayBuffer().then(function(b){var o=[];['content-type','content-disposition','content-language','cache-control','etag','last-modified','expires'].forEach(function(k){var v=r.headers.get(k);if(v!==null)o.push([k,v])});
port.postMessage({s:r.status,t:r.statusText,h:o,b:b,u:r.url,r:r.redirected},[b])})}).catch(no).then(function(){n--})});
f.addEventListener('load',function(){f.focus()});f.src=f.dataset.src+location.hash})();`;

/**
 * The app's side, inside paths.ts's shim (its P, mapped, mine, plan, addQ,
 * btype, X). Grants nothing: it asks the page above, when there is one.
 * fetch, XHR, sendBeacon and form posts to the app go that way; reads, and
 * synchronous XHR, go as before.
 */
export const RELAY_SHIM_JS = String.raw`if(window.parent!==window&&window.parent===window.top){var UP=window.parent,OR=location.origin;
function call(m,u,h,b,sig){return new Promise(function(ok,no){var p=plan(m,h,null),x=new URL(String(p?addQ(u,p.q):u),location.href);x.hash='';
var c=new MessageChannel();c.port1.onmessage=function(e){c.port1.close();var d=e.data;if(d.e)no(new TypeError('Failed to fetch'));else ok(d)};
if(sig){if(sig.aborted)return no(new DOMException('Aborted','AbortError'));sig.addEventListener('abort',function(){c.port1.postMessage(0);no(new DOMException('Aborted','AbortError'))})}
UP.postMessage({nc:'save',k:P,u:x.href,h:(p?p.h:h.map(function(q){return[String(q[0]).toLowerCase(),String(q[1])]})),b:b},OR,[c.port2,b])})}
function list(h){var a=[];h.forEach(function(v,k){a.push([k,v])});return a}
function writes(m){return !/^(GET|HEAD|OPTIONS)$/.test(m)}
function pack(b,h){var q=new Request(location.href,b==null?{method:'POST'}:{method:'POST',body:b}),t=q.headers.get('content-type');if(t&&!h.some(function(p){return String(p[0]).toLowerCase()==='content-type'}))h=h.concat([['content-type',t]]);return q.arrayBuffer().then(function(a){return{b:a,h:h}})}
var rf=window.fetch;window.fetch=function(i,o){var R=i instanceof Request,m=String((o&&o.method)||(R?i.method:'GET')).toUpperCase(),u=mapped(R?i.url:i);
if(!writes(m)||!mine(u))return rf.apply(this,arguments);
var q;try{q=R?new Request(i,o):new Request(u,o)}catch(e){return Promise.reject(e)}
return q.arrayBuffer().then(function(b){return call(m,u,list(q.headers),b,q.signal)}).then(function(d){var r=new Response(/^(204|205|304)$/.test(d.s)?null:d.b,{status:d.s,statusText:d.t,headers:d.h});Object.defineProperty(r,'url',{value:d.u});Object.defineProperty(r,'redirected',{value:d.r});return r})};
if(X){var rs=X.send,ra=X.abort,ro2=X.open;
X.open=function(){if(this.__rl){this.__rl.off=true;this.__rl=null;['readyState','status','statusText','responseURL','responseText','response','responseXML','getResponseHeader','getAllResponseHeaders'].forEach(function(k){delete this[k]},this)}return ro2.apply(this,arguments)};
X.abort=function(){var l=this.__rl;if(!l||l.off)return ra.apply(this,arguments);l.off=true;l.ac.abort();fin(this,'abort')};
X.send=function(b){var s=this.__nc,x=this;if(!s||!writes(s.m)||s.a[2]===false||!mine(s.a[1]))return rs.apply(this,arguments);
this.__nc=null;var l=this.__rl={off:false,ac:new AbortController()},tm=null;if(x.timeout)tm=setTimeout(function(){if(!l.off){l.off=true;l.ac.abort();fin(x,'timeout')}},x.timeout);
ev(x,'loadstart',0);pack(b,s.h).then(function(k){return call(s.m,s.a[1],k.h,k.b,l.ac.signal)}).then(function(d){if(l.off)return;l.off=true;clearTimeout(tm);var t=null,hm={};d.h.forEach(function(p){hm[p[0]]=p[1]});
function text(){return t===null?t=new TextDecoder().decode(d.b):t}
def(x,'status',d.s);def(x,'statusText',d.t);def(x,'responseURL',d.u);def(x,'getResponseHeader',function(k){k=String(k).toLowerCase();return Object.prototype.hasOwnProperty.call(hm,k)?hm[k]:null});
def(x,'getAllResponseHeaders',function(){return d.h.map(function(p){return p[0]+': '+p[1]+'\r\n'}).join('')});
var y=x.responseType,v;if(y==='json'){try{v=JSON.parse(text())}catch(e){v=null}}else if(y==='arraybuffer')v=d.b;else if(y==='blob')v=new Blob([d.b],{type:hm['content-type']||''});else if(y==='document')v=new DOMParser().parseFromString(text(),'text/html');else v=text();
def(x,'response',v);if(y===''||y==='text')def(x,'responseText',v);
for(var r=2;r<5;r++){def(x,'readyState',r);x.dispatchEvent(new Event('readystatechange'))}
ev(x,'progress',d.b.byteLength);ev(x,'load',d.b.byteLength);ev(x,'loadend',d.b.byteLength)}).catch(function(){if(l.off)return;l.off=true;clearTimeout(tm);fin(x,'error')})};}
function def(x,k,v){Object.defineProperty(x,k,{value:v,configurable:true})}
function ev(x,t,n){x.dispatchEvent(new ProgressEvent(t,{loaded:n,total:n,lengthComputable:n>0}))}
function fin(x,t){def(x,'readyState',4);def(x,'status',0);x.dispatchEvent(new Event('readystatechange'));ev(x,t,0);ev(x,'loadend',0)}
var rb=navigator.sendBeacon;if(rb)navigator.sendBeacon=function(u,d){var v=mapped(u);if(!mine(v))return rb.call(navigator,u,d);pack(d,[]).then(function(k){return call('POST',v,k.h,k.b)}).catch(function(){});return true};
function post(f,s){function at(n,d){return(s&&s.getAttribute('form'+n))||f.getAttribute(n)||d}
if(at('method','').toLowerCase()!=='post'||!/^(|_self)$/i.test(at('target','')))return false;var u=mapped(at('action',location.href));if(!mine(u))return false;
var d;try{d=new FormData(f,s||null)}catch(e){d=new FormData(f)}
if(at('enctype','').toLowerCase()!=='multipart/form-data'){var q=new URLSearchParams();d.forEach(function(v,k){q.append(k,typeof v==='string'?v:v.name)});d=q}
pack(d,[['accept','text/html,*/*;q=0.8']]).then(function(k){return call('POST',u,k.h,k.b)}).then(function(r){if(r.r){location.assign(r.u);return}
var t='',c='';r.h.forEach(function(p){if(p[0]==='content-type')t=p[1];if(p[0]==='content-disposition')c=p[1]});
if(/^attachment/i.test(c)){var a=document.createElement('a'),n=/filename="?([^";]+)/i.exec(c);a.href=URL.createObjectURL(new Blob([r.b],{type:t}));a.download=n?n[1]:'';a.click();return}
if(r.s===204)return;var h=new TextDecoder().decode(r.b);if(!/^text\/html/i.test(t))h='<pre>'+h.replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</pre>';document.open();document.write(h);document.close()}).catch(function(){alert('Not saved')});return true}
addEventListener('submit',function(e){if(!e.defaultPrevented&&e.target instanceof HTMLFormElement&&post(e.target,e.submitter))e.preventDefault()});
var fs=HTMLFormElement.prototype.submit;HTMLFormElement.prototype.submit=function(){if(!post(this,null))fs.call(this)};
}`;

/**
 * Also in the shim, in both modes, under NanoClaw's page: where the app is,
 * for the address bar, and links out of the app open in a new tab (the frame
 * may not leave the app).
 */
export const AT_SHIM_JS = String.raw`if(window.parent!==window&&window.parent===window.top){var UP=window.parent,OR=location.origin;
function here(){var h=location.href,i=h.indexOf(P);if(i>0)UP.postMessage({nc:'at',k:P,p:h.slice(i+P.length-1)},OR)}
['pushState','replaceState'].forEach(function(k){var o=history[k];history[k]=function(){var r=o.apply(this,arguments);here();return r}});addEventListener('popstate',here);addEventListener('hashchange',here);here();
addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a[href]');if(a&&!e.defaultPrevented&&!a.target&&/^https?:$/.test(a.protocol)&&!mine(mapped(a.href))){a.target='_blank';a.rel='noopener'}});
}`;
