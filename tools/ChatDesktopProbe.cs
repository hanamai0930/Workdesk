// Compiled only into the disposable test executable. All sites are local fixtures.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.WinForms;

internal sealed partial class WorkdeskHost {
    bool probeStarted;
    readonly List<Uri> externalProbeOpens=new List<Uri>();
    partial void StartProbe() {if(probeStarted)return;probeStarted=true;RunProbe();}
    partial void ProbeExternalOpen(Uri uri,ref bool handled) {externalProbeOpens.Add(uri);handled=true;}
    async Task WaitProbe(Func<bool> condition) {
        for(int i=0;i<160;i++){if(condition())return;await Task.Delay(100);}
        throw new Exception("Native view timeout");
    }
    async Task ShellProbe(string script) {await shell.CoreWebView2.ExecuteScriptAsync(script);await Task.Delay(250);}
    async Task ClickExternalFixture(string url,bool loginLink) {
        await ShellProbe("(()=>{document.querySelector('#probe-external-link')?.remove();const a=document.createElement('a');a.id='probe-external-link';a.href="+json.Serialize(url)+
            ";a.target='_blank';a.rel='noopener noreferrer';a.className="+json.Serialize(loginLink?"wd-partners-login-link":"")+
            ";a.textContent='Local login fixture';a.style='position:fixed;left:20px;top:40px;z-index:2147483647;padding:20px;background:white';document.body.append(a);})()");
        await shell.CoreWebView2.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent","{\"type\":\"mousePressed\",\"x\":70,\"y\":65,\"button\":\"left\",\"clickCount\":1}");
        await shell.CoreWebView2.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent","{\"type\":\"mouseReleased\",\"x\":70,\"y\":65,\"button\":\"left\",\"clickCount\":1}");
    }
    async Task ProbeWorkLogin(List<string> checks) {
        int port=shellUrl.Port==32123?32124:32123;
        string login="http://127.0.0.1:"+port+"/?token=local_fixture_token_not_a_secret";
        string invalid="http://127.0.0.1:"+port+"/not-a-login?token=local_fixture_token_not_a_secret";
        await ShellProbe("location.hash='#connect'");
        await ClickExternalFixture(login,false);
        await Task.Delay(300);
        if(externalProbeOpens.Count!=0)throw new Exception("Unmarked local link reached the system browser launcher");
        await ClickExternalFixture(invalid,true);
        await Task.Delay(300);
        if(externalProbeOpens.Count!=0)throw new Exception("Rejected local route reached the system browser launcher");
        await ClickExternalFixture(login,true);
        await WaitProbe(()=>externalProbeOpens.Count==1);
        if(externalProbeOpens[0].AbsoluteUri!=login)throw new Exception("Official login URL changed before browser handoff");
        await ShellProbe("location.hash='#settings/accounts/deepseek'");
        await ClickExternalFixture(login,true);
        await WaitProbe(()=>externalProbeOpens.Count==2);
        if(externalProbeOpens[1].AbsoluteUri!=login)throw new Exception("Settings login URL changed before browser handoff");
        await ShellProbe("location.hash='#settings/partners/deepseek/account'");
        await ClickExternalFixture(login,true);
        await WaitProbe(()=>externalProbeOpens.Count==3);
        if(externalProbeOpens[2].AbsoluteUri!=login)throw new Exception("Dedicated partner login URL changed before browser handoff");
        await ShellProbe("location.hash='#settings'");
        await ClickExternalFixture(login,true);
        await Task.Delay(300);
        if(externalProbeOpens.Count!=3)throw new Exception("Local login can open outside the account UI");
        await ShellProbe("document.querySelector('#probe-external-link')?.remove()");
        await ShellProbe("location.hash='#settings/partners/deepseek/api'");
        await ShellProbe("window.workLoginProbe=[];chrome.webview.addEventListener('message',e=>{if(e.data?.channel==='workdesk.work.login')window.workLoginProbe.push(e.data);});"+
            "const fixtureLogin=document.createElement('a');fixtureLogin.id='probe-external-link';fixtureLogin.className='wd-partners-login-link';fixtureLogin.dataset.workLoginProvider='deepseek';fixtureLogin.dataset.workLoginManaged='true';"+
            "fixtureLogin.href="+json.Serialize(login)+";fixtureLogin.textContent='Local login fixture';document.body.append(fixtureLogin);");
        await ShellProbe("chrome.webview.postMessage({channel:'workdesk.work.login',action:'open',requestId:'fixture_api',provider:'deepseek',url:fixtureLogin.href});");
        if(externalProbeOpens.Count!=3 || await shell.CoreWebView2.ExecuteScriptAsync("workLoginProbe.some(e=>e.requestId==='fixture_api'&&e.state==='FAILED')")!="true")
            throw new Exception("A Work login cannot open from the API tab");
        await ShellProbe("location.hash='#settings/partners/deepseek'");
        await ShellProbe("chrome.webview.postMessage({channel:'workdesk.work.login',action:'open',requestId:'fixture_wrong',provider:'codex',url:fixtureLogin.href});"+
            "chrome.webview.postMessage({channel:'workdesk.work.login',action:'open',requestId:'fixture_right',provider:'deepseek',url:fixtureLogin.href});");
        await WaitProbe(()=>externalProbeOpens.Count==4);
        if(externalProbeOpens[3].AbsoluteUri!=login || await shell.CoreWebView2.ExecuteScriptAsync(
            "workLoginProbe.some(e=>e.requestId==='fixture_wrong'&&e.state==='FAILED') && workLoginProbe.some(e=>e.requestId==='fixture_right'&&e.state==='OPENED')")!="true")
            throw new Exception("Work login did not acknowledge the exact browser handoff or reject a mismatched partner");
        checks.Add("user-clicked exact official Work login opens from connector and settings; unrelated local paths and links stay blocked");
    }
    async void RunProbe() {
        var checks=new List<string>();string error=null;
        try {
            await ShellProbe("location.hash='#official-chat'");
            bool mounted=false;
            for(int i=0;i<100;i++) {
                mounted=await shell.CoreWebView2.ExecuteScriptAsync("document.querySelectorAll('.wd-official nav a').length===8")=="true";
                if(mounted)break;await Task.Delay(100);
            }
            if(!mounted || chats.Count!=0)throw new Exception("Official chat picker did not mount or loaded a provider eagerly");
            checks.Add("picker contains all providers and loads no web views before selection");
            foreach(string provider in sites.Keys) {
                await ShellProbe("document.querySelector('.wd-official nav a[href=\"#official-chat/"+provider+"\"]').click()");
                await WaitProbe(()=>selected==provider && chats.ContainsKey(provider) && chats[provider].Ready && chats[provider].View.Visible);
                var c=chats[provider];
                if(c.Status!="ready")throw new Exception(provider+" failed to load");
                if(c.View.CoreWebView2.Profile.IsInPrivateModeEnabled)throw new Exception("Private profile cannot retain logins");
                bool restore=File.Exists(Path.Combine(Path.GetDirectoryName(reportPath),"restore-profile"));
                string persisted=await c.View.CoreWebView2.ExecuteScriptAsync("localStorage.getItem('workdesk-login-fixture')==='"+provider+"' && document.cookie.includes('workdesk_persist="+provider+"')");
                if(restore && persisted!="true")throw new Exception("Profile did not survive restart: "+provider);
                if(!restore)await c.View.CoreWebView2.ExecuteScriptAsync("localStorage.setItem('workdesk-login-fixture','"+provider+"');document.cookie='workdesk_persist="+provider+"; Max-Age=86400; Path=/; SameSite=Lax'");
                checks.Add(provider+(restore?": persistent cookie and local storage restored across process restart":": persistent profile seeded without reading any real login"));
                if(File.Exists(Path.Combine(ChatProfile(provider),"workdesk-confirmed.json")))throw new Exception("Login state was collected");
                if(c.View.CoreWebView2.Settings.IsPasswordAutosaveEnabled || c.View.CoreWebView2.Settings.IsGeneralAutofillEnabled)throw new Exception("Credential storage enabled");
                if(c.View.CoreWebView2.Settings.AreHostObjectsAllowed || c.View.CoreWebView2.Settings.IsWebMessageEnabled)throw new Exception("Remote bridge enabled");
                string result=await c.View.CoreWebView2.ExecuteScriptAsync("(()=>{const e=document.querySelector('input');e.value='hello local fixture';document.querySelector('button').click();return document.querySelector('output').textContent;})()");
                if(result!="\"local fixture received: hello local fixture\"")throw new Exception("Input failed for "+provider);
                if(c.View.Bounds.Width<500 || c.View.Bounds.Height<300 || c.View.Bounds.X<0 || c.View.Bounds.Y<30)throw new Exception("Child bounds invalid");
                checks.Add(provider+": actual WebView2 loads, accepts input, and stays inside the main chat region");
                if(chats.Values.Count(view=>view.View.Visible)!=1)throw new Exception("Several views visible");
                await ShellProbe("location.hash='#official-chat'");
                await WaitProbe(()=>!wantsChat && chats.Values.All(view=>!view.View.Visible));
            }
            await ShellProbe("location.hash='#official-chat/qwen'");
            await WaitProbe(()=>selected=="qwen" && chats[selected].View.Visible);
            await ShellProbe("(()=>{const d=document.createElement('dialog');d.id='local-probe-dialog';document.body.append(d);d.showModal();})()");
            await WaitProbe(()=>!chats[selected].View.Visible);
            await ShellProbe("document.querySelector('#local-probe-dialog').close()");
            await WaitProbe(()=>chats[selected].View.Visible);
            checks.Add("native child hides for a shell modal and returns after dismissal");
            await ShellProbe("location.hash='#settings'");await WaitProbe(()=>!wantsChat);
            foreach(var c in chats.Values)if(c.View.Visible)throw new Exception("Remote view covers settings");
            checks.Add("settings navigation hides every native chat view");
            string route="#workspace/00000000-0000-4000-8000-000000000001/group/chat";
            await ClickExternalFixture(new Uri(shellUrl,route).AbsoluteUri,false);
            await WaitProbe(()=>OwnedForms.OfType<WorkdeskHost>().Any(f=>f.shell.Source!=null && f.shell.Source.Fragment==route));
            var chatWindow=OwnedForms.OfType<WorkdeskHost>().Single(f=>f.shellUrl.Fragment==route);
            chatWindow.Close();
            if(shell.Source.Fragment==route || IsDisposed)throw new Exception("Child navigation affected the original chat");
            checks.Add("independent local chat window");
            await ProbeWorkLogin(checks);
            checks.Add("remote pages have neither host objects nor web-message access");
        }catch(Exception exc){error=exc.Message;}
        File.WriteAllText(Path.Combine(Path.GetDirectoryName(reportPath),"probe-result.json"),json.Serialize(new {checks=checks,error=error,local_fixtures=true,model_requests=0}));
        Close();
    }
}
