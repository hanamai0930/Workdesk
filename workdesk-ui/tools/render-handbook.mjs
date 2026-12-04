// Render the local Markdown editions to four linked pages without a browser-side server.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const [sourceName, outputName] = process.argv.slice(2);
if (!sourceName || !outputName) throw Error('Usage: node render-handbook.mjs USER_GUIDE.md OUTPUT.html');
const source = path.resolve(sourceName);
const output = path.resolve(outputName);
const docs = path.dirname(source);
const volumes = [
  {key:'about', label:'认识 Workdesk', ordinal:'第一层', blurb:'了解工作台、模型伙伴与项目的关系。'},
  {key:'use', label:'使用 Workdesk', ordinal:'第二层', blurb:'从第一次连接，读到任务交付与故障恢复。'},
  {key:'inside', label:'架构与原理', ordinal:'第三层', blurb:'沿一次实际操作，找到接口、执行者与源码。'},
].map(v => ({...v, source:path.join(docs,'handbook',v.key+'.md'), output:path.join(path.dirname(output),'handbook',v.key+'.html')}));
const cover = {key:'home',label:'封面',source,output};
const books = [cover,...volumes];
const css = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)),'handbook.css'),'utf8');
const artwork = path.join(docs,'assets','handbook','cover.png');
if (!fs.existsSync(artwork)) throw Error('Missing cover image: '+artwork);

