/* Parse one Bash cURL command as data. Never evaluate a shell or read files. */
(function (root) {
  function tokenize(text) {
    const tokens = []; let value = '', started = false, quote = null;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quote === "'") { if (c === "'") quote = null; else value += c; continue; }
      if (quote === 'ansi') {
        if (c === "'") { quote = null; continue; }
        if (c !== '\\') { value += c; continue; }
        const next = text[++i]; const escapes = {n:'\n', r:'\r', t:'\t', '\\':'\\', "'":"'", '"':'"'};
        if (!(next in escapes)) throw Error('Unsupported Bash escape in $\'...\'. Use literal text instead.');
        value += escapes[next]; continue;
      }
      if (c === '\\') {
        const next = text[++i];
        if (next === undefined) throw Error('Incomplete backslash escape.');
        if (next === '\n') continue;
        if (next === '\r' && text[i+1] === '\n') { i++; continue; }
        if (quote === '"' && !['$', '`', '"', '\\'].includes(next)) value += '\\';
        value += next; started = true; continue;
      }
      if (quote === '"') {
        if (c === '"') quote = null;
        else { if (c === '$' || c === '`') throw Error('Shell expansion is not supported. Paste a literal request.'); value += c; }
        continue;
      }
      if (c === '$' && text[i+1] === "'") { quote = 'ansi'; i++; started = true; continue; }
      if (c === "'" || c === '"') { quote = c; started = true; continue; }
      if (';|&<>`$()'.includes(c)) throw Error('Shell operators/expansion are not supported. Quote the URL and paste only one cURL command.');
      if (/\s/.test(c)) { if (started) { tokens.push(value); value = ''; started = false; } }
      else { value += c; started = true; }
    }
    if (quote) throw Error('Unclosed quote in cURL command.');
    if (started) tokens.push(value);
    return tokens;
  }
  function parseCurl(text) {
    if (text.length > 1500000) throw Error('cURL input is too large.');
    const args = tokenize(text.trim());
    if (!['curl','curl.exe'].includes(args.shift())) throw Error('Paste a command starting with curl (Copy as cURL — Bash).');
    let url, method, get = false, head = false, jsonBody = false; const headers = {}, data = [], warnings = [];
    const header = (name, value) => {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n]/.test(value)) throw Error('Invalid header name or value.');
      if (Object.keys(headers).some(k => k.toLowerCase() === name.toLowerCase())) throw Error('Duplicate header '+name+' cannot be represented faithfully; combine it before importing.');
      Object.defineProperty(headers, name, {value, enumerable:true, writable:true, configurable:true});
    };
    const setUrl = value => { if (url !== undefined) throw Error('Only one target URL is supported.'); url = value; };
    for (let i = 0; i < args.length; i++) {
      let option = args[i], inline;
      if (option.startsWith('--') && option.includes('=')) { const pos=option.indexOf('='); inline=option.slice(pos+1); option=option.slice(0,pos); }
      else if (/^-[XHdbAe].+/.test(option)) { inline=option.slice(2); option=option.slice(0,2); }
      const val = () => { const v = inline !== undefined ? inline : args[++i]; if (v === undefined) throw Error('Missing value for '+option); return v; };
      if (option === '--url') setUrl(val());
      else if (option === '-X' || option === '--request') method = val().toUpperCase();
      else if (option === '-G' || option === '--get') get = true;
      else if (option === '-I' || option === '--head') head = true;
      else if (option === '-H' || option === '--header') {
        const h = val(); const colon = h.indexOf(':');
        if (colon < 1) throw Error('Only literal Name: value headers are supported (no header files/removal directives).');
        const name=h.slice(0,colon).trim(), value=h.slice(colon+1).trim();
        if (!value) throw Error('Empty/header-removal directives are not supported.');
        header(name,value);
      } else if (['-d','--data','--data-raw','--data-binary','--data-urlencode','--json'].includes(option)) {
        let v = val();
        if (option !== '--data-raw' && (v.startsWith('@') || (option === '--data-urlencode' && /^[^=]*@/.test(v)))) throw Error('File-backed data is not supported. Paste the body contents instead.');
        if (option === '--data-urlencode') { const eq=v.indexOf('='); v=eq<0 ? encodeURIComponent(v) : v.slice(0,eq+1)+encodeURIComponent(v.slice(eq+1)); }
        if (data.length && (jsonBody || option === '--json')) throw Error('Multiple or mixed --json body options are not supported; combine the JSON body first.');
        if (option === '--json') jsonBody = true;
        data.push(v);
        if (option === '--json') { if (!Object.keys(headers).some(k=>k.toLowerCase()==='content-type')) header('Content-Type','application/json'); if (!Object.keys(headers).some(k=>k.toLowerCase()==='accept')) header('Accept','application/json'); }
      } else if (option === '-b' || option === '--cookie') {
        const v=val(); if (!v.includes('=') || v.startsWith('@')) throw Error('Cookie files are not supported; use literal name=value cookies.'); header('Cookie',v);
      } else if (option === '-A' || option === '--user-agent') header('User-Agent',val());
      else if (option === '-e' || option === '--referer') header('Referer',val());
      else if (['--compressed','-L','--location','-s','--silent','-S','--show-error','-i','--include','--http1.1','--http2'].includes(option)) warnings.push(option+' is not imported; crawler transport/redirect settings apply.');
      else if (option === '--') { for (i++;i<args.length;i++) setUrl(args[i]); }
      else if (option.startsWith('-')) throw Error('Unsupported cURL option '+option+'. It was not silently ignored.');
      else setUrl(option);
    }
    let parsed; try { parsed=new URL(url); } catch { throw Error('A valid target URL is required.'); }
    if (!['https:','http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw Error('Use an HTTP(S) URL without embedded credentials.');
    method = method || (head ? 'HEAD' : get ? 'GET' : data.length ? 'POST' : 'GET');
    if (!['GET','POST','PUT','PATCH','DELETE','HEAD'].includes(method)) throw Error('Unsupported method '+method);
    let body = data.length ? data.join('&') : undefined;
    if (get && body !== undefined) {
      const hash=url.indexOf('#'), fragment=hash<0?'':url.slice(hash); if(hash>=0)url=url.slice(0,hash);
      url += (url.includes('?') ? (/[?&]$/.test(url)?'':'&') : '?') + body + fragment; body=undefined;
    }
    if (body !== undefined && !['POST','PUT','PATCH'].includes(method)) throw Error('The crawler supports request bodies only with POST, PUT or PATCH.');
    if (body !== undefined && !Object.keys(headers).some(k=>k.toLowerCase()==='content-type')) header('Content-Type','application/x-www-form-urlencoded');
    const request={url,method,headers,render:{mode:'never'},cache:{enabled:false}};
    if (body !== undefined) request.body=body;
    return {request,warnings};
  }
  if (typeof module === 'object' && module.exports) module.exports = {parseCurl};
  else root.parseCurl = parseCurl;
})(typeof window !== 'undefined' ? window : globalThis);
