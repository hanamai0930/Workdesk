using System;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed partial class WorkdeskHost {
    string ChatProfile(string provider) {
        return Path.Combine(userRoot,"browser-profiles","official-chat",provider);
    }
    static Task UseChatProfile(WebView2 view,CoreWebView2Environment env) {
        var profile=env.CreateCoreWebView2ControllerOptions();
        profile.ProfileName="Default";
        profile.IsInPrivateModeEnabled=false;
        return view.EnsureCoreWebView2Async(env,profile);
    }
    async Task<CoreWebView2Environment> OpenChatProfile(WebView2 view,string provider) {
        var env=await CoreWebView2Environment.CreateAsync(null,ChatProfile(provider));
        await UseChatProfile(view,env);
        return env;
    }
    bool TryChatNavigation(string value,out Uri uri) {
        return Uri.TryCreate(value,UriKind.Absolute,out uri) && String.IsNullOrEmpty(uri.UserInfo) &&
            (uri.Scheme=="https" || probeBase!=null && uri.Scheme=="http" && uri.Host=="127.0.0.1" && uri.Port==shellUrl.Port);
    }
    void RestrictChatView(CoreWebView2 core,CoreWebView2Environment env,Form owner) {
        core.Settings.IsPasswordAutosaveEnabled=false;
        core.Settings.IsGeneralAutofillEnabled=false;
        core.Settings.AreHostObjectsAllowed=false;
        core.Settings.IsWebMessageEnabled=false;
        core.NavigationStarting+=(sender,e)=>{
            Uri uri;
            if(!TryChatNavigation(e.Uri,out uri))e.Cancel=true;
        };
        core.NewWindowRequested+=async (sender,e)=>{
            var deferral=e.GetDeferral();
            Form popup=null;
            try {
                e.Handled=true;
                Uri uri;
                if(!TryChatNavigation(e.Uri,out uri))return;
                popup=new Form {Text="官方聊天 · "+uri.Host,Width=1000,Height=800,StartPosition=FormStartPosition.CenterParent};
                var view=new WebView2 {Dock=DockStyle.Fill};
                popup.Controls.Add(view);
                popup.Show(owner);
                // Auth popups share the opener's provider profile. Closing a
                // window only closes its view, leaving browser sessions intact.
                await UseChatProfile(view,env);
                RestrictChatView(view.CoreWebView2,env,popup);
                view.CoreWebView2.WindowCloseRequested+=(s,args)=>popup.Close();
                e.NewWindow=view.CoreWebView2;
            } catch (Exception) {
                if(popup!=null)popup.Close();
            } finally {deferral.Complete();}
        };
    }
}
