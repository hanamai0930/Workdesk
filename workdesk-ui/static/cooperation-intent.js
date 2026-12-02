/* Resolve explicit staffing instructions against the available native connections. */
window.WorkdeskCooperationIntent = (() => {
  'use strict';
  const compact = text => String(text || '').normalize('NFKC').toLowerCase().replace(/[\s._‐‑–—/-]/g, '');
  const digits = {一:1, 二:2, 两:2, 三:3, 四:4};
  const number = value => digits[value] || Number(value);
  const stages = {p:'plan', d:'do', c:'check', a:'act', 计划:'plan', 规划:'plan', 执行:'do', 检查:'check', 验证:'check', 改进:'act'};
  const roles = '(?:[pdca]+|计划|规划|执行|检查|验证|改进)';
  const roleGroup = roles + '(?:\\s*(?:和|与|及|、|/|\\+)\\s*' + roles + ')*';
  const assign = new RegExp('^(?:的)?\\s*('+roleGroup+')\\s*(?:阶段|环节)?\\s*(?:均|都|分别)?\\s*(?:交给|交由|分给|指定为|指定|安排给|使用|选用|用|由|给|为|是|[:=：])\\s*(.+)$','i');
  const reverse = new RegExp('^(?:由|让|请)?\\s*(.+?)\\s*(?:来)?(?:负责|承担|执行)\\s*('+roleGroup+')(?:阶段|环节)?$','i');
  // Start a round only at a clause heading. A goal can refer back to another round's output.
  const roundHeading = /^(?:(?:也就是说|也就是|换句话说|我希望|我想|其中|然后|接下来|请|即)\s*)?第\s*([一二两三四五六七八九十\d]+)\s*轮/;
  const anotherHeading = /(?:[、及与和]|以及|然后|接下来|随后|\s+)\s*第\s*[一二两三四五六七八九十\d]+\s*轮/;
  const modePattern = /(?:采用|选择|切换(?:到|为)?|使用|启用|改为|进入|按|用|以)?\s*(负责人带队|负责人模式|主持人[—\-与和]?专家|主持人模式|固定流程)/g;
  const modeId = text => text.startsWith('主持')?'host_experts':text.startsWith('负责')?'leader':'fixed';
  const effortWords={低:'low',中:'medium',高:'high',low:'low',medium:'medium',high:'high',xhigh:'xhigh',max:'max',ultra:'ultra',off:'off'};
  const effortValue='(low|medium|high|xhigh|max|ultra|off|低|中|高)';
  const effortPhrase='(?:(?:思考强度|推理强度)\\s*(?:为|设为|用|[:=：])?\\s*'+effortValue+'|'+effortValue+'\\s*(?:思考强度|推理强度))';
  const effortTail=new RegExp('(?:\\s*[（(]?\\s*(?:思考强度|推理强度)|\\s+(?:使用|采用|用|开)?\\s*'+effortValue+'\\s*(?:思考强度|推理强度))','i');
  function readEffort(text){
    const hit=text.match(new RegExp(effortPhrase,'i'));
    return hit&&effortWords[(hit[1]||hit[2]).toLowerCase()];
  }
  function routingHints(text) {
    const hints={};
    for(const match of text.matchAll(/(?:给|为)\s*(codex|deepseek|kimi|claude|grok|gemini|qwen|glm)\s*(?:配置|设置|接入|连接|使用)(?:了)?\s*([a-z0-9-]+)\s*(?:的)?\s*API/gi)){
      hints[match[1].toLowerCase()]={route:'api',api:match[2].toLowerCase()};
    }
    const accounts=text.match(/(?:登录|登陆|使用)(?:了)?\s*([a-z0-9、，,\s和与及]+?)\s*(?:的)?官方(?:端|账号|账户)/i);
    if(accounts)for(const id of accounts[1].toLowerCase().match(/[a-z]+/g)||[])hints[id]??={route:'account'};
    return hints;
  }
  function resolve(raw,families,hints) {
    const full=raw.trim().replace(/[。；;]+$/,'').replace(/(?:来)?(?:担任|负责|执行|处理)$/,'').trim();
    const effort=readEffort(full);
    const split=effort&&full.match(effortTail);
    const text=split&&split.index>0?full.slice(0,split.index).replace(/\s*(?:使用|采用|用|开)\s*$/,'').trim():full;
    const want=compact(text.replace(/(?:的)?官方(?:端|账号|账户)|工作端|客户端|模型|型号/gi,''));
    const explicit=families.find(f=>[f.id,f.label].some(s=>s&&want.startsWith(compact(s))));
    const hint=explicit?hints[explicit.id]:null;
    const route=/官方(?:端|账号|账户)/.test(text)?'account':hint?.route;
    const pool=(explicit?[explicit]:families).flatMap(f=>f.models.map(m=>({f,m})))
      .filter(({m})=>(!route||m.route===route)&&(!hint?.api||compact(m.api_provider)===compact(hint.api)));
    const onlyFamily=explicit&&[explicit.id,explicit.label].some(s=>s&&want===compact(s));
    const keys=({f,m})=>{
      const id=compact(f.id), native=String(m.model).split('/').pop();
      return [m.model,m.ref?.model,m.name,native,id+native,m.display_name].map(compact).filter(Boolean);
    };
    let choices=onlyFamily?pool.filter(({m})=>m.isDefault):pool.filter(row=>keys(row).includes(want));
    if(!choices.length&&explicit&&!onlyFamily&&want.length>=3){
      const prefix=want.slice(compact(explicit.id).length);
      choices=pool.filter(({m})=>String(m.model).split('/').some(part=>{
        const words=part.split(/[-_\s]/);
        return words.some((_,i)=>compact(words.slice(0,i+1).join(' '))===prefix);
      }));
    }
    const unique=new Map(choices.map(({m})=>[m.key||JSON.stringify(m.ref),m.ref]));
    const providers=new Set(choices.map(({f})=>f.id));
    return {text,provider:explicit?.id||(providers.size===1?[...providers][0]:undefined),ref:unique.size===1?[...unique.values()][0]:null,...(effort?{effort}:{}),
      reason:unique.size===1?'':unique.size?'有多个匹配的型号或连接，请选择。':'当前连接目录没有对应型号，请选择。'};
  }
  function parse(text,families) {
    text=String(text||'').normalize('NFKC');
    const result={matched:false,round_configs:[],issues:[]}, scopes=new Map(), shared={};
    const hints=routingHints(text);
    const row=i=>{if(!scopes.has(i))scopes.set(i,{round:i,goal:'',stages:{}});return scopes.get(i);};
    let current=0;
    const explicitlyCooperative=/(?:使用|打开|进入|切换(?:到|为)?|采用|启用)\s*合作\s*(?:work|模式|工作)/i.test(text);
    if(explicitlyCooperative)result.matched=true;
    function setRole(target,key,value) {
      const slot=resolve(value,families,hints),old=target[key];
      if(old&&(compact(old.text)!==compact(slot.text)||old.effort&&slot.effort&&old.effort!==slot.effort)){
        target[key]={text:old.text+' / '+slot.text,ref:null,reason:'同一角色有不同指派，请选择。'};
      }else target[key]=slot.effort||!old?.effort?slot:{...slot,effort:old.effort};
      result.matched=true;
    }
    function setMode(mode) {
      if(result.mode&&result.mode!==mode)result.issues.push('存在不同合作方式，请确认本次使用的方式。');
      result.mode=mode;result.matched=true;
    }
    const lines=text.replace(/([,;，；。！？\n])\s*/g,'\n').split('\n');
    for(let clause of lines){
      clause=clause.trim();if(!clause)continue;
      if(/(?:不要|不用|取消|而非|不选|避免)/.test(clause))continue;
      if(/^(?:请)?(?:持续)?(?:运行|执行)(?:到|至|直到)完成[。！! ]*$/.test(clause))result.run_until_complete=true;
      if(/^(?:请)?(?:使用|开启|选择|以|授予|开的是)?完全(?:访问)?权限(?:运行|执行)?$/.test(clause))result.access='full';
      const globalEffort=clause.match(/^(?:请)?(?:所有阶段|所有伙伴|各阶段|各伙伴|所有角色|思考强度|推理强度|全部|统一|全程)(.*)$/);
      const effort=globalEffort&&readEffort(/^(?:思考强度|推理强度)/.test(clause)?clause:globalEffort[1]);
      if(effort){
        if(result.effort&&result.effort!==effort)result.issues.push('存在不同的全局思考强度，请核对各角色。');
        result.effort=effort;
        result.matched=true;
        continue;
      }
      for(const match of clause.matchAll(modePattern))setMode(modeId(match[1]));
      const count=clause.match(/(?:总共|总计|一共|共计|共|执行|进行|安排|运行)\s*(?:执行|进行)?\s*([一二两三四五六七八九十\d]+)\s*轮/);
      if(count){result.matched=true;result.rounds=number(count[1]);}
      const lead=clause.match(/(负责人|主持人)\s*(?:是|为|用|由|选用|交给|指定为|[:：=])\s*(.+)$/)
        || (()=>{const m=clause.match(/(?:让|由|请|指定)\s*(.+?)\s*(?:来)?(?:担任|作为|当)\s*(负责人|主持人)$/);return m&&[m[0],m[2],m[1]];})();
      if(lead){setMode(lead[1]==='负责人'?'leader':'host_experts');setRole(result,'coordinator',lead[2]);continue;}
      const experts=clause.match(/(?:讨论)?专家(?:成员)?\s*(?:是|为|由|选用|[:：=])\s*(.+)$/);
      if(experts){setMode('host_experts');result.experts=experts[1].split(/、|和|与|及/).map(name=>resolve(name,families,hints));
        if(result.experts.length>4)result.issues.push('本次专家人数超过四人，请确定参会成员。');
        continue;
      }
      const heading=clause.match(roundHeading);
      if(heading){
        current=number(heading[1]);result.matched=true;
        clause=clause.slice(heading[0].length).replace(/^[\s:：]+/,'');
        if(anotherHeading.test(clause))result.issues.push('请核对同一句中指定的多个轮次。');
      }
      if(!Number.isInteger(current)||current>4||current<0){result.issues.push('请确认合作轮数（1 至 4 轮）。');continue;}
      if(current)row(current);
      const stage=clause.match(assign);
      const back=stage?null:clause.match(reverse);
      if(stage||back){
        const names=(stage?stage[1]:back[2]).toLowerCase().match(/计划|规划|执行|检查|验证|改进|[pdca]/g);
        for(const name of names)setRole(current?row(current).stages:shared,stages[name],stage?stage[2]:back[1]);
      }else if(/(?:交给|交由|担任|分配给)/.test(clause)){
        result.issues.push('请核对这项分工：'+clause);
      }else if(heading&&clause){
        const goal=clause.replace(/^(?:的目标(?:是|为)?|主要负责|主要|负责|执行|目标[:：]?|[:：])\s*/,'').trim();
        if(goal)row(current).goal=[...new Set([row(current).goal,goal].filter(Boolean))].join('，');
      }
    }
    if(!result.matched)return result;
    const maxRound=Math.max(0,...scopes.keys());
    if(result.rounds!=null&&(!Number.isInteger(result.rounds)||result.rounds<1||result.rounds>4||result.rounds<maxRound)){
      result.issues.push('总轮数与逐轮安排不一致，请核对。');
    }
    result.rounds=Number.isInteger(result.rounds)&&result.rounds>=1&&result.rounds<=4?result.rounds:maxRound||undefined;
    for(let i=1;i<=(result.rounds||1);i++){
      const config=row(i);result.round_configs.push({...config,stages:{...shared,...config.stages}});
    }
    result.issues=[...new Set(result.issues)];
    return result;
  }
  return {parse};
})();
