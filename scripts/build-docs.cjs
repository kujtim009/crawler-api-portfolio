// API.md is the canonical reference. Only trusted repository Markdown is rendered.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const escape = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function main() {
  const {Marked} = await import('marked');
  const headings = [], ids = new Set();
  const marked = new Marked({gfm:true});
  marked.use({renderer:{
    heading({tokens, depth}) {
      const text = this.parser.parseInline(tokens);
      const label = text.replace(/<[^>]*>/g, '');
      const base = label.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
      let id = base, n=1; while(ids.has(id)) id=base+'-'+(++n); ids.add(id);
      if(depth===2) headings.push({id,label});
      return `<h${depth} id="${id}">${text}${depth>1?`<a class="permalink" href="#${id}" aria-label="Link to ${escape(label)}">#</a>`:''}</h${depth}>\n`;
    },
    code({text,lang}) {
      return `<div class="code-block"><div class="code-toolbar"><span>${escape(lang||'text')}</span><button type="button" class="copy" aria-label="Copy code example">Copy</button></div><pre tabindex="0"><code data-language="${escape(lang||'text')}">${escape(text)}</code></pre></div>\n`;
    },
    table(token) {const table=this.constructor.prototype.table.call(this,token);return `<div class="table-wrap" tabindex="0" role="region" aria-label="Scrollable reference table">${table}</div>`;}
  }});
  let content=marked.parse(fs.readFileSync(path.join(root,'API.md'),'utf8'));
  let opened=false;
  content=content.replace(/<h2 id="([^"]+)">/g,(_,id)=>{const prefix=opened?'</section>\n':'';opened=true;return `${prefix}<section aria-labelledby="${id}" data-section="${id}"><h2 id="${id}">`});
  if(opened)content+='</section>';
  const nav=headings.map(h=>`<a href="#${h.id}">${escape(h.label)}</a>`).join('\n');
  const output=fs.readFileSync(path.join(__dirname,'docs-template.html'),'utf8').replace(/\r\n/g,'\n').replace('{{NAV}}',()=>nav).replace('{{CONTENT}}',()=>content);
  const target=path.join(root,'src/public/docs.html');
  if(process.argv.includes('--check')) {if(fs.readFileSync(target,'utf8').replace(/\r\n/g,'\n')!==output)throw new Error('Docs are stale. Run npm run docs:build.');}
  else fs.writeFileSync(target,output);
  console.log(`Docs: ${headings.length} sections ${process.argv.includes('--check')?'verified':'generated'}`);
}
main().catch(e=>{console.error(e);process.exitCode=1});
