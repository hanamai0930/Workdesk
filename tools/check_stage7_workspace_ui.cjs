const fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,path.join(process.env.USERPROFILE,'.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules')]}));
const dir=path.resolve(process.argv[2]);
const state=JSON.parse(fs.readFileSync(path.join(dir,'user/runtime/ui/instance-core.json'))),cfg=JSON.parse(fs.readFileSync(path.join(dir,'instance.json')));
assert.equal(state.instance_id,cfg.instance_id);assert.equal(path.resolve(cfg.user_root),path.join(dir,'user'));
(async()=>{const browser=await chromium.launch({channel:'msedge',headless:true});try{
 const page=await browser.newPage({viewport:{width:1440,height:950}});
 const errors=[];page.on('pageerror',e=>errors.push(String(e)));page.setDefaultTimeout(15000);
 const base='http://127.0.0.1:'+state.port+'/s/'+state.token+'/';
 await page.goto(base+'#settings/extensions');
 const kit=page.locator('section.wd-kit-editor').filter({has:page.getByRole('heading',{name:'个人工作台与用户开发'})});
 const file={format:'workdesk-ui-kit/1',font:'mono',size:18,density:'compact',links:[{route:'#projects',key:'5'}],panels:[{id:'budget',title:'预算总额',enabled:true,operation:'formula',fields:[{id:'quantity',label:'件数'},{id:'price',label:'单价'}],formula:['quantity','price','*']}]};
 await kit.getByLabel('从文件预览').setInputFiles({name:'budget.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(file))});
 await kit.getByRole('button',{name:'应用此配置'}).click();
 await kit.getByText('已应用配置并保存修订 1').waitFor();
 await page.reload();
 await page.getByRole('button',{name:'工作台视图',exact:true}).click();
 await page.getByRole('button',{name:'预算总额',exact:true}).click();
 const pane=page.getByRole('complementary',{name:'对照面板'});await pane.getByLabel('件数').fill('7');await pane.getByLabel('单价').fill('13');
 assert.equal(await pane.locator('output').textContent(),'91');await pane.getByRole('button',{name:'关闭面板'}).click();
 await kit.getByRole('button',{name:'预览恢复'}).click();await kit.getByRole('button',{name:'应用此配置'}).click();await kit.getByText('已应用配置并保存修订 2').waitFor();
 await page.getByRole('button',{name:'工作台视图',exact:true}).click();assert.equal(await page.getByRole('button',{name:'预算总额',exact:true}).count(),0);
 await page.getByRole('button',{name:'固定当前标签'}).click();
 await page.evaluate(()=>location.hash='#projects');await page.waitForURL(/#projects$/);
 await page.locator('.wd-workspace-views a[href="#settings/extensions"]').click();await kit.getByText('当前修订 2').waitFor();

 const chatOne=process.argv[3],chatTwo=process.argv[4];
 const hash=async h=>{await page.evaluate(h=>location.hash=h,h);await page.waitForURL(url=>url.hash===h);};
 await hash('#chat/'+chatOne);await page.locator('#wb-chat-input').fill('留在第一条会话的草稿');
 await page.getByRole('button',{name:'工作台视图',exact:true}).click();await page.getByRole('button',{name:'固定当前标签'}).click();
 await page.getByRole('button',{name:'工作台视图',exact:true}).click();await page.getByRole('button',{name:'分屏对照当前页或选区'}).click();
 await page.getByRole('button',{name:'刷新原记录'}).waitFor();
 const oldInput=await page.locator('#wb-chat-input').elementHandle();await hash('#chat/'+chatTwo);await page.waitForFunction(el=>!el.isConnected,oldInput);await page.locator('#wb-chat-input').fill('第二条会话的内容');
 await page.locator('.wd-workspace-views > span a[href="#chat/'+chatOne+'"]').click();
 await page.waitForFunction(()=>document.querySelector('#wb-chat-input')?.value==='留在第一条会话的草稿');
 await page.getByRole('button',{name:'关闭面板'}).click();await hash('#settings/extensions');
 await kit.getByLabel('开发要求').fill('将样本说明改为修订版');await kit.getByText('Workdesk 自身维护',{exact:true}).click();
 const prepared=page.waitForResponse(r=>r.url().endsWith('/api/v1/command')&&r.request().postDataJSON().kind==='maintenance.prepare');await kit.getByRole('button',{name:'按以上要求建立维护副本'}).click();const prepareResponse=await prepared;if(!prepareResponse.ok())throw Error('maintenance.prepare: '+(await prepareResponse.json()).error);
 const readRow=()=>page.evaluate(async()=>await(await fetch('api/v2/maintenance-request?id='+localStorage.getItem('workdesk.lastMaintenance'))).json());
 await kit.getByRole('button',{name:'在编辑副本创建 Work 草稿'}).waitFor();
 const m=await readRow();assert.ok(path.resolve(m.draft).startsWith(path.join(dir,'user','maintenance-candidates')+path.sep));
 await kit.getByRole('button',{name:'在编辑副本创建 Work 草稿'}).click();await page.waitForURL(/#work\/development-request$/);
 await page.waitForFunction(()=>document.querySelector('#wb-work-input')?.value.includes('将样本说明改为修订版'));
 // Preserve stage-five paid-native evidence. This change supplies the exact bytes for review and rollback.
 fs.writeFileSync(path.join(m.draft,'sample.txt'),'reviewed\n');await hash('#settings/extensions');await kit.getByText('Workdesk 自身维护',{exact:true}).click();
 await kit.getByRole('button',{name:'检查改动与候选兼容性'}).click();
 {const response=page.waitForResponse(r=>r.url().endsWith('/api/v1/command')&&r.request().postDataJSON().kind==='maintenance.apply');await kit.getByRole('button',{name:'将已审阅补丁应用到候选'}).click();const r=await response;assert.ok(r.ok(),JSON.stringify(await r.json()));}
 await page.waitForFunction(async id=>(await(await fetch('api/v2/maintenance-request?id='+id)).json()).state==='APPLIED',m.id);
 assert.equal(fs.readFileSync(path.join(m.candidate,'sample.txt'),'utf8').trim(),'reviewed');
 {const response=page.waitForResponse(r=>r.url().endsWith('/api/v1/command')&&r.request().postDataJSON().kind==='maintenance.undo');await kit.getByRole('button',{name:'从候选撤回此补丁'}).click();const r=await response;assert.ok(r.ok(),JSON.stringify(await r.json()));}
 await page.waitForFunction(async id=>(await(await fetch('api/v2/maintenance-request?id='+id)).json()).state==='REVERTED',m.id);
 assert.equal(fs.readFileSync(path.join(m.candidate,'sample.txt'),'utf8').trim(),'before');
 const view=await page.evaluate(async()=>await(await fetch('api/v2/workspace-kit')).json());
 assert.equal(view.revision,2);assert.equal(view.package.panels.length,0);assert.deepEqual(errors,[]);
 await page.screenshot({path:path.join(dir,'workspace-ui.png')});
 fs.writeFileSync(path.join(dir,'workspace-ui.json'),JSON.stringify({installed_revision:1,reloaded_formula:'7 × 13 = 91',restored_revision:2,restored_panels:0,fixed_tab:true,two_chat_drafts:true,live_reference:true,maintenance:{id:m.id,owner:'editing copy in Work draft',patch:(await readRow()).digest,applied_and_reverted:true},errors},null,2));
 }finally{await browser.close();}})().catch(e=>{console.error(e.stack);process.exitCode=1;});
