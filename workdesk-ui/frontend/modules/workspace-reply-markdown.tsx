import {ReplyFile,useHandoff} from './workspace-handoff';
import { memo, type ComponentProps } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { safeMarkdownLink } from '../components/safe-markdown';
import { quoteRange, type Message } from './workspace-chat-data';
import './workspace-reply-markdown.css';

// Keep ordinary replies on the plain text path. They already have exact native selection.
export function hasReplyMarkdown(text:string) {
  return /^(?: {0,3}(?:#{1,6}(?:\s|$)|>|[-+*]\s|\d+[.)]\s|~{3}|[-=*]{3,}\s*$)| {4}\S)|[\x60*_]|~~|\][([]|\]:\s|\|[ \t]*:?-+|https?:\/\/|<[a-z!/]/im.test(text);
}

type Node = {
  type:string; tagName?:string; value?:string; children?:Node[];
  properties?:Record<string,string|number>;
  position?:{start:{offset?:number};end:{offset?:number}};
};

// Markdown positions are UTF-16 offsets into the source. Record only exact runs,
// never search the whole message for a phrase that could occur more than once.
function sourceRuns() {
  return (tree:Node,file:unknown)=>{
    const source=String(file);
    function visit(parent:Node) {
      parent.children=parent.children?.map(node=>{
        if(node.children)visit(node);
        if(node.type==='raw')node={...node,type:'text'}; // HTML stays literal text.
        if(node.type!=='text'||!node.value)return node;
        const position=node.position??(parent.tagName==='code'?parent.position:undefined);
        let start=position?.start.offset;
        const end=position?.end.offset;
        if(start===undefined||end===undefined)return node;
        let raw=source.slice(start,end);
        if(parent.tagName==='code'){
          const fence=/^(?:\x60{3,}|~{3,})[^\n]*\n/.exec(raw);
          if(fence){start+=fence[0].length;raw=raw.slice(fence[0].length);}
        }
        const text=node.value;
        const run=raw.includes(text)?text:text.endsWith('\n')?text.slice(0,-1):text;
        const at=raw.indexOf(run);
        if(!run||at<0||raw.lastIndexOf(run)!==at)return node;
        return {type:'element',tagName:'span',properties:{'data-md-start':start+at,'data-md-length':run.length},children:[node]};
      });
    }
    visit(tree);
  };
}

const components={
  a:({children,href}:ComponentProps<'a'>)=>{
    const target=safeMarkdownLink(href);
    return target?<a href={target} target="_blank" rel="noopener noreferrer">{children}</a>:<span>{children}</span>;
  },
  img:({alt}:ComponentProps<'img'>)=><span className="wd-markdown-image">{alt?'[图片：'+alt+']':'[图片未自动加载]'}</span>,
  table:({children}:ComponentProps<'table'>)=><div className="wd-markdown-table" role="region" aria-label="表格" tabIndex={0}><table>{children}</table></div>,
  pre:({children}:ComponentProps<'pre'>)=><div className="wd-markdown-code"><pre tabIndex={0}>{children}</pre></div>,
};

// Source offsets remain mapped to the literal text even when the link gets an icon.
function resultLinks(access:NonNullable<ReturnType<typeof useHandoff>>) {
  return ()=>(tree:Node)=>{
    function label(node:Node):string{
      return node.value||node.children?.map(label).join('')||'';
    }
    function walk(node:Node){
      if(node.tagName==='pre')return;
      if(node.tagName==='a'||node.tagName==='img'){
        const props=node.properties||{};
        const entry=access.lookup(String(props.href||props.src||''));
        if(!entry)return;
        const image=node.tagName==='img';
        const alt=String(props.alt||entry.file);
        if(image)node.children=[{type:'text',value:alt}];
        node.tagName='a';
        node.properties={'data-result-file':entry.file};
        if(image)node.properties['data-result-image']=alt;
        else if(/^(?:下载|download\b)/i.test(label(node).trim()))node.properties['data-result-download']='yes';
        return;
      }
      const start=node.properties?.['data-md-start'];
      const value=node.children?.length===1?node.children[0].value:undefined;
      if(node.tagName!=='span'||typeof start!=='number'||!value){node.children?.forEach(walk);return;}
      const pieces:Node[]=[];
      const part=(i:number,j:number):Node=>({type:'element',tagName:'span',properties:{
        'data-md-start':start+i,'data-md-length':j-i},children:[{type:'text',value:value.slice(i,j)}]});
      let offset=0;
      for(const match of access.scan(value)){
        const i=match.index!,end=i+match[0].length;
        const entry=access.lookup(match[0]);
        if(!entry)continue;
        if(offset<i)pieces.push(part(offset,i));
        pieces.push({type:'element',tagName:'a',properties:{'data-result-file':entry.file},children:[part(i,end)]});
        offset=end;
      }
      if(!offset)return;
      if(offset<value.length)pieces.push(part(offset,value.length));
      node.properties={};
      node.children=pieces;
    }
    walk(tree);
  };
}

export const WorkspaceReplyMarkdown=memo(function WorkspaceReplyMarkdown({text,citations}:{text:string;citations?:ReadonlyMap<string,string>}){
  const access=useHandoff();
  // Local links must be present in this conversation or in host-supplied references.
  return <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} rehypePlugins={access?[sourceRuns,resultLinks(access)]:[sourceRuns]}
    components={{...components,a:({node,href,children})=>{
      if(href&&citations?.has(href))return <a href={href}>{children}</a>;
      const name=node?.properties['data-result-file'];
      const alt=node?.properties['data-result-image'];
      return typeof name==='string'?<ReplyFile name={name} alt={typeof alt==='string'?alt:undefined}
        download={node?.properties['data-result-download']==='yes'}>{children}</ReplyFile>:<components.a href={href}>{children}</components.a>;
    }}} urlTransform={(url,key)=>key==='href'?(citations?.has(url)?url:safeMarkdownLink(url)||''):''}>{text}</ReactMarkdown>;
});

// When a selection crosses formatting, preserve the intervening Markdown in
// the exact original interval. A transformed boundary (e.g. an entity) can
// always be selected in the source view, without guessing a different range.
export function replySelection(element:HTMLElement,message:Message) {
  const selection=window.getSelection();
  if(!selection?.rangeCount||selection.isCollapsed)return;
  const range=selection.getRangeAt(0);
  if(!element.contains(range.startContainer)||!element.contains(range.endContainer))return;
  function offset(node:globalThis.Node,index:number,atEnd=false) {
    // Keyboard selection and range.selectNodeContents can stop at a table
    // cell or emphasis element instead of its first/last text node.
    while(node.nodeType===1){
      const child=node.childNodes[index-(atEnd?1:0)];
      if(!child)return;
      node=child;
      index=atEnd?(node.nodeType===3?node.textContent?.length||0:node.childNodes.length):0;
    }
    const span=node.parentElement?.closest<HTMLElement>('[data-md-start]');
    if(!span)return;
    const start=Number(span.dataset.mdStart),length=Number(span.dataset.mdLength);
    if(message.text.slice(start,start+length)!==span.textContent?.slice(0,length))return;
    const before=document.createRange();
    before.selectNodeContents(span);
    before.setEnd(node,index);
    return start+Math.min(length,before.toString().length);
  }
  const start=offset(range.startContainer,range.startOffset),end=offset(range.endContainer,range.endOffset,true);
  if(start===undefined||end===undefined||start>=end)return;
  const fragment=message.text.slice(start,end);
  if(!fragment.trim())return;
  const first=[...message.text.slice(0,start)].length;
  return quoteRange(message,first,first+[...fragment].length);
}
