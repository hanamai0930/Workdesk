// Workdesk owns the shell; official Chat sites own their conversation UIs.
// Remote pages never receive native objects, shell tokens or API credentials.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class ChatView {
    public WebView2 View;
    public bool Ready;
    public string Status = "loading";
    public string Host = "";
}

internal sealed partial class WorkdeskHost : Form {
    Uri shellUrl;
    readonly Stopwatch startup = Stopwatch.StartNew();
    long browserReady, entryReady, pageReady, editorReady;
    readonly bool measureEditor;
    readonly string userRoot;
    readonly string reportPath;
    readonly string probeBase;
    readonly string programRoot, lifecycleChannel, lifecyclePython;
    readonly Label exitStatus = new Label {
        Dock=DockStyle.Bottom, Height=32, Visible=false, TextAlign=ContentAlignment.MiddleCenter,
        BackColor=SystemColors.Info, ForeColor=SystemColors.InfoText
    };
    readonly WebView2 shell = new WebView2();
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly Dictionary<string, ChatView> chats = new Dictionary<string, ChatView>();
    readonly Dictionary<string, string> sites = new Dictionary<string, string> {
        {"codex", "https://chatgpt.com/"}, {"deepseek", "https://chat.deepseek.com/"}, {"qwen", "https://chat.qwen.ai/"},
        {"claude", "https://claude.ai/"}, {"grok", "https://grok.com/"}, {"gemini", "https://gemini.google.com/"},
        {"kimi", "https://www.kimi.com/"}, {"glm", "https://chat.z.ai/"}
    };
    string selected = "";
    bool wantsChat;
    string closePreference = "keyboard";
    bool closeShortcut, exitInProgress, allowClose;
    NotifyIcon tray;
    ContextMenu trayMenu;
    readonly List<Form> hiddenOwnedForms = new List<Form>();
    bool pickingPartnerBundle;
    Rectangle chatBounds;

    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [STAThread] static void Main(string[] args) {
        string url = null, root = null, report = null, probe = null, title = "Workdesk · 工作台";
        string program = null, channel = null, python = null;
        bool entryPipe=false;
        for (int i=0; i+1<args.Length; i+=2) {
            if (args[i]=="--url") url=args[i+1];
            else if (args[i]=="--entry-pipe" && args[i+1]=="1") entryPipe=true;
            else if (args[i]=="--user-root") root=args[i+1];
            else if (args[i]=="--report") report=args[i+1];
            else if (args[i]=="--probe-base") probe=args[i+1];
            else if (args[i]=="--title") title=args[i+1];
            else if (args[i]=="--program-root") program=args[i+1];
            else if (args[i]=="--lifecycle-channel") channel=args[i+1];
            else if (args[i]=="--lifecycle-python") python=args[i+1];
            else return;
        }
        Uri uri=null;
        if (entryPipe) {
            if(url!=null || channel==null || probe!=null)return;
        } else if (!Uri.TryCreate(url, UriKind.Absolute, out uri) || uri.Scheme!="http" || uri.Host!="127.0.0.1" || !String.IsNullOrEmpty(uri.UserInfo) || !uri.AbsolutePath.StartsWith("/s/")) return;
        if (String.IsNullOrEmpty(root) || !Path.IsPathRooted(root)) return;
        if (title!="Workdesk · 工作台" && title!="Workdesk · 开发") return;
        if(channel!=null || program!=null || python!=null) {
            if((channel!="development" && channel!="release") || String.IsNullOrEmpty(program) ||
               String.IsNullOrEmpty(python) || !Path.IsPathRooted(program) || !Path.IsPathRooted(python)) return;
            program=Path.GetFullPath(program);
            python=Path.GetFullPath(python);
            string desktopRoot=Path.Combine(program,@"runtime\workdesk-desktop")+"\\";
            if(!Application.ExecutablePath.StartsWith(desktopRoot,StringComparison.OrdinalIgnoreCase) ||
               (channel=="release" && !String.Equals(python,Path.Combine(program,@"runtime\python\python.exe"),StringComparison.OrdinalIgnoreCase))) return;
        }
        if (probe!=null) {
            Uri p;
            if (!Uri.TryCreate(probe,UriKind.Absolute,out p) || p.Scheme!="http" || p.Host!="127.0.0.1" || p.Port!=uri.Port) return;
        }
        try {SetProcessDpiAwarenessContext(new IntPtr(-4));} catch (EntryPointNotFoundException) {}
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var windowIcon = new Icon(typeof(WorkdeskHost), "workdesk.ico"))
        using (var host = new WorkdeskHost(uri,root,report,probe,title,program,channel,python)) {
            host.Icon = windowIcon;
            Application.Run(host);
        }
    }

    WorkdeskHost(Uri url, string root, string report, string probe, string title,
                 string program, string channel, string python) {
        shellUrl=url;userRoot=root;reportPath=report;probeBase=probe;
        programRoot=program;lifecycleChannel=channel;lifecyclePython=python;
        measureEditor=channel=="development" && Environment.GetEnvironmentVariable("WORKDESK_MEASURE_STARTUP")=="1";
        Text=title;AutoScaleMode=AutoScaleMode.None;
        Size=new Size(1440,900);MinimumSize=new Size(780,560);
        StartPosition=FormStartPosition.CenterScreen;
        shell.Dock=DockStyle.Fill;Controls.Add(shell);Controls.Add(exitStatus);
        Shown+=async (sender,e)=>{
            if(lifecycleChannel!=null)InitializeTray();
            await Initialize();
        };
        FormClosing+=ConfirmWindowClose;
        FormClosed+=(sender,e)=>{
            if(tray!=null){tray.Visible=false;tray.Dispose();trayMenu.Dispose();}
            foreach(var c in chats.Values)c.View.Dispose();
            shell.Dispose();
        };
    }
    void InitializeTray() {
        trayMenu=new ContextMenu(new[] {
            new MenuItem("打开 Workdesk",(s,e)=>RestoreFromTray()),
            new MenuItem("退出 Workdesk",(s,e)=>ExitRegisteredInstance())
        });
        tray=new NotifyIcon {Icon=Icon, Text=Text, ContextMenu=trayMenu};
        tray.DoubleClick+=(s,e)=>RestoreFromTray();
        tray.Visible=true;
    }
    void HideOwnedForms(Form owner) {
        foreach(Form child in owner.OwnedForms) {
            if(!child.Visible)continue;
            hiddenOwnedForms.Add(child);
            HideOwnedForms(child);
            child.Hide();
        }
    }
    void HideToTray() {
        if(tray==null || exitInProgress || allowClose || !Visible)return;
        HideOwnedForms(this);
        Hide();
    }
    void RestoreFromTray() {
        if(IsDisposed || allowClose)return;
        if(!Visible)Show();
        if(WindowState==FormWindowState.Minimized)WindowState=FormWindowState.Normal;
        foreach(Form child in hiddenOwnedForms)if(!child.IsDisposed)child.Show(this);
        hiddenOwnedForms.Clear();
        Activate();
    }
    void ConfirmWindowClose(object sender,FormClosingEventArgs e) {
        if(allowClose || e.CloseReason!=CloseReason.UserClosing)return;
        if(lifecycleChannel!=null) {
            e.Cancel=true;
            closeShortcut=false;
            if(closePreference=="exit") ExitRegisteredInstance();
            else HideToTray();
            return;
        }
        bool confirm=closePreference=="always" || closePreference=="keyboard" && closeShortcut;
        closeShortcut=false;
        if(exitInProgress){e.Cancel=true;return;}
        if(!confirm)return;
        exitInProgress=true;
        try {e.Cancel=!ConfirmExit("关闭 Workdesk 窗口？后台工作会继续运行。");}
        finally {exitInProgress=false;}
    }
    bool ConfirmExit(string question) {
        return MessageBox.Show(this,question,"Workdesk",MessageBoxButtons.YesNo,MessageBoxIcon.Question,
                               MessageBoxDefaultButton.Button2)==DialogResult.Yes;
    }
    void ShowExitStatus(string text) {
        exitStatus.Text=text;
        exitStatus.Visible=true;
        exitStatus.BringToFront();
    }
    async void ExitRegisteredInstance() {
        if(exitInProgress || IsDisposed || allowClose)return;
        bool wasHidden=!Visible;
        exitInProgress=true;
        try {
            RestoreFromTray();
            ShowExitStatus("正在检查本实例的运行任务…");
            int state=await RunExitController("--probe");
            if(IsDisposed || allowClose)return;
            if(state==0) {
                ShowExitStatus("正在安全退出 Workdesk…");
                state=await RunExitController("");
            }
            if(IsDisposed || allowClose)return;
            // A task can begin after the read-only probe. Only the explicit Yes authorizes pausing.
            if(state==20) {
var decision=MessageBox.Show(this,"退出前需要处理以下活动\n\n"+exitReasons+
                    "\n\n是否暂停可停止的工作，等待本地收尾后退出？\n选择“否”打开运行监控，选择“取消”继续使用。",
                    "Workdesk · 本机活动",MessageBoxButtons.YesNoCancel,MessageBoxIcon.Question,MessageBoxDefaultButton.Button3);
                if(decision!=DialogResult.Yes) {
                    if(decision==DialogResult.No && shell.CoreWebView2!=null)
                        await shell.CoreWebView2.ExecuteScriptAsync("location.hash='#monitor'");
                    else if(wasHidden && !IsDisposed && !allowClose){HideOwnedForms(this);Hide();}
                    return;
                }
                if(IsDisposed || allowClose)return;
                ShowExitStatus("正在暂停任务并退出 Workdesk…");
                if(await RunExitController("--pause-running")!=0)
                    throw new InvalidOperationException("仍有任务正在运行，请查看任务状态后再退出。");
            }
            if(IsDisposed || allowClose)return;
            allowClose=true;
            Close();
        } catch(Exception error) {
            if(!IsDisposed && !allowClose)
                MessageBox.Show(this,error.Message,"Workdesk · 退出未完成",MessageBoxButtons.OK,MessageBoxIcon.Warning);
        } finally {
            exitInProgress=false;
            if(!IsDisposed)exitStatus.Visible=false;
        }
    }
    string exitReasons="";
        async Task<int> RunExitController(string option) {
        string script=Path.Combine(programRoot,"tools",lifecycleChannel=="release"?"release_instance.py":"dev_instance.py");
        int pid;
        using(var host=Process.GetCurrentProcess())pid=host.Id;
        var start=new ProcessStartInfo(lifecyclePython,
            "-I -B -X utf8 \""+script+"\" close-desktop --desktop-pid "+pid.ToString(CultureInfo.InvariantCulture)+" "+option);
        start.WorkingDirectory=programRoot;
        start.CreateNoWindow=true;
        start.UseShellExecute=false;
        start.RedirectStandardOutput=true;
        start.RedirectStandardError=true;
        start.StandardOutputEncoding=Encoding.UTF8;
        start.StandardErrorEncoding=Encoding.UTF8;
        foreach(string key in new System.Collections.ArrayList(start.EnvironmentVariables.Keys)) {
            if(key.StartsWith("WORKDESK_",StringComparison.OrdinalIgnoreCase) ||
               key.StartsWith("PYTHON",StringComparison.OrdinalIgnoreCase) ||
               key.Equals("NODE_OPTIONS",StringComparison.OrdinalIgnoreCase))start.EnvironmentVariables.Remove(key);
        }
        using(var process=Process.Start(start)) {
            var output=process.StandardOutput.ReadToEndAsync();
            var error=process.StandardError.ReadToEndAsync();
            await Task.WhenAll(output,error,Task.Run(()=>process.WaitForExit()));
            if(process.ExitCode==20)exitReasons=error.Result.Trim();
                if(process.ExitCode!=0 && process.ExitCode!=20) {
                string reason=error.Result.Trim();
                throw new InvalidOperationException(reason.Length>0?reason:"未取得本实例的安全退出回执，请查看本机服务状态。");
            }
            return process.ExitCode;
        }
    }
    void CloseFromShortcut() {
        if(exitInProgress || IsDisposed) return;
        closeShortcut=true;
        Close();
    }
    protected override bool ProcessCmdKey(ref Message msg,Keys keyData) {
        if(keyData==(Keys.Control|Keys.W) || keyData==(Keys.Alt|Keys.F4)) {CloseFromShortcut();return true;}
        return base.ProcessCmdKey(ref msg,keyData);
    }
    protected override void WndProc(ref Message msg) {
        // A second launch posts this to the existing verified main window, including when hidden.
        if(msg.Msg==0x851B && msg.WParam==IntPtr.Zero && msg.LParam==IntPtr.Zero && lifecycleChannel!=null) {
            RestoreFromTray();
            return;
        }
        // The verified external stop controller marks WM_CLOSE after the backend has retired.
        if(msg.Msg==0x0010 && msg.WParam.ToInt64()==0x5744434C && msg.LParam==IntPtr.Zero)
            allowClose=true;
        // A forwarded system key retains the Alt context bit even after the key was released.
        if(msg.Msg==0x0104 && msg.WParam.ToInt64()==(int)Keys.F4 && (msg.LParam.ToInt64() & (1L<<29))!=0) {
            CloseFromShortcut();
            return;
        }
        if(msg.Msg==0x0112 && (msg.WParam.ToInt64() & 0xfff0)==0xf060 &&
           (msg.LParam==IntPtr.Zero || msg.LParam.ToInt64()==-1 || (ModifierKeys & Keys.Alt)!=0))
            closeShortcut=true;
        base.WndProc(ref msg);
    }
    static Uri ReadEntry() {
        // The controller owns this anonymous pipe. There is no rendezvous
        // file or reusable launch URL, and EOF cancels an unverified launch.
        try {
            using(var input=Console.OpenStandardInput()) {
                var line=new StringBuilder();
                for(int i=0;i<128;i++) {
                    int ch=input.ReadByte();
                    if(ch==10) {
                        string raw=line.ToString();
                        Uri uri;
                        if(Regex.IsMatch(raw,@"\Ahttp://127\.0\.0\.1:[1-9][0-9]{0,4}/s/[A-Za-z0-9_-]{32}/\z",RegexOptions.CultureInvariant)
                            && Uri.TryCreate(raw,UriKind.Absolute,out uri))return uri;
                        return null;
                    }
                    if(ch<32 || ch>126)return null;
                    line.Append((char)ch);
                }
            }
        } catch(IOException) {}
        return null;
    }
    async Task Initialize() {
        try {
            Task<Uri> entry=null;
            Label opening=null;
            if(shellUrl==null) {
                entry=Task.Run(new Func<Uri>(ReadEntry));
                opening=new Label{Dock=DockStyle.Fill,BackColor=Color.White,ForeColor=Color.FromArgb(50,65,94),
                    Text="正在打开 Workdesk…",TextAlign=ContentAlignment.MiddleCenter};
                Controls.Add(opening);opening.BringToFront();
            }
            var env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(userRoot,"runtime","desktop","shell"));
            await shell.EnsureCoreWebView2Async(env);
            browserReady=startup.ElapsedMilliseconds;
            shell.CoreWebView2.Settings.AreHostObjectsAllowed=false;
            if(entry!=null) {
                shellUrl=await entry;
                if(shellUrl==null) {allowClose=true;Close();return;}
            }
            entryReady=startup.ElapsedMilliseconds;
            shell.CoreWebView2.NavigationStarting+=(sender,e)=> {
                Uri target;
                if (!Uri.TryCreate(e.Uri,UriKind.Absolute,out target) || target.GetLeftPart(UriPartial.Authority)!=shellUrl.GetLeftPart(UriPartial.Authority) || !target.AbsolutePath.StartsWith(shellUrl.AbsolutePath)) e.Cancel=true;
            };
            shell.CoreWebView2.NewWindowRequested+=(sender,e)=> {
                e.Handled=true;
                Uri target;
                if(!Uri.TryCreate(e.Uri,UriKind.Absolute,out target))return;
                if(e.IsUserInitiated && target.GetLeftPart(UriPartial.Authority)==shellUrl.GetLeftPart(UriPartial.Authority)
                   && target.AbsolutePath==shellUrl.AbsolutePath && target.UserInfo=="" && target.Query==""
                   && Regex.IsMatch(target.Fragment,@"\A#workspace/[0-9a-fA-F-]{36}/(?:group|codex|deepseek|claude|qwen|kimi|gemini|glm|grok)/(?:chat|work)\z")) {
                    var child=new WorkdeskHost(target,userRoot,null,null,Text,null,null,null);
                    child.Icon=Icon;
                    child.Show(this);
                } else if(target.Scheme=="https")OpenExternal(target);
            };
            shell.CoreWebView2.NavigationCompleted+=(sender,e)=>{
                if(opening!=null){opening.Dispose();opening=null;}
                if(pageReady==0 && e.IsSuccess){pageReady=startup.ElapsedMilliseconds;WriteReport();}
                if(probeBase!=null && e.IsSuccess)StartProbe();
            };
            shell.CoreWebView2.WebMessageReceived+=async (sender,e)=> {
                try {
                    Uri source=new Uri(e.Source);
                    if (source.GetLeftPart(UriPartial.Authority)!=shellUrl.GetLeftPart(UriPartial.Authority) || !source.AbsolutePath.StartsWith(shellUrl.AbsolutePath)) return;
                    var m=json.Deserialize<Dictionary<string,object>>(e.WebMessageAsJson);
                    if(m.ContainsKey("channel") && Convert.ToString(m["channel"])=="workdesk.window") {
                        string windowAction=m.ContainsKey("action")?Convert.ToString(m["action"]):"";
                        if(windowAction=="configure" && m.Count==3 && m.ContainsKey("close")) {
                            string value=Convert.ToString(m["close"]);
                            if(value=="always"||value=="keyboard"||value=="never")closePreference=value;
                            else if(value=="tray"||value=="exit")closePreference=lifecycleChannel!=null?value:"keyboard";
                        } else if(windowAction=="shortcut-close" && m.Count==2) CloseFromShortcut();
                        else if(windowAction=="hide-to-tray" && m.Count==2 && lifecycleChannel!=null) HideToTray();
                        else if(measureEditor && editorReady==0 && windowAction=="editor-ready" && m.Count==2 && source.AbsolutePath==shellUrl.AbsolutePath) {
                            editorReady=startup.ElapsedMilliseconds;
                            WriteReport();
                        }
                        return;
                    }
                    if (!m.ContainsKey("channel")) return;
                    if (Equals(m["channel"],BundleChannel)) {
                        await RequestPartnerBundle(source,m);
                        return;
                    }
                    if ((string)m["channel"]=="workdesk.work.login") {
                        if(Equals(m.ContainsKey("action")?m["action"]:null,"open")) {await OpenWorkLogin(source,m);return;}
                        Uri target;
                        if(source.AbsolutePath==shellUrl.AbsolutePath && IsWorkLoginPage(source) && m.Count==2 && m.ContainsKey("url") &&
                           Uri.TryCreate(m["url"] as string,UriKind.Absolute,out target) && IsLocalWorkLogin(target)) {
                            try {OpenExternal(target);}
                            catch(Exception) {MessageBox.Show(this,"未能打开官方登录页面。请检查默认浏览器后重试。","Workdesk",MessageBoxButtons.OK,MessageBoxIcon.Warning);}
                        }
                        return;
                    }
                    if ((string)m["channel"]!="workdesk.chat") return;
                    string action=Convert.ToString(m["action"]);
                    if (action=="hide") {wantsChat=false;HideChats();WriteReport();return;}
                    string provider=Convert.ToString(m["provider"]);
                    if (!sites.ContainsKey(provider)) return;
                    if (action=="reset") {if(chats.ContainsKey(provider)){var current=chats[provider];current.Ready=false;current.Status="loading";current.View.Visible=false;string start=Target(provider,null);if(current.View.Source!=null && current.View.Source.AbsoluteUri==start)current.View.Reload();else current.View.Source=new Uri(start);}return;}
                    if (action=="bounds") {UpdateBounds(m);LayoutSelected();return;}
                    if (action=="reload") {if(chats.ContainsKey(provider))chats[provider].View.Reload();else await ShowChat(provider,null);return;}
                    if (action!="show") return;
                    selected=provider;wantsChat=true;UpdateBounds(m);HideChats();
                    string requested=m.ContainsKey("url")?Convert.ToString(m["url"]):null;
                    await ShowChat(provider,requested);
                } catch(Exception exc) {Publish("error",exc.GetType().Name);}
            };
            await shell.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync("if(location.origin==="+json.Serialize(shellUrl.GetLeftPart(UriPartial.Authority))+"){window.WorkdeskDesktop={engine:'WebView2',chatViews:true,windowPreferences:true,tray:"+(lifecycleChannel!=null?"true":"false")+",workLoginLinks:true,partnerBundlePicker:true};}");
            // Forward only deliberate clicks on the shell's official Work login
            // link. Generic popups and all remote views keep their old rules.
            await shell.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(
                "if(window===top && location.origin==="+json.Serialize(shellUrl.GetLeftPart(UriPartial.Authority))+" && location.pathname==="+json.Serialize(shellUrl.AbsolutePath)+")"+
                "document.addEventListener('click',e=>{const a=e.target.closest?.('a.wd-partners-login-link');"+
                "if(!e.isTrusted||e.button!==0||!a||a.dataset.workLoginManaged==='true'||a.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(a.hostname)||"+
                "!new RegExp("+json.Serialize("^(?:"+WorkLoginRoute+")$")+").test(location.hash))return;"+
                "e.preventDefault();chrome.webview.postMessage({channel:'workdesk.work.login',url:a.href});},true);");
            // Opt-in local timing without enabling the WebView accessibility tree.
            // Only check the main composer's layout. Never read or set its value.
            if(measureEditor)await shell.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(
                "if(window===top && location.origin==="+json.Serialize(shellUrl.GetLeftPart(UriPartial.Authority))+" && location.pathname==="+json.Serialize(shellUrl.AbsolutePath)+@")
                document.addEventListener('DOMContentLoaded',()=>{
                    const until=performance.now()+10000;
                    let last=null;
                    function check(){
                        const box=document.querySelector('#workspace-stage textarea:is([aria-label=聊天消息],[aria-label=委托指令]):enabled:not([readonly])');
                        if(box && !box.closest('[inert]') && document.visibilityState==='visible'){
                            const r=box.getBoundingClientRect();
                            if(r.width>165 && r.height>=15 && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===box){
                                if(last===box){
                                    chrome.webview.postMessage({channel:'workdesk.window',action:'editor-ready'});
                                    return;
                                }
                                last=box;
                            }else last=null;
                        }else last=null;
                        if(performance.now()<until)requestAnimationFrame(check);
                    }
                    requestAnimationFrame(check);
                },{once:true});");
            shell.Source=shellUrl;WriteReport();
        } catch(Exception exc) {
            WriteFailure(exc);
            MessageBox.Show("Workdesk桌面视图未能启动。请查看本地桌面诊断记录。","Workdesk",MessageBoxButtons.OK,MessageBoxIcon.Error);
            allowClose=true;
            Close();
        }
    }
    const string BundleChannel="workdesk.partner.bundle";
    void ReplyPartnerBundle(string requestId,string path,string error) {
        if(!IsDisposed && shell.CoreWebView2!=null)
            shell.CoreWebView2.PostWebMessageAsJson(json.Serialize(new {channel=BundleChannel,requestId,path,error}));
    }
    async Task RequestPartnerBundle(Uri source,Dictionary<string,object> message) {
        object rawId;
        if(source.AbsolutePath!=shellUrl.AbsolutePath || message.Count!=2 ||
           !message.TryGetValue("requestId",out rawId) || !(rawId is string) ||
           !Regex.IsMatch((string)rawId,@"\A[A-Za-z0-9_-]{1,80}\z"))return;
        string requestId=(string)rawId;
        if(!Regex.IsMatch(source.Fragment,@"\A#settings/(?:accounts(?:/[^/?#]+)?|partners/[^/?#]+(?:/account|/api|/versions)?)\z",RegexOptions.CultureInvariant)) {
            ReplyPartnerBundle(requestId,null,"请在伙伴的「安装与本地版本」页重新选择补充包。");
            return;
        }
        if(pickingPartnerBundle) {
            ReplyPartnerBundle(requestId,null,"已有补充包选择窗口，请先完成选择或取消。");
            return;
        }
        pickingPartnerBundle=true;
        string path=null,error=null;
        try {
            // Leave WebMessageReceived before showing modal UI. WebView2's Source can
            // still contain the previous fragment during a same-document navigation.
            await Task.Yield();
            if(IsDisposed || shell.CoreWebView2==null)return;
            string page=json.Deserialize<string>(await shell.CoreWebView2.ExecuteScriptAsync("location.href"));
            if(page!=source.OriginalString) {
                ReplyPartnerBundle(requestId,null,"页面已切换，请重新选择补充包。");
                return;
            }
            shell.CoreWebView2.PostWebMessageAsJson(json.Serialize(new {channel=BundleChannel+".opening",requestId}));
            using(var dialog=new OpenFileDialog()) {
                dialog.Title="导入本地补充包";
                dialog.Filter="Workdesk 伙伴补充包 (*.wdpa; *.wdpartner)|*.wdpa;*.wdpartner";
                dialog.CheckFileExists=true;
                dialog.RestoreDirectory=true;
                if(dialog.ShowDialog(this)==DialogResult.OK)path=dialog.FileName;
            }
        } catch(Exception) {
            error="未能打开补充包选择窗口，请重试。";
        } finally {
            pickingPartnerBundle=false;
        }
        if(!IsDisposed && shell.CoreWebView2!=null && shell.CoreWebView2.Source==source.OriginalString)
            ReplyPartnerBundle(requestId,path,error);
    }
    void UpdateBounds(Dictionary<string,object> m) {
        var b=(Dictionary<string,object>)m["bounds"];
        double ratio=m.ContainsKey("scale")?Convert.ToDouble(m["scale"],CultureInfo.InvariantCulture):1;
        ratio=Math.Max(.5,Math.Min(4,ratio));
        int x=Math.Max(0,(int)Math.Round(Convert.ToDouble(b["x"])*ratio));
        int y=Math.Max(0,(int)Math.Round(Convert.ToDouble(b["y"])*ratio));
        int w=Math.Max(0,(int)Math.Round(Convert.ToDouble(b["width"])*ratio));
        int h=Math.Max(0,(int)Math.Round(Convert.ToDouble(b["height"])*ratio));
        chatBounds=Rectangle.Intersect(new Rectangle(x,y,w,h),ClientRectangle);
    }
    void HideChats() {foreach(var c in chats.Values)c.View.Visible=false;}
    void LayoutSelected() {
        if (!chats.ContainsKey(selected)) return;
        var c=chats[selected];c.View.Bounds=chatBounds;
        c.View.Visible=wantsChat && c.Ready && chatBounds.Width>20 && chatBounds.Height>20;
        if(c.View.Visible)c.View.BringToFront();
    }
    string Target(string provider,string requested) {
        if(probeBase!=null)return probeBase.TrimEnd('/')+"/"+provider;
        if(String.IsNullOrEmpty(requested))return sites[provider];
        Uri uri;
        if (!Uri.TryCreate(requested,UriKind.Absolute,out uri) || uri.Scheme!="https" || uri.Host!=new Uri(sites[provider]).Host || !String.IsNullOrEmpty(uri.UserInfo) || !uri.IsDefaultPort) throw new ArgumentException("Official Chat URL required");
        return uri.AbsoluteUri;
    }
    async Task ShowChat(string provider,string requested) {
        try {await ShowChatCore(provider,requested);}
        catch {
            ChatView failed;
            if(chats.TryGetValue(provider,out failed) && failed.View.CoreWebView2==null) {chats.Remove(provider);failed.View.Dispose();}
            throw;
        }
    }
    async Task ShowChatCore(string provider,string requested) {
        string target=Target(provider,requested);
        ChatView c;
        if(chats.TryGetValue(provider,out c)) {
            if(c.View.CoreWebView2==null) {Publish("loading","");return;}
            if(!String.IsNullOrEmpty(requested) && c.View.Source.AbsoluteUri!=target) {c.Ready=false;c.View.Source=new Uri(target);}
            if(selected==provider){LayoutSelected();Publish(c.Status,"");}
            return;
        }
        c=new ChatView {View=new WebView2()};chats.Add(provider,c);
        c.View.Visible=false;Controls.Add(c.View);c.View.Bounds=chatBounds;
        Publish("loading","");
        // Stable provider profiles survive UI URL/revision changes and normal
        // restarts. Never clear browsing data or copy cookies to the shell.
        var env=await OpenChatProfile(c.View,provider);
        var core=c.View.CoreWebView2;
        RestrictChatView(core,env,this);
        core.NavigationStarting+=(sender,e)=> {
            if(e.Cancel)return;
            c.Status="loading";if(selected==provider)Publish("loading","");
        };
        core.SourceChanged+=(sender,e)=> {Uri uri;if(Uri.TryCreate(core.Source,UriKind.Absolute,out uri))c.Host=uri.Host;WriteReport();};
        core.NavigationCompleted+= (sender,e)=> {
            c.Ready=true;c.Status=e.IsSuccess?"ready":"error";
            if(selected==provider){LayoutSelected();Publish(c.Status,e.IsSuccess?"":e.WebErrorStatus.ToString());}
            WriteReport();
        };
        core.ProcessFailed+=(sender,e)=> {c.Status="error";c.Ready=false;if(selected==provider){LayoutSelected();Publish("error","WebViewProcessFailed");}WriteReport();};
        c.View.Source=new Uri(target);
        if(selected==provider)LayoutSelected();
    }
    // Test-only partial implementation is compiled into a separate fixture executable.
    partial void StartProbe();
    partial void ProbeExternalOpen(Uri uri,ref bool handled);
    void Publish(string status,string error) {
        if(shell.CoreWebView2!=null)shell.CoreWebView2.PostWebMessageAsJson(json.Serialize(new {channel="workdesk.chat",provider=selected,status=status,error=error}));
        WriteReport();
    }
    bool IsLocalWorkLogin(Uri uri) {
        return uri.Scheme=="http" && uri.IsLoopback && uri.Port!=shellUrl.Port &&
            Regex.IsMatch(uri.OriginalString,@"\Ahttp://(?:127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}/\?token=[A-Za-z0-9_-]{20,128}\z",RegexOptions.CultureInvariant);
    }
    const string WorkLoginRoute=@"#connect|#settings/accounts(?:/[^/?#]+)?|#settings/partners/[^/?#]+(?:/account)?";
    static bool IsWorkLoginPage(Uri source) {
        return Regex.IsMatch(source.Fragment,@"\A(?:"+WorkLoginRoute+@")\z",RegexOptions.CultureInvariant);
    }
    async Task OpenWorkLogin(Uri source,Dictionary<string,object> message) {
        object rawId,rawProvider,rawUrl;
        if(!message.TryGetValue("requestId",out rawId) || !(rawId is string) || !Regex.IsMatch((string)rawId,@"\A[A-Za-z0-9_-]{1,80}\z"))return;
        string requestId=(string)rawId,state="FAILED",note="当前授权链接不可用，请核对登录状态后重试。";
        try {
            Uri target;
            if(source.AbsolutePath==shellUrl.AbsolutePath && IsWorkLoginPage(source) && message.Count==5 &&
               message.TryGetValue("provider",out rawProvider) && rawProvider is string && sites.ContainsKey((string)rawProvider) &&
               message.TryGetValue("url",out rawUrl) && rawUrl is string && ((string)rawUrl).Length<=8192 &&
               Uri.TryCreate((string)rawUrl,UriKind.Absolute,out target) && String.IsNullOrEmpty(target.UserInfo) &&
               (target.Scheme=="https" && target.IsDefaultPort || (string)rawProvider=="deepseek" && IsLocalWorkLogin(target))) {
                // A request can only launch the exact link currently displayed
                // for this partner in the shell, not an arbitrary browser URL.
                string test="(location.hash==="+json.Serialize(source.Fragment)+" && "+
                    "Array.from(document.querySelectorAll('a.wd-partners-login-link')).some(a=>a.getClientRects().length>0 && a.dataset.workLoginProvider==="+
                    json.Serialize(rawProvider)+" && a.href==="+json.Serialize((string)rawUrl)+"))";
                if(await shell.CoreWebView2.ExecuteScriptAsync(test)=="true") {
                    note="无法打开默认浏览器，请检查浏览器后重试。";
                    OpenExternal(target);
                    state="OPENED";note="已交给默认浏览器，请在浏览器完成授权。";
                }
            }
        } catch(Exception) { }
        if(!IsDisposed && shell.CoreWebView2!=null) shell.CoreWebView2.PostWebMessageAsJson(json.Serialize(new {channel="workdesk.work.login",requestId,state=state,message=note}));
    }
    void OpenExternal(Uri uri) {
        bool handled=false;
        if(probeBase!=null)ProbeExternalOpen(uri,ref handled);
        if(!handled)Process.Start(new ProcessStartInfo(uri.AbsoluteUri) {UseShellExecute=true});
    }
    void WriteFailure(Exception exc) {if(reportPath!=null){Directory.CreateDirectory(Path.GetDirectoryName(reportPath));File.WriteAllText(reportPath,json.Serialize(new {engine="WebView2",status="error",error=exc.GetType().Name,message=exc.Message}));}}
    void WriteReport() {
        if(reportPath==null)return;
        try {
            var views=new Dictionary<string,object>();foreach(var pair in chats)views[pair.Key]=new {status=pair.Value.Status,host=pair.Value.Host,visible=pair.Value.View.Visible};
            Directory.CreateDirectory(Path.GetDirectoryName(reportPath));
            File.WriteAllText(reportPath,json.Serialize(new {engine="WebView2",browser_ready_ms=browserReady,entry_ready_ms=entryReady,page_ready_ms=pageReady,editor_ready_ms=editorReady,title=Text,active=selected,chat_visible=wantsChat,views=views,width=ClientSize.Width,height=ClientSize.Height,window_width=Width,window_height=Height,pid=Process.GetCurrentProcess().Id,updated=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()/1000.0,remote_host_objects=false,remote_web_messages=false}));
        }catch(IOException) {}
    }
}