const logo = fs.readFileSync(new URL('../static/icon.svg', import.meta.url)).toString('base64');
const e = React.createElement;
const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const relativeUrl = (from,to) => path.relative(path.dirname(from),to).split(path.sep).map(encodeURIComponent).join('/');
const fragment = id => '#'+encodeURIComponent(id);
const nodeText = node => node.value ?? node.alt ?? (node.children || []).map(nodeText).join('');
// Reserve each screenshot's aspect ratio before lazy loading so later chapter links stay in place.
function imageDimensions(file) {
  if (!/\.png$/i.test(file)) return {};
  const fd=fs.openSync(file,'r');
  try {
    const header=Buffer.alloc(24);
    if (fs.readSync(fd,header,0,24,0)!==24 || header.toString('ascii',12,16)!=='IHDR') throw Error('Invalid PNG: '+file);
    return {width:header.readUInt32BE(16),height:header.readUInt32BE(20)};
  } finally { fs.closeSync(fd); }
}
function explicitAnchor(node) {
  const raw = node.type === 'html' ? node.value : node.type === 'paragraph' && node.children.every(c=>c.type==='html') ? nodeText(node) : '';
  return raw.trim().match(/^<a\s+id=(["'])([^"'<>#\s]+)\1\s*><\/a>$/i)?.[2];
}

// Parse real headings so code samples and block quotes retain their original hierarchy.
function readBook(book) {
  // The HTML sidebar supplies the Markdown edition's chapter navigation.
  const md = fs.readFileSync(book.source,'utf8').replace(/^\uFEFF/,'').replace(/<!-- md-navigation -->[\s\S]*?<!-- end-md-navigation -->/g,'');
  book.chapters = [];
  book.intro = [];
  book.definitions = [];
  book.ids = new Set(['contents',book.key]);
  let pending = '';
  const collect = () => tree => {
    let nodes = book.intro;
    for (const node of tree.children) {
      const anchor = explicitAnchor(node);
      if (anchor) { pending = anchor; continue; }
      if (node.type === 'definition' || node.type === 'footnoteDefinition') {
        book.definitions.push(node);
        continue;
      }
      if (node.type === 'heading') {
        const title = nodeText(node).trim();
        if (node.depth === 1 && !book.title) {
          book.title = title;
          if (pending && pending !== book.key) {
            book.ids.add(pending);
            book.titleAnchor = pending;
          }
          pending='';
          continue;
        }
        if (node.depth === 2 || node.depth === 3) {
          const chapter = book.chapters.at(-1);
          const fallback = node.depth === 2 ? 'chapter-'+(book.chapters.length+1) : 'section-'+book.chapters.length+'-'+((chapter?.sections.length||0)+1);
          const id = pending || fallback;
          if (book.ids.has(id)) throw Error(book.source+': duplicate or reserved anchor '+id);
          book.ids.add(id);
          if (node.depth === 2) {
            const current = {id,title,nodes:[],sections:[]};
            book.chapters.push(current);
            nodes = current.nodes;
            pending='';
            continue;
          }
          if (chapter) chapter.sections.push({id,title});
          node.data={...node.data,hProperties:{...node.data?.hProperties,id}};
        }
      }
      if (pending && node.type !== 'heading') throw Error(book.source+': anchor should precede heading: '+pending);
      pending='';
      nodes.push(node);
    }
    tree.children=[];
  };
  renderToStaticMarkup(e(Markdown,{remarkPlugins:[remarkGfm,collect]},md));
  if (!book.title || (book!==cover && !book.chapters.length)) throw Error('Expected a volume title and chapters in '+book.source);
}
books.forEach(readBook);

function bookUrl(from,to,id='') {
  return (from===to && id ? '' : relativeUrl(from.output,to.output))+(id?fragment(id):'');
}
function linkUrl(book,href='') {
  if (!href || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) return href;
  const [file,hash=''] = href.split('#',2);
  if (!file) {
    if (!hash) return href;
    const id=decodeURIComponent(hash);
    if (book.ids.has(id)) return fragment(id);
    const matches=books.filter(b=>b.ids.has(id));
    return matches.length===1 ? bookUrl(book,matches[0],id) : href;
  }
  const local = path.resolve(path.dirname(book.source), decodeURIComponent(file));
  const target = books.find(b=>b.source===local || b.output===local);
  return (target ? relativeUrl(book.output,target.output) : relativeUrl(book.output,local))+(hash?'#'+hash:'');
}
function renderNodes(book,nodes) {
  const useNodes = () => tree => {tree.children=[...nodes,...book.definitions];};
  const components={
    a:({href,children})=>e('a',{href:linkUrl(book,href)},children),
    table:({children})=>e('div',{className:'table-scroll',tabIndex:0},e('table',null,children)),
    img:({src,alt=''})=>{
      if (!src || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(src)) throw Error('Expected local screenshot: '+src);
      const file=path.resolve(path.dirname(book.source),decodeURIComponent(src));
      const rel=path.relative(path.join(docs,'assets','handbook'),file);
      if(rel.startsWith('..'+path.sep) || path.isAbsolute(rel) || !/\.(png|jpe?g|webp|gif)$/i.test(file) || !fs.existsSync(file)) throw Error(book.source+': missing or unsupported local image '+src);
      if(book===cover && file===artwork) {
        return e('button',{type:'button',className:'zoom cover-plate','aria-label':'放大封面图'},
          e('img',{className:'cover-art',src:relativeUrl(book.output,file),alt,...imageDimensions(file)}));
      }
      return e('span',{className:'figure'},e('button',{type:'button',className:'zoom','aria-label':'放大图片 · '+alt},e('img',{src:relativeUrl(book.output,file),alt,loading:'lazy',decoding:'async',...imageDimensions(file)})),alt && e('span',{className:'caption'},alt));
    },
  };
  return renderToStaticMarkup(e(Markdown,{remarkPlugins:[remarkGfm,useNodes],components,skipHtml:true},''));
}

function mast(book) {
  const tabs=books.map(b=>`<a ${b===book?'aria-current="page" ':''}href="${bookUrl(book,b)}">${escape(b.label)}</a>`).join('');
  return `<a class="skip" href="#main">跳至正文</a><header class="mast"><div class="inner bar"><a class="brand" href="${bookUrl(book,cover)}"><img width="29" height="29" alt="" src="data:image/svg+xml;base64,${logo}"> Workdesk</a><nav aria-label="读本切换" class="tabs">${tabs}${book===cover?'': '<a class="jump-index" href="#contents">本层目录</a>'}</nav></div></header>`;
}
function tools(book) {
  return `<nav class="actions" aria-label="阅读工具"><a href="${relativeUrl(book.output,book.source)}">Markdown 源文</a><button type="button" class="print">${book===cover?'打印导读':'打印本层'}</button></nav>`;
}
function sectionTitle(book) {
  return book.titleAnchor ? `<span id="${escape(book.titleAnchor)}"></span>` : '';
}
function homePage() {
  const portals=volumes.map(v=>`<a class="portal" href="${bookUrl(cover,v)}"><span>${v.ordinal}</span><h2>${escape(v.title)}</h2><p>${v.blurb}</p><b aria-hidden="true">↗</b></a>`).join('');
  const picture=cover.intro.find(n=>n.type==='paragraph' && n.children.length===1 &&
    n.children[0].type==='image' && path.resolve(docs,n.children[0].url)===artwork);
  if(!picture) throw Error('The handbook introduction must include the cover image.');
  const intro=renderNodes(cover,cover.intro.filter(n=>n!==picture));
  const extra=cover.chapters.map(c=>`<article class="chapter" id="${escape(c.id)}"><h2>${escape(c.title)}</h2>${renderNodes(cover,c.nodes)}</article>`).join('');
  return `<main id="main"><section class="cover" id="home"><div class="inner cover-banner">${renderNodes(cover,[picture])}</div><div class="inner cover-summary"><div class="cover-text">${sectionTitle(cover)}<h1>${escape(cover.title)}</h1><div class="lead">${intro}</div></div><a class="start" href="${bookUrl(cover,volumes[1],volumes[1].chapters[0].id)}">开始使用 →</a></div></section><div class="inner"><nav class="portals" id="contents" aria-label="进入分卷">${portals}</nav><div class="cover-guide">${extra}${tools(cover)}</div></div></main>`;
}
function chapterNav(book,index) {
  const at=volumes.indexOf(book);
  const prev=book.chapters[index-1],next=book.chapters[index+1];
  function navLink(target,chapter,label) {
    if (!target) return '';
    const destination = target===book ? label : label+' · '+target.title;
    return `<a href="${bookUrl(book,target,chapter?.id||'')}"><span>${escape(destination)}</span>${escape(chapter?.title||target.title)}</a>`;
  }
  return `<nav class="turn" aria-label="前后章节">${navLink(prev?book:volumes[at-1],prev||volumes[at-1]?.chapters.at(-1),'← 上一章')}${navLink(next?book:volumes[at+1],next||volumes[at+1]?.chapters[0],'下一章 →')}</nav>`;
}
function volumePage(book) {
  const listing=book.chapters.map(c=>`<div class="toc-entry"><a class="chapter-link" href="${fragment(c.id)}">${escape(c.title)}</a>${c.sections.length ? `<ul>${c.sections.map(s=>`<li><a href="${fragment(s.id)}">${escape(s.title)}</a></li>`).join('')}</ul>` : ''}</div>`).join('');
  const chapters=book.chapters.map((c,i)=>`<article class="chapter" id="${escape(c.id)}"><h2>${escape(c.title)}</h2>${renderNodes(book,c.nodes)}${chapterNav(book,i)}</article>`).join('');
  return `<main id="main" class="inner reader"><aside id="contents" class="sidebar"><details open id="index"><summary>本层目录与检索</summary><div class="index-body"><label for="find">检索本层</label><input id="find" type="search" placeholder="章节、功能或源码名"><p id="matches" class="muted" role="status"></p><nav aria-label="本层章节">${listing}</nav></div></details></aside><div class="reading"><header class="volume" id="${book.key}">${sectionTitle(book)}<p class="ordinal">${book.ordinal}</p><h1>${escape(book.title)}</h1><div class="lead">${renderNodes(book,book.intro)}</div>${tools(book)}</header>${chapters}<a class="back-index" href="#contents">返回本层目录 ↑</a></div></main>`;
}

function readerControls() {
  function prepareImages() {
    const pictures=[...document.querySelectorAll('main img')];
    for(const item of pictures)item.loading='eager';
    return pictures;
  }
  window.addEventListener('beforeprint',prepareImages);
  document.querySelector('.print').addEventListener('click',async()=>{
    await Promise.allSettled(prepareImages().map(item=>item.decode()));
    window.print();
  });
  const viewer=document.getElementById('viewer');
  const image=viewer.querySelector('img');
  const scaleButton=viewer.querySelector('.image-scale');
  for (const trigger of document.querySelectorAll('.zoom')) {
    trigger.addEventListener('click',()=>{
      const small=trigger.querySelector('img');
      image.src=small.currentSrc || small.src;
      image.alt=small.alt;
      viewer.querySelector('.image-caption').textContent=small.alt;
      viewer.classList.remove('original');
      scaleButton.setAttribute('aria-pressed','false');
      viewer.showModal();
    });
  }
  scaleButton.addEventListener('click',()=>{
    const natural=viewer.classList.toggle('original');
    scaleButton.setAttribute('aria-pressed',String(natural));
  });
  viewer.querySelector('.close').addEventListener('click',()=>viewer.close());
  viewer.addEventListener('click',event=>{if(event.target===viewer)viewer.close();});

  const index=document.getElementById('index');
  if (!index) return;
  document.querySelector('.jump-index')?.addEventListener('click',()=>{index.open=true;});
  const narrow=window.matchMedia('(max-width: 800px)');
  const fitIndex=()=>{index.open=!narrow.matches || location.hash==='#contents';};
  fitIndex();
  narrow.addEventListener('change',fitIndex);
  const entries=[...index.querySelectorAll('.toc-entry')].map(el=>{
    const link=el.querySelector('.chapter-link');
    const chapter=document.getElementById(decodeURIComponent(link.hash.slice(1)));
    const text=[...chapter.children].filter(node=>!node.matches('nav')).map(node=>node.textContent).join(' ').toLocaleLowerCase();
    return {el,link,chapter,text};
  });
  const input=index.querySelector('input');
  const status=index.querySelector('[role=status]');
  input.addEventListener('input',()=>{
    const terms=input.value.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    let count=0;
    for(const {el,text} of entries){
      el.hidden=!terms.every(q=>text.includes(q));
      if(!el.hidden)count++;
    }
    status.textContent=terms.length?(count?'匹配 '+count+' 章':'本层没有匹配章节'):'';
  });
  const select=id=>{
    for(const {el,link,chapter} of entries) {
      const active=chapter.id===id;
      el.classList.toggle('active',active);
      if(active)link.setAttribute('aria-current','location');else link.removeAttribute('aria-current');
    }
  };
  function syncHash() {
    if(location.hash==='#contents'){index.open=true;return;}
    const target=document.getElementById(decodeURIComponent(location.hash.slice(1)));
    const chapter=target?.closest('article');
    if(chapter)select(chapter.id);
  }
  syncHash();
  window.addEventListener('hashchange',syncHash);
  index.addEventListener('click',event=>{if(narrow.matches && event.target.closest('a'))index.open=false;});
  let frame=0;
  function update() {
    frame=0;
    const line=document.querySelector('.mast').getBoundingClientRect().bottom+32;
    const current=entries.findLast(({chapter})=>chapter.getBoundingClientRect().top<=line);
    if(current)select(current.chapter.id);
  }
  window.addEventListener('scroll',()=>{if(!frame)frame=requestAnimationFrame(update);},{passive:true});
}

const lightbox=`<dialog id="viewer" aria-label="图片查看器"><div class="viewer-bar"><span class="image-caption"></span><button type="button" class="image-scale" aria-pressed="false">原始尺寸</button><button type="button" class="close" autofocus>关闭</button></div><div class="image-viewport"><img alt=""></div></dialog>`;
const pages=books.map(book=>{
  const html=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(book===cover?book.title:book.title+' · Workdesk 使用指南')}</title><style>${css}</style></head>
<body>${mast(book)}${book===cover?homePage():volumePage(book)}${lightbox}<script>(${readerControls.toString()})();</script></body></html>`;
  return {book,html};
});
for (const {book,html} of pages) {
  fs.mkdirSync(path.dirname(book.output),{recursive:true});
  fs.writeFileSync(book.output,html);
  console.log(book.output+' · '+book.chapters.length+' 章');
}
