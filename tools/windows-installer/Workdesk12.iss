; Workdesk 1.2 per-user installer. Build with build_12.py.
#define ProductId "Workdesk-1.2-Windows-x64"
#define OfflineWebView "MicrosoftEdgeWebView2RuntimeInstallerX64.exe"

#ifndef DisplayVersion
#define DisplayVersion "1.2.1"
#define FileVersion "1.2.1.0"
#endif
#if Int(Copy(FileVersion, 1, Pos(".", FileVersion) - 1)) >= 2
#define CurrentBrand
#define VisibleName "Workdesk"
#else
#define VisibleName "Workdesk 1.2"
#endif
[Setup]
AppId={#ProductId}
AppName={#VisibleName}
AppVersion={#DisplayVersion}
#ifdef CurrentBrand
AppVerName=Workdesk
UninstallDisplayName=Workdesk
SetupIconFile=..\..\workdesk-ui\desktop\workdesk.ico
UsePreviousGroup=no
DefaultGroupName={code:StartGroup}
#else
AppVerName=Workdesk {#DisplayVersion}
DefaultGroupName={#VisibleName}
UninstallDisplayName=Workdesk {#DisplayVersion}
#endif
AppPublisher=Workdesk
DefaultDirName={localappdata}\Programs\Workdesk-1.2
UninstallDisplayIcon={app}\Workdesk.exe
VersionInfoVersion={#FileVersion}
VersionInfoDescription=Workdesk {#DisplayVersion} Windows x64 Installer
VersionInfoProductName=Workdesk
OutputDir={#OutputRoot}
OutputBaseFilename=Workdesk-Setup-{#DisplayVersion}-x64
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0.17763
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
DisableDirPage=no
DisableProgramGroupPage=yes
AllowNoIcons=yes
CloseApplications=no
RestartApplications=no
SetupLogging=yes

[Languages]
Name: "zhcn"; MessagesFile: "{#DependencyRoot}\ChineseSimplified.isl"

[Tasks]
Name: "import101"; Description: "从已停止的 Workdesk 1.0.1 安装版复制资料"; GroupDescription: "升级资料"; Flags: unchecked; Check: HasOldData
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "快捷方式"; Flags: unchecked

[Files]
Source: "{#ProgramRoot}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#ToolsRoot}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs
Source: "{#NoticesRoot}\*"; DestDir: "{app}\第三方许可与源码"; Flags: ignoreversion recursesubdirs
Source: "{#DependencyRoot}\{#OfflineWebView}"; Flags: dontcopy nocompression

[Icons]
Name: "{group}\{#VisibleName}"; Filename: "{app}\Workdesk.exe"; WorkingDir: "{app}"
#ifdef CurrentBrand
Name: "{group}\Workdesk 使用指南"; Filename: "{app}\指南\Workdesk使用指南.html"; IconFilename: "{app}\Workdesk.exe"
Name: "{group}\伙伴管理"; Filename: "{app}\Workdesk-Partners.exe"; IconFilename: "{app}\Workdesk.exe"; WorkingDir: "{app}"
Name: "{group}\导入 1.0.1 资料"; Filename: "{app}\runtime\python\pythonw.exe"; Parameters: "-I -B -X utf8 ""{app}\tools\release_upgrade.py"" import --notify"; WorkingDir: "{app}"; IconFilename: "{app}\Workdesk.exe"; Check: HasOldData
Name: "{userdesktop}\{code:DesktopShortcut}"; Filename: "{app}\Workdesk.exe"; WorkingDir: "{app}"; Tasks: desktopicon
#else
Name: "{group}\伙伴管理"; Filename: "{app}\Workdesk-Partners.exe"; WorkingDir: "{app}"
Name: "{group}\导入 1.0.1 资料"; Filename: "{app}\runtime\python\pythonw.exe"; Parameters: "-I -B -X utf8 ""{app}\tools\release_upgrade.py"" import --notify"; WorkingDir: "{app}"; Check: HasOldData
Name: "{userdesktop}\{#VisibleName}"; Filename: "{app}\Workdesk.exe"; WorkingDir: "{app}"; Tasks: desktopicon
#endif
Name: "{group}\停止 {#VisibleName}"; Filename: "{app}\Workdesk.exe"; Parameters: "--stop"; WorkingDir: "{app}"

[Run]
Filename: "{app}\Workdesk-Partners.exe"; Parameters: "--package-dir ""{src}\partners"""; WorkingDir: "{app}"; Description: "选择要安装的工作伙伴"; Flags: postinstall skipifsilent; Check: ImportSucceeded
Filename: "{app}\Workdesk.exe"; WorkingDir: "{app}"; Description: "打开 {#VisibleName}"; Flags: postinstall nowait skipifsilent; Check: ImportSucceeded

[UninstallDelete]
Type: files; Name: "{app}\installer.sha256"

[Code]
const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductId}_is1';
  WebViewKey = 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
var
  ImportFailed: Boolean;

#ifdef CurrentBrand
  PreviousGroup: String;

function ShortcutTargets(const Link, Target: String): Boolean;
var Shell, Shortcut: Variant;
begin
  Result := False;
  if not FileExists(Link) then Exit;
  try
    Shell := CreateOleObject('WScript.Shell');
    Shortcut := Shell.CreateShortcut(Link);
    Result := CompareText(Shortcut.TargetPath, Target) = 0;
  except
    Log('Unable to identify shortcut: ' + Link);
  end;
end;

function EarlierProductRegistered: Boolean;
var Prefix: String;
begin
  Prefix := 'Software\Microsoft\Windows\CurrentVersion\Uninstall\';
  Result := RegKeyExists(HKCU64, Prefix + 'Workdesk-Windows-x64_is1') or
            RegKeyExists(HKCU64, Prefix + 'Workdesk-1_0-Installer-Test_is1');
end;

function StartGroup(Param: String): String;
var Saved, Folder: String; N: Integer;
begin
  if RegQueryStringValue(HKCU64, UninstallKey, 'Inno Setup: Icon Group', Saved) and
     (Saved <> '') and (CompareText(Saved, 'Workdesk 1.2') <> 0) then begin
    Result := Saved; Exit;
  end;
  Folder := ExpandConstant('{userprograms}\');
  Result := 'Workdesk';
  if not EarlierProductRegistered and not DirExists(Folder + Result) then Exit;
  Result := 'Workdesk（安装版）';
  N := 1;
  while DirExists(Folder + Result) do begin
    N := N + 1;
    Result := 'Workdesk（安装版 ' + IntToStr(N) + '）';
  end;
end;

function DesktopShortcut(Param: String): String;
var Folder, Target: String; N: Integer;
begin
  Folder := ExpandConstant('{userdesktop}\');
  Target := ExpandConstant('{app}\Workdesk.exe');
  Result := 'Workdesk（安装版）';
  if ShortcutTargets(Folder + Result + '.lnk', Target) then Exit;
  Result := 'Workdesk';
  if not EarlierProductRegistered and
     (not FileExists(Folder + Result + '.lnk') or ShortcutTargets(Folder + Result + '.lnk', Target)) then Exit;
  Result := 'Workdesk（安装版）';
  N := 1;
  while FileExists(Folder + Result + '.lnk') and
        not ShortcutTargets(Folder + Result + '.lnk', Target) do begin
    N := N + 1;
    Result := 'Workdesk（安装版 ' + IntToStr(N) + '）';
  end;
end;

procedure RetireShortcut(const Link, Target: String);
begin
  if ShortcutTargets(Link, Target) then
    if not DeleteFile(Link) then Log('Could not remove superseded shortcut: ' + Link);
end;

procedure RetireOldShortcuts;
var OldGroup, AppDir: String;
begin
  if WizardNoIcons or (PreviousGroup = '') then Exit;
  AppDir := ExpandConstant('{app}\');
  if CompareText(PreviousGroup, 'Workdesk 1.2') = 0 then
    OldGroup := ExpandConstant('{userprograms}\Workdesk 1.2\')
  else if CompareText(PreviousGroup, WizardGroupValue) = 0 then
    OldGroup := ExpandConstant('{group}\')
  else OldGroup := '';
  RetireShortcut(ExpandConstant('{userdesktop}\Workdesk 1.2.lnk'), AppDir + 'Workdesk.exe');
  if OldGroup = '' then Exit;
  RetireShortcut(OldGroup + 'Workdesk 1.2.lnk', AppDir + 'Workdesk.exe');
  RetireShortcut(OldGroup + '停止 Workdesk 1.2.lnk', AppDir + 'Workdesk.exe');
  if CompareText(OldGroup, ExpandConstant('{group}\')) <> 0 then begin
    RetireShortcut(OldGroup + '伙伴管理.lnk', AppDir + 'Workdesk-Partners.exe');
    RetireShortcut(OldGroup + '导入 1.0.1 资料.lnk', AppDir + 'runtime\python\pythonw.exe');
    RemoveDir(OldGroup);
  end;
end;
#endif

function HasOldData: Boolean;
var Root: String;
begin
  Root := GetEnv('WORKDESK_RELEASE_DATA_HOME');
  if Root = '' then Root := AddBackslash(GetEnv('USERPROFILE')) + '.workdesk-release';
  Root := AddBackslash(Root);
  Result := FileExists(Root + 'config\locations.json') or FileExists(Root + 'libraries\main\tasks.sqlite3');
end;

function ImportSucceeded: Boolean;
begin
  Result := not ImportFailed;
end;

function IsEmptyDirectory(const Directory: String): Boolean;
var Entry: TFindRec;
begin
  Result := True;
  if FindFirst(AddBackslash(Directory) + '*', Entry) then
    try
      repeat
        if (Entry.Name <> '.') and (Entry.Name <> '..') then begin Result := False; Exit; end;
      until not FindNext(Entry);
    finally
      FindClose(Entry);
    end;
end;

function Attributes(Name: String): Cardinal;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function HasReparseParent(Directory: String): Boolean;
var Parent: String; Attr: Cardinal;
begin
  Result := True;
  repeat
    Attr := Attributes(Directory);
    if (Attr <> $FFFFFFFF) and ((Attr and $400) <> 0) then Exit;
    Parent := ExtractFileDir(Directory);
    if Parent = Directory then Break;
    Directory := Parent;
  until Directory = '';
  Result := False;
end;

function Within(const Candidate, Root: String): Boolean;
begin
  Result := Pos(UpperCase(AddBackslash(Root)), UpperCase(AddBackslash(Candidate))) = 1;
end;

function DestinationAllowed(Directory: String): Boolean;
var Previous, Home: String;
begin
  Result := False;
  Directory := RemoveBackslashUnlessRoot(ExpandFileName(Directory));
  Home := AddBackslash(GetEnv('USERPROFILE'));
  if (Length(Directory) <= 3) or (Pos('\\', Directory) = 1) or HasReparseParent(Directory) then Exit;
  if Within(Directory, Home + '.workdesk') or Within(Directory, Home + '.workdesk-release') or
     Within(Directory, ExpandConstant('{localappdata}\Workdesk-v1.2')) or
     Within(Directory, 'C:\Workdesk') or Within(Directory, 'C:\Workdesk-dev\repo') or
     Within(Directory, 'C:\Workdesk-dev\user') then Exit;
  if not DirExists(Directory) then begin Result := not FileExists(Directory); Exit; end;
  if IsEmptyDirectory(Directory) then begin Result := True; Exit; end;
  Result := RegQueryStringValue(HKCU64, UninstallKey, 'InstallLocation', Previous) and
    (CompareText(AddBackslash(Directory),AddBackslash(Previous)) = 0) and
    FileExists(AddBackslash(Directory) + 'Workdesk.exe') and FileExists(AddBackslash(Directory) + 'release.json');
end;

function AppStopped(const Folder: String): Boolean;
var Code: Integer; Previous, Exe: String;
begin
  Result := True;
  if not RegQueryStringValue(HKCU64, UninstallKey, 'InstallLocation', Previous) then Exit;
  Result := CompareText(AddBackslash(Folder),AddBackslash(Previous)) = 0;
  if not Result then Exit;
  Exe := AddBackslash(Folder) + 'Workdesk.exe';
  Result := FileExists(Exe) and Exec(Exe, '--check-stopped', Folder, SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
end;

function WebViewReady: Boolean;
var V: String;
begin
  Result := (RegQueryStringValue(HKLM32,WebViewKey,'pv',V) or
             RegQueryStringValue(HKLM64,WebViewKey,'pv',V) or
             RegQueryStringValue(HKCU32,WebViewKey,'pv',V) or
             RegQueryStringValue(HKCU64,WebViewKey,'pv',V)) and (Trim(V) <> '') and (V <> '0.0.0.0');
end;

function NextButtonClick(PageID: Integer): Boolean;
begin
  Result := True;
  if (PageID = wpSelectDir) and not DestinationAllowed(WizardDirValue) then begin
    MsgBox('请选择空目录，或已有 {#VisibleName} 的安装目录。',mbError,MB_OK);
    Result := False;
  end;
end;

function HasVisualCppFile(const Name: String): Boolean;
var HighVersion, LowVersion: Cardinal;
begin
  Result := GetVersionNumbers(ExpandConstant('{sys}\' + Name), HighVersion, LowVersion);
  if Result then Result := (HighVersion > ((14 shl 16) + 44)) or
    ((HighVersion = ((14 shl 16) + 44)) and ((LowVersion shr 16) >= 35208));
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var Code: Integer; Folder: String;
begin
  Result := '';
  Folder := ExpandConstant('{app}');
  if not DestinationAllowed(Folder) then begin Result := '安装目标目录不适用。'; Exit; end;
  if not AppStopped(Folder) then begin Result := '已有 {#VisibleName} 安装。请在原位置更新，并先从开始菜单安全停止该实例。'; Exit; end;
  if not (HasVisualCppFile('msvcp140.dll') and HasVisualCppFile('vcruntime140.dll') and
          HasVisualCppFile('vcruntime140_1.dll')) then begin
    Result := '请先安装微软 Visual C++ v14 x64 运行库，再运行此安装程序。' + #13#10 +
      'https://aka.ms/vc14/vc_redist.x64.exe';
    Exit;
  end;
  if WebViewReady then Exit;
  ExtractTemporaryFile('{#OfflineWebView}');
  if not Exec(ExpandConstant('{tmp}\{#OfflineWebView}'), '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, Code) or not WebViewReady then
  begin
    NeedsRestart := (Code = 3010) or (Code = 1641);
    Result := 'WebView2 安装未完成，错误码 ' + IntToStr(Code) + '。';
  end;
end;

function GetNotifyArgument: String;
begin
  if WizardSilent then Result := '' else Result := ' --notify';
end;

function InstallerProcessId: Cardinal;
  external 'GetCurrentProcessId@kernel32.dll stdcall';

procedure CacheSetupForRecovery;
var Folder, Original, Target, Hash, Stage: String;
begin
  Original := ExpandConstant('{srcexe}');
  Folder := AddBackslash(GetEnv('LOCALAPPDATA')) + 'Workdesk-v1.2\installer-cache\{#DisplayVersion}';
  if (GetEnv('LOCALAPPDATA') = '') or HasReparseParent(Folder) then RaiseException('更新恢复包位置无效。');
  if not ForceDirectories(Folder) then RaiseException('无法保存更新恢复包。');
  Hash := GetSHA256OfFile(Original);
  Target := AddBackslash(Folder) + Hash + '.exe';
  if CompareText(ExpandFileName(Original), ExpandFileName(Target)) <> 0 then begin
    if not FileExists(Target) then begin
      Stage := Target + '.' + IntToStr(InstallerProcessId) + '.partial';
      try
        if not FileCopy(Original, Stage, False) then RaiseException('更新恢复包复制失败。');
        if CompareText(Hash,GetSHA256OfFile(Stage)) <> 0 then RaiseException('暂存的恢复包摘要不符。');
        if not RenameFile(Stage,Target) and not FileExists(Target) then RaiseException('保存更新恢复包失败。');
      finally
        if FileExists(Stage) then DeleteFile(Stage);
      end;
    end;
  end;
  if CompareText(Hash,GetSHA256OfFile(Target)) <> 0 then RaiseException('更新恢复包摘要不符。');
  if not SaveStringToFile(ExpandConstant('{app}\installer.sha256'),Hash,False) then RaiseException('无法保存更新恢复依据。');
end;

procedure CurStepChanged(CurStep: TSetupStep);
var Code: Integer;
begin
#ifdef CurrentBrand
  if CurStep = ssInstall then
    RegQueryStringValue(HKCU64, UninstallKey, 'Inno Setup: Icon Group', PreviousGroup);
#endif
  if CurStep = ssPostInstall then
    CacheSetupForRecovery;
  if (CurStep = ssPostInstall) and WizardIsTaskSelected('import101') then
  begin
    ImportFailed := not Exec(ExpandConstant('{app}\runtime\python\python.exe'),
      '-I -B -X utf8 "' + ExpandConstant('{app}\tools\release_upgrade.py') + '" import' +
      GetNotifyArgument, ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0);
    if ImportFailed then Log('Workdesk 1.0.1 import failed; the original data is retained.');
  end;
#ifdef CurrentBrand
  if CurStep = ssDone then RetireOldShortcuts;
#endif
end;

function GetCustomSetupExitCode: Integer;
begin
  if ImportFailed then Result := 4 else Result := 0;
end;

function InitializeUninstall: Boolean;
begin
  Result := AppStopped(ExpandConstant('{app}'));
  if not Result then SuppressibleMsgBox('请先通过开始菜单停止 {#VisibleName}，再卸载。', mbError, MB_OK, IDOK);
end;
