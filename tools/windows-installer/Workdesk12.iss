; Per-user installer. Keep the registration ID for existing installations.
#define ProductId "Workdesk-1.2-Windows-x64"
#define OfflineWebView "MicrosoftEdgeWebView2RuntimeInstallerX64.exe"

#ifndef DisplayVersion
#define DisplayVersion "2.1.4"
#define FileVersion "2.1.4.0"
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
; DestinationAllowed validates the folder. Relocation and reuse of saved
; profiles have their own explicit confirmations in PrepareToInstall.
DirExistsWarning=no
UsePreviousGroup=no
DefaultGroupName={code:StartGroup}
#else
AppVerName=Workdesk {#DisplayVersion}
DefaultGroupName={#VisibleName}
UninstallDisplayName=Workdesk {#DisplayVersion}
#endif
AppPublisher=Workdesk
DefaultDirName={code:PreferredInstallDir}
UsePreviousAppDir=no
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

#ifdef CurrentBrand
[Messages]
SetupAppTitle=Workdesk
SetupWindowTitle=%1
ExitSetupTitle=退出 Workdesk 向导
ExitSetupMessage=操作尚未完成。确定退出向导吗？
CannotContinue=无法继续。请返回上一步或点击“取消”退出。
ConfirmUninstall=要卸载 %1 吗？%n%n请先保存窗口中的编辑。继续后将安全停止这份安装，再移除程序。正在执行的工作需要先结束或核对；项目和个人资料将保留。
#endif

[Tasks]
Name: "import101"; Description: "从已停止的 Workdesk 1.0.1 安装版复制资料"; GroupDescription: "升级资料"; Flags: unchecked; Check: HasOldData
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "快捷方式"; Flags: unchecked

[Files]
Source: "{#ProgramRoot}\tools\release_reset.py"; Flags: dontcopy
Source: "{#ProgramRoot}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#NoticesRoot}\*"; DestDir: "{app}\第三方许可与源码"; Flags: ignoreversion recursesubdirs
Source: "{#DependencyRoot}\{#OfflineWebView}"; Flags: dontcopy nocompression
; The old installation stays usable until all new program files have been copied.
Source: "{#ToolsRoot}\Workdesk-Partners.exe"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: FinishProgramCopy

[Icons]
#ifdef CurrentBrand
; Remove only links that still point to this installation with the original arguments.
Name: "{group}{code:GroupSuffix}\Workdesk"; Filename: "{app}\Workdesk.exe"; WorkingDir: "{app}"; Flags: uninsneveruninstall
Name: "{group}{code:GroupSuffix}\Workdesk 使用指南"; Filename: "{app}\指南\Workdesk使用指南.html"; IconFilename: "{app}\Workdesk.exe"; Flags: uninsneveruninstall
Name: "{group}{code:GroupSuffix}\伙伴管理"; Filename: "{app}\Workdesk-Partners.exe"; IconFilename: "{app}\Workdesk.exe"; WorkingDir: "{app}"; Flags: uninsneveruninstall
Name: "{group}{code:GroupSuffix}\导入 1.0.1 资料"; Filename: "{app}\runtime\python\pythonw.exe"; Parameters: "-I -B -X utf8 ""{app}\tools\release_upgrade.py"" import --notify"; WorkingDir: "{app}"; IconFilename: "{app}\Workdesk.exe"; Check: HasOldData; Flags: uninsneveruninstall
Name: "{userdesktop}\Workdesk"; Filename: "{app}\Workdesk.exe"; WorkingDir: "{app}"; Tasks: desktopicon; Check: DesktopAvailable; Flags: uninsneveruninstall
#else
Name: "{group}\{#VisibleName}"; Filename: "{app}\Workdesk.exe"; WorkingDir: "{app}"
Name: "{group}\伙伴管理"; Filename: "{app}\Workdesk-Partners.exe"; WorkingDir: "{app}"
Name: "{group}\导入 1.0.1 资料"; Filename: "{app}\runtime\python\pythonw.exe"; Parameters: "-I -B -X utf8 ""{app}\tools\release_upgrade.py"" import --notify"; WorkingDir: "{app}"; Check: HasOldData
Name: "{userdesktop}\{#VisibleName}"; Filename: "{app}\Workdesk.exe"; WorkingDir: "{app}"; Tasks: desktopicon
Name: "{group}\停止 {#VisibleName}"; Filename: "{app}\Workdesk.exe"; Parameters: "--stop"; WorkingDir: "{app}"
#endif

[Run]
#ifdef CurrentBrand
Filename: "{app}\Workdesk-Partners.exe"; Parameters: "--package-dir ""{src}\partners"""; WorkingDir: "{app}"; Description: "管理工作伙伴（可选）"; Flags: postinstall skipifsilent unchecked; Check: OfferPartnerManagement
Filename: "{app}\Workdesk-Partners.exe"; Parameters: "--package-dir ""{src}\partners"""; WorkingDir: "{app}"; Description: "选择要安装的工作伙伴"; Flags: postinstall skipifsilent; Check: OfferPartnerSetup
#else
Filename: "{app}\Workdesk-Partners.exe"; Parameters: "--package-dir ""{src}\partners"""; WorkingDir: "{app}"; Description: "选择要安装的工作伙伴"; Flags: postinstall skipifsilent; Check: ImportSucceeded
#endif
Filename: "{app}\Workdesk.exe"; WorkingDir: "{app}"; Description: "打开 {#VisibleName}"; Flags: postinstall nowait skipifsilent; Check: ImportSucceeded

[UninstallDelete]
Type: files; Name: "{app}\installer.sha256"

[Code]
const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductId}_is1';
  WebViewKey = 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
var
  ImportFailed: Boolean;
  MoveFrom, RecoveryExe, RecoveryHash, OldUninstaller: String;
  RemovedPrevious, BindingComplete: Boolean;
#ifdef CurrentBrand
  DetectedDir, DetectedVersion, OperationName, VersionSummary: String;
  ExistingInstall, Reinstall, UnknownVersion, LegacyBinary: Boolean;
  ResetSource, ResetSlot: String;
  OriginalFileVersion: Int64;
  ResetWarning: TNewStaticText;
  ResetConsent: TNewCheckBox;
  NormalMemoHeight: Integer;
  PreviousGroup, PreviousGroupHistory, EffectiveSuffix: String;
  GroupChosen, LegacyLinkLog: Boolean;
  SavedForeign, OwnedLinks, OwnedKinds, EmptyGroups: TStringList;
#endif

function PreferredInstallDir(Param: String): String;
var Previous, Leaf: String;
begin
  Result := ExpandConstant('{localappdata}\Programs\Workdesk');
  if not RegQueryStringValue(HKCU64, UninstallKey, 'InstallLocation', Previous) then Exit;
  Previous := RemoveBackslashUnlessRoot(Previous);
  if Previous = '' then Exit;
  Leaf := ExtractFileName(Previous);
  if (CompareText(Leaf, 'Workdesk-1.2') = 0) or (CompareText(Leaf, 'Workdesk-1.3') = 0) then
    Result := AddBackslash(ExtractFileDir(Previous)) + 'Workdesk'
  else Result := Previous;
end;

#ifdef CurrentBrand
{ Use the same per-user registration as the copy and relocation checks. A folder
  with retained user data alone is not an installed copy. }
function ReadRegistration(var Folder, Version: String): Boolean;
begin
  Folder := '';
  Version := '';
  Result := RegQueryStringValue(HKCU64, UninstallKey, 'InstallLocation', Folder);
  if not Result then Exit;
  Folder := RemoveBackslashUnlessRoot(Folder);
  RegQueryStringValue(HKCU64, UninstallKey, 'DisplayVersion', Version);
end;

function ValidHex(const Value: String; Size: Integer): Boolean; forward;
function HasReparseParent(Directory: String): Boolean; forward;

function ProfileFolder(const Folder: String): String;
var Identity, Link: String; Slot: AnsiString;
begin
  Result := '';
  Identity := Copy(GetSHA256OfString(UTF8Encode(Lowercase(RemoveBackslashUnlessRoot(ExpandFileName(Folder))))), 1, 16);
  Link := ExpandConstant('{localappdata}\Workdesk-v1.2\bindings\') + Identity + '.slot';
  if HasReparseParent(Link) then Exit;
  if FileExists(Link) then begin
    if not LoadStringFromFile(Link, Slot) or not ValidHex(String(Slot), 16) then Exit;
    Identity := String(Slot);
  end;
  Result := ExpandConstant('{localappdata}\Workdesk-v1.2\instances\') + Identity;
  if HasReparseParent(Result) then Result := '';
end;

procedure RefreshMode(const Folder: String);
var Profile, Source: String;
begin
  Source := Folder;
  if ExistingInstall then Source := DetectedDir;
  Profile := ProfileFolder(Source);
  Reinstall := LegacyBinary or ((not ExistingInstall) and (Profile <> '') and
    FileExists(Profile + '\instance.json') and not FileExists(Profile + '\task-format-214'));
  if not ExistingInstall then begin
    OperationName := '安装';
    VersionSummary := '首次安装 Workdesk {#DisplayVersion}';
    if (Profile <> '') and FileExists(Profile + '\instance.json') then
      VersionSummary := '此位置有保留资料    →    Workdesk {#DisplayVersion}';
  end;
  if Reinstall then OperationName := '卸载并重装';
  if Reinstall and not ExistingInstall then OperationName := '重装';
end;

procedure InitializeWizard;
var Installed, Target, Boundary: Int64; Current: String; Order: Integer;
begin
  ExistingInstall := ReadRegistration(DetectedDir, DetectedVersion);
  if ExistingInstall then begin
    OperationName := '更新';
    Current := DetectedVersion;
    UnknownVersion := (DetectedDir = '') or not GetPackedVersion(AddBackslash(DetectedDir) + 'Workdesk.exe', Installed);
    if UnknownVersion then begin
      OperationName := '核对';
      VersionSummary := '无法核对原版，请先修复原安装。';
    end else begin
      OriginalFileVersion := Installed;
      if Current = '' then Current := VersionToStr(Installed);
      if not StrToVersion('{#FileVersion}', Target) or not StrToVersion('2.1.4.0', Boundary) then
        RaiseException('安装版本无效。');
      LegacyBinary := ComparePackedVersion(Installed, Boundary) < 0;
      Order := ComparePackedVersion(Installed, Target);
      if Order > 0 then OperationName := '回退';
      if Order = 0 then OperationName := '修复';
      VersionSummary := '当前版本 ' + Current + '    →    目标版本 {#DisplayVersion}';
    end;
  end;
  RefreshMode(WizardDirValue);
  NormalMemoHeight := WizardForm.ReadyMemo.Height;
  ResetWarning := TNewStaticText.Create(WizardForm);
  ResetWarning.Parent := WizardForm.ReadyPage;
  ResetWarning.AutoSize := False;
  ResetWarning.WordWrap := True;
  ResetWarning.Font.Color := $0000BB;
  ResetWarning.Font.Style := [fsBold];
  ResetWarning.Caption := '警告：旧版任务格式不兼容。请先另存需要的资料。' + #13#10 +
    '将永久清空任务、聊天、项目登记、成果记录、草稿和其他设置。';
  ResetConsent := TNewCheckBox.Create(WizardForm);
  ResetConsent.Parent := WizardForm.ReadyPage;
  ResetConsent.Caption := '我已了解并同意清空上述旧资料，仅保留账号和可用工作端';
  ResetConsent.Font.Color := $0000BB;
  ResetWarning.Visible := False;
  ResetConsent.Visible := False;
end;

function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo,
  MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
var TargetDir: String;
begin
  TargetDir := RemoveBackslashUnlessRoot(WizardDirValue);
  Result := '';
  if ExistingInstall then begin
    if CompareText(DetectedDir, TargetDir) = 0 then
      Result := '原位置' + OperationName + NewLine + Space + TargetDir
    else
      Result := '原位置' + NewLine + Space + DetectedDir + NewLine + NewLine +
        '新位置' + NewLine + Space + TargetDir;
    if not Reinstall then Result := Result + NewLine + NewLine + '保留当前资料、账号设置和已安装的工作伙伴。';
  end else Result := MemoDirInfo;
  if Reinstall then Result := Result + NewLine + NewLine +
    '仅保留账号和连接。已装工作端及外部项目文件不会被移除。';
  if MemoTasksInfo <> '' then Result := Result + NewLine + NewLine + MemoTasksInfo;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if (CurPageID = wpSelectDir) or (CurPageID = wpSelectTasks) or (CurPageID = wpReady) then
    RefreshMode(WizardDirValue);
  WizardForm.Caption := OperationName + ' Workdesk';
  case CurPageID of
    wpSelectDir: begin
      WizardForm.PageNameLabel.Caption := OperationName + ' Workdesk';
      WizardForm.PageDescriptionLabel.Caption := VersionSummary;
      if Reinstall then begin
        WizardForm.SelectDirLabel.Font.Color := $0000BB;
        WizardForm.SelectDirLabel.Caption := '旧版任务格式不兼容。重装会清空旧任务和其他资料，仅保留账号和工作端。';
        WizardForm.SelectDirBrowseLabel.Caption := '只卸载 Workdesk 本体，不卸载工作端。可在下方选择安装目录。';
      end else if ExistingInstall then begin
        WizardForm.SelectDirLabel.Caption := '已检测到 Workdesk。现有资料、账号设置和工作伙伴将保留。';
        if OperationName = '回退' then
          WizardForm.SelectDirLabel.Caption := '当前版本更高。请先备份资料，确认需要回退后再继续。';
        WizardForm.SelectDirBrowseLabel.Caption := '确认下方的程序目录。如需更换位置，请点击“浏览”。';
      end;
    end;
    wpSelectTasks: begin
      WizardForm.PageNameLabel.Caption := OperationName + '选项';
      WizardForm.PageDescriptionLabel.Caption := VersionSummary;
      WizardForm.SelectTasksLabel.Caption := '选择本次' + OperationName + '时需要执行的附加操作。';
    end;
    wpReady: begin
      WizardForm.PageNameLabel.Caption := '准备' + OperationName + ' Workdesk';
      WizardForm.PageDescriptionLabel.Caption := VersionSummary;
      WizardForm.ReadyLabel.Caption := '请核对以下信息，然后点击“' + OperationName + '”。';
      ResetWarning.Visible := Reinstall;
      ResetConsent.Visible := Reinstall;
      ResetConsent.Checked := False;
      WizardForm.ReadyMemo.Height := NormalMemoHeight;
      if Reinstall then begin
        WizardForm.ReadyLabel.Caption := '核对安装位置，确认清空旧资料后点击“重装”。';
        WizardForm.ReadyMemo.Height := NormalMemoHeight - ScaleY(88);
        ResetWarning.SetBounds(WizardForm.ReadyMemo.Left, WizardForm.ReadyMemo.Top + WizardForm.ReadyMemo.Height + ScaleY(8),
          WizardForm.ReadyMemo.Width, ScaleY(51));
        ResetConsent.SetBounds(ResetWarning.Left, ResetWarning.Top + ResetWarning.Height, ResetWarning.Width, ScaleY(24));
        WizardForm.NextButton.Caption := '重装(&R)';
      end else if OperationName = '修复' then WizardForm.NextButton.Caption := '修复(&F)'
      else if OperationName = '更新' then WizardForm.NextButton.Caption := '更新(&U)'
      else if OperationName = '回退' then WizardForm.NextButton.Caption := '回退(&R)';
    end;
    wpPreparing: begin
      WizardForm.PageNameLabel.Caption := '正在准备' + OperationName;
      WizardForm.PageDescriptionLabel.Caption := VersionSummary;
    end;
    wpInstalling: begin
      WizardForm.PageNameLabel.Caption := '正在' + OperationName + ' Workdesk';
      WizardForm.PageDescriptionLabel.Caption := VersionSummary;
    end;
    wpFinished: begin
      WizardForm.FinishedHeadingLabel.Caption := 'Workdesk ' + OperationName + '完成';
      if not WizardForm.YesRadio.Visible then
        WizardForm.FinishedLabel.Caption := 'Workdesk {#DisplayVersion} 已' + OperationName + '完成。点击“完成”退出向导。';
    end;
  end;
end;

function OfferPartnerManagement: Boolean;
begin
  Result := (ExistingInstall or Reinstall) and not ImportFailed;
end;

function OfferPartnerSetup: Boolean;
begin
  Result := not ExistingInstall and not Reinstall and not ImportFailed;
end;

function SafeGroup(const Name: String): Boolean;
var P: String;
begin
  P := '\' + Name + '\';
  Result := (Name <> '') and (Copy(Name, 1, 1) <> '\') and (Pos(':', P) = 0) and
    (Pos('/', P) = 0) and (Pos('\..\', P) = 0) and (Pos('\.\', P) = 0);
end;

function OldSuffix(const Name: String): Boolean;
var Prefix, Digits: String; I: Integer;
begin
  Result := CompareText(Name, 'Workdesk（安装版）') = 0;
  if Result then Exit;
  Prefix := 'Workdesk（安装版 ';
  if (CompareText(Copy(Name, 1, Length(Prefix)), Prefix) <> 0) or
     (Copy(Name, Length(Name), 1) <> '）') then Exit;
  Digits := Copy(Name, Length(Prefix) + 1, Length(Name) - Length(Prefix) - 1);
  if Digits = '' then Exit;
  for I := 1 to Length(Digits) do
    if Pos(Digits[I], '0123456789') = 0 then Exit;
  Result := True;
end;

procedure LinkSpec(Kind: Integer; var Name, Target, Args: String);
var AppDir: String;
begin
  AppDir := ExpandConstant('{app}\');
  Target := AppDir + 'Workdesk.exe';
  Args := '';
  case Kind of
    0: Name := 'Workdesk';
    1: begin Name := '停止 Workdesk'; Args := '--stop'; end;
    2: begin Name := 'Workdesk 使用指南'; Target := AppDir + '指南\Workdesk使用指南.html'; end;
    3: begin Name := '伙伴管理'; Target := AppDir + 'Workdesk-Partners.exe'; end;
    4: begin Name := '导入 1.0.1 资料'; Target := AppDir + 'runtime\python\pythonw.exe';
         Args := '-I -B -X utf8 "' + AppDir + 'tools\release_upgrade.py" import --notify'; end;
  end;
end;

function Ours(const Link: String; Kind: Integer): Boolean;
var Shell, Shortcut: Variant; Name, Target, Args: String;
begin
  Result := False;
  if not FileExists(Link) then Exit;
  LinkSpec(Kind, Name, Target, Args);
  try
    Shell := CreateOleObject('WScript.Shell');
    Shortcut := Shell.CreateShortcut(Link);
    Result := (CompareText(Shortcut.TargetPath, Target) = 0) and (Shortcut.Arguments = Args);
  except
    Log('Unable to identify shortcut: ' + Link);
  end;
end;

function OtherShellItem(const Base: String): Boolean;
begin
  Result := DirExists(Base) or FileExists(Base + '.url') or FileExists(Base + '.appref-ms');
end;

function DesktopAvailable: Boolean;
var UserBase, CommonBase: String;
begin
  UserBase := ExpandConstant('{userdesktop}\Workdesk');
  CommonBase := ExpandConstant('{commondesktop}\Workdesk');
  Result := not OtherShellItem(CommonBase) and not FileExists(CommonBase + '.lnk') and
    not OtherShellItem(UserBase) and (not FileExists(UserBase + '.lnk') or Ours(UserBase + '.lnk', 0));
end;

function StartGroup(Param: String): String;
var Saved: String;
begin
  Result := 'Workdesk';
  if RegQueryStringValue(HKCU64, UninstallKey, 'Inno Setup: Icon Group', Saved) and
     SafeGroup(Saved) and not OldSuffix(Saved) and (CompareText(Saved, 'Workdesk 1.2') <> 0) then Result := Saved;
end;

function GroupAvailable(const Relative: String): Boolean;
var UserDir, CommonDir, Name, Target, Args, Base: String; I: Integer;
begin
  Result := False;
  UserDir := AddBackslash(ExpandConstant('{userprograms}\') + Relative);
  CommonDir := AddBackslash(ExpandConstant('{commonprograms}\') + Relative);
  if FileExists(RemoveBackslashUnlessRoot(UserDir)) or FileExists(RemoveBackslashUnlessRoot(CommonDir)) then Exit;
  for I := 0 to 4 do begin
    if I = 1 then Continue; { This release exposes exit from the tray. }
    LinkSpec(I, Name, Target, Args);
    if OtherShellItem(CommonDir + Name) or FileExists(CommonDir + Name + '.lnk') then Exit;
    Base := UserDir + Name;
    if OtherShellItem(Base) or (FileExists(Base + '.lnk') and not Ours(Base + '.lnk', I)) then Exit;
  end;
  Result := True;
end;

function GroupSuffix(Param: String): String;
var GroupName, OldProduct: String; N: Integer;
begin
  if not GroupChosen then begin
    GroupName := WizardGroupValue;
    OldProduct := 'Software\Microsoft\Windows\CurrentVersion\Uninstall\';
    if not GroupAvailable(GroupName) or
       ((CompareText(GroupName, 'Workdesk') = 0) and
        (RegKeyExists(HKCU64, OldProduct + 'Workdesk-Windows-x64_is1') or
         RegKeyExists(HKCU64, OldProduct + 'Workdesk-1_0-Installer-Test_is1'))) then begin
      EffectiveSuffix := '\应用'; N := 1;
      while not GroupAvailable(GroupName + EffectiveSuffix) do begin
        N := N + 1; EffectiveSuffix := '\应用 ' + IntToStr(N);
      end;
    end;
    GroupChosen := True;
  end;
  Result := EffectiveSuffix;
end;

function KnownGroups: TStringList;
var Saved: String;
begin
  Result := TStringList.Create;
  if RegQueryStringValue(HKCU64, UninstallKey, 'Workdesk Shortcut Groups', Saved) then Result.Text := Saved;
end;

procedure ReadPreviousShortcutState;
var V: Cardinal; Directory: String;
begin
  if not RegQueryStringValue(HKCU64, UninstallKey, 'InstallLocation', Directory) or
     (CompareText(AddBackslash(Directory), ExpandConstant('{app}\')) <> 0) then Exit;
  RegQueryStringValue(HKCU64, UninstallKey, 'Inno Setup: Icon Group', PreviousGroup);
  LegacyLinkLog := not RegQueryStringValue(HKCU64, UninstallKey, 'Workdesk Shortcut Groups', PreviousGroupHistory);
  if RegQueryDWordValue(HKCU64, UninstallKey, 'Workdesk Legacy Shortcut Log', V) and (V = 1) then LegacyLinkLog := True;
end;

procedure AddGroup(Groups: TStringList; const Name: String);
begin
  if SafeGroup(Name) and (Groups.IndexOf(Name) < 0) then Groups.Add(Name);
end;

procedure InspectLink(const Path: String; Kind: Integer; DuringUninstall: Boolean);
var CopyName: String;
begin
  if not FileExists(Path) then Exit;
  if Ours(Path, Kind) then begin
    if DuringUninstall then begin
      if OwnedLinks.IndexOf(Path) < 0 then begin
        OwnedLinks.Add(Path); OwnedKinds.Add(IntToStr(Kind));
      end;
    end else if not DeleteFile(Path) then Log('Could not remove superseded shortcut: ' + Path);
  end else if DuringUninstall and LegacyLinkLog and (SavedForeign.IndexOf(Path) < 0) then begin
    { RC3 and earlier uninstall logs delete by pathname even after a user retargets a link. }
    CopyName := ExpandConstant('{tmp}\wd-shortcut-') + IntToStr(SavedForeign.Count) + '.lnk';
    if not CopyFile(Path, CopyName, True) then RaiseException('无法保留已有快捷方式：' + Path);
    SavedForeign.Add(Path);
  end;
end;

procedure VisitOldDesktop(DuringUninstall: Boolean);
var Folder, Base: String; Entry: TFindRec;
begin
  Folder := ExpandConstant('{userdesktop}\');
  InspectLink(Folder + 'Workdesk 1.2.lnk', 0, DuringUninstall);
  if FindFirst(Folder + 'Workdesk（安装版*.lnk', Entry) then try
    repeat
      Base := ChangeFileExt(Entry.Name, '');
      if OldSuffix(Base) then InspectLink(Folder + Entry.Name, 0, DuringUninstall);
    until not FindNext(Entry);
  finally FindClose(Entry); end;
end;

procedure VisitGroup(const Relative: String; DuringUninstall, Full: Boolean);
var Folder, Name, Target, Args: String; I: Integer; HadOwnedLink: Boolean;
begin
  if not SafeGroup(Relative) then Exit;
  Folder := AddBackslash(ExpandConstant('{userprograms}\') + Relative);
  if not DirExists(Folder) then Exit;
  HadOwnedLink := Ours(Folder + 'Workdesk 1.2.lnk', 0) or Ours(Folder + '停止 Workdesk 1.2.lnk', 1);
  InspectLink(Folder + 'Workdesk 1.2.lnk', 0, DuringUninstall);
  InspectLink(Folder + '停止 Workdesk 1.2.lnk', 1, DuringUninstall);
  if not Full then InspectLink(Folder + '停止 Workdesk.lnk', 1, DuringUninstall);
  if not Full then Exit;
  for I := 0 to 4 do begin
    LinkSpec(I, Name, Target, Args);
    if Ours(Folder + Name + '.lnk', I) then HadOwnedLink := True;
    InspectLink(Folder + Name + '.lnk', I, DuringUninstall);
  end;
  if HadOwnedLink then
    if DuringUninstall then EmptyGroups.Add(Folder) else RemoveDir(Folder);
end;

procedure AddSuffixedGroups(Groups: TStringList);
var Entry: TFindRec;
begin
  if FindFirst(ExpandConstant('{userprograms}\Workdesk（安装版*'), Entry) then try
    repeat
      if ((Entry.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0) and
         ((Entry.Attributes and $400) = 0) and OldSuffix(Entry.Name) then AddGroup(Groups, Entry.Name);
    until not FindNext(Entry);
  finally FindClose(Entry); end;
end;

procedure RetireOldShortcuts;
var Groups: TStringList; Current, Prior: String; I: Integer;
begin
  Groups := TStringList.Create;
  try
    Groups.Text := PreviousGroupHistory;
    if LegacyLinkLog then
      if not RegWriteDWordValue(HKCU64, UninstallKey, 'Workdesk Legacy Shortcut Log', 1) then
        RaiseException('无法保存旧快捷方式的卸载依据。');
    AddGroup(Groups, PreviousGroup);
    if not WizardNoIcons then begin
      Current := WizardGroupValue + GroupSuffix('');
      AddGroup(Groups, Current);
    end;
    AddSuffixedGroups(Groups);
    VisitOldDesktop(False);
    if not DesktopAvailable then begin
      Prior := ExpandConstant('{userdesktop}\Workdesk.lnk');
      if Ours(Prior, 0) then DeleteFile(Prior);
    end;
    for I := 0 to Groups.Count - 1 do
      VisitGroup(Groups[I], False, (Current <> '') and (CompareText(Groups[I], Current) <> 0));
    if not RegWriteStringValue(HKCU64, UninstallKey, 'Workdesk Shortcut Groups', Groups.Text) then
      RaiseException('无法保存开始菜单位置。');
  finally Groups.Free; end;
end;

procedure ProtectWorkdeskShortcuts;
var Groups: TStringList; I: Integer; Saved: String; Flag: Cardinal;
begin
  if Assigned(SavedForeign) then Exit;
  LegacyLinkLog := RegQueryDWordValue(HKCU64, UninstallKey, 'Workdesk Legacy Shortcut Log', Flag) and (Flag = 1);
  SavedForeign := TStringList.Create; OwnedLinks := TStringList.Create;
  OwnedKinds := TStringList.Create; EmptyGroups := TStringList.Create;
  InspectLink(ExpandConstant('{userdesktop}\Workdesk.lnk'), 0, True);
  VisitOldDesktop(True);
  Groups := KnownGroups;
  try
    if RegQueryStringValue(HKCU64, UninstallKey, 'Inno Setup: Icon Group', Saved) then AddGroup(Groups, Saved);
    AddGroup(Groups, 'Workdesk 1.2');
    for I := 0 to Groups.Count - 1 do VisitGroup(Groups[I], True, True);
  finally Groups.Free; end;
end;

<event('CurUninstallStepChanged')>
procedure RemoveOwnedWorkdeskShortcuts(Step: TUninstallStep);
var I: Integer;
begin
  if (Step <> usPostUninstall) or not Assigned(OwnedLinks) then Exit;
  for I := 0 to OwnedLinks.Count - 1 do
    if Ours(OwnedLinks[I], StrToInt(OwnedKinds[I])) then DeleteFile(OwnedLinks[I]);
  for I := EmptyGroups.Count - 1 downto 0 do RemoveDir(EmptyGroups[I]);
end;

<event('DeinitializeUninstall')>
procedure RestoreReplacedWorkdeskShortcuts;
var I: Integer; Path, Backup: String;
begin
  if not Assigned(SavedForeign) then Exit;
  for I := 0 to SavedForeign.Count - 1 do begin
    Path := SavedForeign[I];
    if not FileExists(Path) then begin
      Backup := ExpandConstant('{tmp}\wd-shortcut-') + IntToStr(I) + '.lnk';
      if not ForceDirectories(ExtractFileDir(Path)) or not CopyFile(Backup, Path, True) then
        Log('Could not restore shortcut from ' + Backup + ' to ' + Path);
    end;
  end;
  SavedForeign.Free; OwnedLinks.Free; OwnedKinds.Free; EmptyGroups.Free;
end;
#endif

function HasOldData: Boolean;
var Root: String;
begin
#ifdef CurrentBrand
  { Importing a 1.0.1 task library would bypass the clean format boundary. }
  Result := False;
  Exit;
#endif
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

#ifdef CurrentBrand
function OnlyPythonCaches(const Folder: String; Depth: Integer): Boolean;
var Entry: TFindRec; Name: String; CacheDir: Boolean;
begin
  Result := False;
  if Depth > 32 then Exit;
  CacheDir := CompareText(ExtractFileName(Folder), '__pycache__') = 0;
  if not FindFirst(AddBackslash(Folder) + '*', Entry) then Exit;
  try
    repeat
      Name := Lowercase(Entry.Name);
      if (Name <> '.') and (Name <> '..') then begin
        Result := False;
        if (Entry.Attributes and $400) <> 0 then Exit;
        if (Entry.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then begin
          if CacheDir or ((Depth = 0) and (Name <> 'runtime')) or
             ((Depth = 1) and (Name <> 'python')) or ((Depth = 2) and (Name <> 'lib')) then Exit;
          if not OnlyPythonCaches(AddBackslash(Folder) + Entry.Name, Depth + 1) then Exit;
        end else if not CacheDir or (Length(Name) <= Length('.cpython-312.pyc')) or
                    (CompareText(Copy(Name, Length(Name) - Length('.cpython-312.pyc') + 1, MaxInt),
                                 '.cpython-312.pyc') <> 0) then Exit;
        Result := True;
      end;
    until not FindNext(Entry);
  finally FindClose(Entry); end;
end;

function PreviousPythonCaches(const Directory: String): Boolean;
var InstanceFile, Identity: String;
begin
  { Same path-derived UTF-8 identity as release_state_root. Never classify a
    general Python directory as a previous installation. }
  Identity := Copy(GetSHA256OfString(UTF8Encode(Lowercase(Directory))), 1, 16);
  InstanceFile := ExpandConstant('{localappdata}\Workdesk-v1.2\instances\') + Identity + '\instance.json';
  Result := FileExists(InstanceFile) and not HasReparseParent(InstanceFile) and OnlyPythonCaches(Directory, 0);
end;

function PreservePreviousCaches(const Directory: String): Boolean;
var Saved: String;
begin
  Result := True;
  if not PreviousPythonCaches(Directory) then Exit;
  { Same-volume rename. No cache bytes are deleted or loaded by the new Python.
    If any other item has arrived, normal destination validation still applies. }
  Saved := Directory + '.python-cache-' + GetDateTimeString('yyyymmdd-hhnnss-zzz', '-', '-');
  Result := RenameFile(AddBackslash(Directory) + 'runtime', Saved) and IsEmptyDirectory(Directory);
  if Result then Log('Retained previous Python cache tree: ' + Saved);
end;
#endif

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
#ifdef CurrentBrand
  if not Result then Result := PreviousPythonCaches(Directory);
#endif
end;

function InstalledStatus(const Folder: String): String;
var Code, I: Integer; Exe: String; Output: TExecOutput;
begin
  Result := '';
  Exe := AddBackslash(Folder) + 'Workdesk.exe';
  if HasReparseParent(Exe) or not FileExists(Exe) or not FileExists(AddBackslash(Folder) + 'release.json') then begin
    Result := '无法核对原安装目录，请检查原程序文件。' + #13#10 + Folder;
    Exit;
  end;
  if not ExecAndCaptureOutput(Exe, '--verify-uninstall', Folder, SW_HIDE, ewWaitUntilTerminated, Code, Output) then begin
    Result := '无法检查原安装的状态。' + #13#10 + Folder + #13#10 + SysErrorMessage(Code);
    Exit;
  end;
  if Code = 2 then begin
    if not Exec(Exe, '--check-stopped', Folder, SW_HIDE, ewWaitUntilTerminated, Code) then begin
      Result := '无法启动原版状态检查。' + #13#10 + Folder;
      Exit;
    end;
  end;
  Log('Workdesk stopped check at ' + Folder + ', exit ' + IntToStr(Code));
  if Code = 0 then Exit;
  Result := '无法确认原版已安全停止，请核对原版状态。' + #13#10 + Folder;
  for I := GetArrayLength(Output.StdErr) - 1 downto 0 do
    if Trim(Output.StdErr[I]) <> '' then begin
      Result := Result + #13#10 + Trim(Output.StdErr[I]);
      if Pos('仍在运行', Output.StdErr[I]) > 0 then
        Result := Result + #13#10 + '请从系统托盘退出 Workdesk 后重试。';
      Break;
    end;
end;

function ValidHex(const Value: String; Size: Integer): Boolean;
var I: Integer;
begin
  Result := Length(Value) = Size;
  if not Result then Exit;
  for I := 1 to Size do
    if Pos(Value[I], '0123456789abcdef') = 0 then begin Result := False; Exit; end;
end;

function CheckMove(const Previous, Folder: String): String;
var Version, Saved: String; Hash: AnsiString; I: Integer;
begin
  Result := '请选择原目录之外的空目录，不能把新程序装在原程序内部。';
  if CompareText(Folder, Previous) <> 0 then begin
    if Within(Folder, Previous) or Within(Previous, Folder) then Exit;
    if DirExists(Folder) and not IsEmptyDirectory(Folder) then Exit;
  end;
  Result := '无法核对原版卸载入口，原安装已保留。' + #13#10 + Previous;
  OldUninstaller := AddBackslash(Previous) + 'unins000.exe';
  if not RegQueryStringValue(HKCU64, UninstallKey, 'UninstallString', Saved) or
     (CompareText(RemoveQuotes(Saved), OldUninstaller) <> 0) or
     HasReparseParent(OldUninstaller) or not FileExists(OldUninstaller) then Exit;
  Result := '原版恢复安装包缺失或校验失败。请先修复原安装，再重试。';
  if not RegQueryStringValue(HKCU64, UninstallKey, 'DisplayVersion', Version) or (Version = '') then Exit;
  for I := 1 to Length(Version) do
    if Pos(Version[I], '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-') = 0 then Exit;
  if (Pos('..', Version) <> 0) or not LoadStringFromFile(AddBackslash(Previous) + 'installer.sha256', Hash) then Exit;
  RecoveryHash := Lowercase(Trim(String(Hash)));
  if not ValidHex(RecoveryHash, 64) then Exit;
  RecoveryExe := AddBackslash(GetEnv('LOCALAPPDATA')) + 'Workdesk-v1.2\installer-cache\' + Version + '\' + RecoveryHash + '.exe';
  if HasReparseParent(RecoveryExe) or not FileExists(RecoveryExe) or
     (CompareText(GetSHA256OfFile(RecoveryExe), RecoveryHash) <> 0) then Exit;
  Result := '';
end;

procedure RelocateProfile(const Action: String);
var Code, I: Integer; Params, Failure: String; Output: TExecOutput;
begin
  Params := '-I -B -X utf8 "' + ExpandConstant('{app}\tools\release_relocate.py') + '" ' + Action + ' "' + MoveFrom + '"';
  Failure := '无法核对安装位置与原资料。';
  if not ExecAndCaptureOutput(ExpandConstant('{app}\runtime\python\python.exe'), Params,
    ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, Code, Output) then RaiseException(Failure + SysErrorMessage(Code));
  if Code = 0 then Exit;
  for I := GetArrayLength(Output.StdErr) - 1 downto 0 do
    if Trim(Output.StdErr[I]) <> '' then begin
      Failure := Failure + #13#10 + Trim(Output.StdErr[I]);
      Break;
    end;
  RaiseException(Failure);
end;

procedure CacheSetupForRecovery; forward;

procedure RemoveRegisteredProgram(const OldFolder: String);
var Code, I: Integer;
begin
  Log('Removing the previous Workdesk program via its registered uninstaller.');
  if not Exec(OldUninstaller, '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER',
    ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
    RaiseException('原程序未能安全移除，已停止安装。');
  for I := 1 to 300 do begin
    if not RegKeyExists(HKCU64, UninstallKey) and not FileExists(OldUninstaller) then Break;
    Sleep(100);
  end;
  RemovedPrevious := not FileExists(AddBackslash(OldFolder) + 'Workdesk.exe');
  if not RemovedPrevious or RegKeyExists(HKCU64, UninstallKey) then
    RaiseException('原程序仍在使用或卸载未完成。请核对原安装。');
end;

procedure FinishProgramCopy;
var Reason, Registered: String;
begin
  if MoveFrom = '' then Exit;
  CacheSetupForRecovery;
  if not RegQueryStringValue(HKCU64, UninstallKey, 'InstallLocation', Registered) or
     (CompareText(RemoveBackslashUnlessRoot(Registered), MoveFrom) <> 0) then
    RaiseException('安装登记已变化，请退出后重试。');
  CreateMutex('Local\Workdesk.Uninstall.' + GetSHA256OfUnicodeString(Lowercase(MoveFrom)));
  Reason := InstalledStatus(MoveFrom);
  if Reason <> '' then RaiseException(Reason);
  RelocateProfile('prepare');
  RemoveRegisteredProgram(MoveFrom);
end;

#ifdef CurrentBrand
function ResetLibrary(const Action, ProgramDir, Script: String): String;
var Params: String; Code, I: Integer; Output: TExecOutput;
begin
  Result := '无法核对旧资料及账号，请检查安装目录和资料位置。';
  Params := '-I -B -X utf8 "' + Script + '" ' + Action + ' "' + ResetSource + '" "' +
    RemoveBackslashUnlessRoot(ExpandConstant('{app}')) + '" "' + ResetSlot + '"';
  if not ExecAndCaptureOutput(AddBackslash(ProgramDir) + 'runtime\python\python.exe', Params,
    ProgramDir, SW_HIDE, ewWaitUntilTerminated, Code, Output) then Exit;
  if Code = 0 then begin Result := ''; Exit; end;
  for I := GetArrayLength(Output.StdErr) - 1 downto 0 do
    if Trim(Output.StdErr[I]) <> '' then begin
      Result := Result + #13#10 + Trim(Output.StdErr[I]);
      Break;
    end;
  if (Action = 'reset') and (Code = 2) then begin
    BindingComplete := True;
    SuppressibleMsgBox('重装完成，但旧资料清理未完成。' + #13#10 + Result, mbError, MB_OK, IDOK);
    Result := '';
  end;
end;
#endif

procedure DeinitializeSetup;
var Code: Integer;
begin
  if not RemovedPrevious or BindingComplete then Exit;
#ifdef CurrentBrand
  if Reinstall then MoveFrom := DetectedDir;
#endif
  Log('Installation interrupted. Restoring the verified previous installer.');
  if not FileExists(RecoveryExe) or (CompareText(GetSHA256OfFile(RecoveryExe), RecoveryHash) <> 0) or
     not Exec(RecoveryExe, '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CURRENTUSER /RESUME=1 /DIR="' + MoveFrom + '"',
       ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
    SuppressibleMsgBox('原资料已保留。请使用已核验的原安装包恢复至 ' + MoveFrom + #13#10 + RecoveryExe, mbError, MB_OK, IDOK);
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
#ifdef CurrentBrand
  if PageID = wpSelectDir then RefreshMode(WizardDirValue);
  if (PageID = wpReady) and Reinstall and not WizardSilent and not ResetConsent.Checked then begin
    MsgBox('请先另存需要的资料。确认清空旧资料后，勾选红色提示下的确认框再继续。', mbError, MB_OK);
    Result := False;
    Exit;
  end;
#endif
  if (PageID = wpSelectDir) and not DestinationAllowed(WizardDirValue) then begin
    SuppressibleMsgBox('请选择空目录，或已有 {#VisibleName} 的安装目录。',mbError,MB_OK,IDOK);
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
var Code: Integer; Folder, Previous, Identity, Profile, Link, Info: String; Slot: AnsiString;
    HasPrevious: Boolean; Installed: Int64;
begin
  Result := '';
  MoveFrom := '';
#ifdef CurrentBrand
  HasPrevious := ReadRegistration(Previous, Info);
  if (HasPrevious <> ExistingInstall) or
     (CompareText(Previous, DetectedDir) <> 0) or (Info <> DetectedVersion) then begin
    Result := 'Workdesk 的安装位置或版本已变化。请退出向导，重新打开此程序。';
    Exit;
  end;
#else
  HasPrevious := RegQueryStringValue(HKCU64, UninstallKey, 'InstallLocation', Previous);
#endif
  Folder := RemoveBackslashUnlessRoot(ExpandFileName(ExpandConstant('{app}')));
  Log('Workdesk destination: ' + Folder);
#ifdef CurrentBrand
  if HasPrevious and (UnknownVersion or not GetPackedVersion(AddBackslash(Previous) + 'Workdesk.exe', Installed) or
    (Installed <> OriginalFileVersion)) then begin
    Result := '原版文件版本不明或已变化，未清理资料。请修复原版后重试。'; Exit;
  end;
  RefreshMode(Folder);
  if Reinstall then begin
    if WizardSilent or not ResetConsent.Checked then begin
      Result := '旧版任务格式不兼容。请双击安装包，阅读红色警告并确认重装。禁止静默清空资料。'; Exit;
    end;
    ResetSource := Folder;
    if HasPrevious then ResetSource := Previous;
    ResetSlot := ProfileFolder(ResetSource);
    if (ResetSlot = '') or HasReparseParent(ResetSource) or (Length(ResetSource) <= 3) then begin
      Result := '无法核对旧版路径，未清理资料。'; Exit;
    end;
  end;
#endif
  if not DestinationAllowed(Folder) then begin Result := '安装目标目录不适用。'; Exit; end;
  if HasPrevious then begin
    Previous := RemoveBackslashUnlessRoot(Previous);
    Result := InstalledStatus(Previous);
    if Result <> '' then Exit;
#ifdef CurrentBrand
    if Reinstall then begin
      Result := CheckMove(Previous, Folder);
      if Result <> '' then Exit;
      if Within(ExpandConstant('{srcexe}'), Previous) then begin
        Result := '请先把安装包移到原程序目录之外。'; Exit;
      end;
      if not FileExists(ExpandConstant('{tmp}\release_reset.py')) then ExtractTemporaryFile('release_reset.py');
      Result := ResetLibrary('inspect', Previous, ExpandConstant('{tmp}\release_reset.py'));
      if Result <> '' then Exit;
    end else
#endif
    if CompareText(Previous, Folder) <> 0 then begin
      Result := CheckMove(Previous, Folder);
      if Result <> '' then Exit;
      Info := '更改 Workdesk 安装位置？' + #13#10 + #13#10 + '原位置　' + Previous + #13#10 +
        '新位置　' + Folder + #13#10 + #13#10 +
        '新程序复制完成后将移除原程序。当前资料、账号设置和已装伙伴继续留在原资料位置。' +
        '新位置以前保留的其他资料不会合并或覆盖。';
      if WizardSilent then begin
        if ExpandConstant('{param:RELOCATE|0}') <> '1' then begin
          Result := '静默更换安装位置需要明确指定 /RELOCATE=1。'; Exit;
        end;
      end else if MsgBox(Info, mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then begin
        Result := '已保留原安装。请返回选择安装目录，或取消安装。'; Exit;
      end;
      MoveFrom := Previous;
    end;
  end;
#ifdef CurrentBrand
  if not HasPrevious then begin
    Identity := Copy(GetSHA256OfString(UTF8Encode(Lowercase(RemoveBackslashUnlessRoot(ExpandFileName(Folder))))), 1, 16);
    Link := ExpandConstant('{localappdata}\Workdesk-v1.2\bindings\') + Identity + '.slot';
    if FileExists(Link) then begin
      if HasReparseParent(Link) or not LoadStringFromFile(Link, Slot) or not ValidHex(String(Slot), 16) then begin
        Result := '安装位置登记无效，未改动保留资料。'; Exit;
      end;
      Identity := String(Slot);
      if not FileExists(ExpandConstant('{localappdata}\Workdesk-v1.2\instances\') + Identity + '\instance.json') then begin
        Result := '更换位置后的资料登记缺失，请先核对原资料。'; Exit;
      end;
    end;
    Profile := ExpandConstant('{localappdata}\Workdesk-v1.2\instances\') + Identity;
    if DirExists(Profile) then begin
      if HasReparseParent(Profile) or not FileExists(AddBackslash(Profile) + 'instance.json') then begin
        Result := '此位置有未能核对的旧资料。请选择新的空目录，或先核对原安装资料。'; Exit;
      end;
      if Reinstall then begin
        if CompareText(Profile, ResetSlot) <> 0 then begin Result := '旧资料位置已变化，请重试。'; Exit; end;
      end else if not WizardSilent then begin
        if MsgBox('此安装位置保留了以前的 Workdesk 资料。继续安装将沿用原资料和设置。' + #13#10 +
          Profile + #13#10 + '要继续吗？如需空白工作台，请选“否”并更换安装目录。', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then begin
          Result := '请返回选择其他空目录。原资料已保留。'; Exit;
        end;
      end else if (ExpandConstant('{param:RESUME|0}') <> '1') then begin
        Result := '此位置有保留的实例资料。请使用交互安装确认沿用，或指定 /RESUME=1。'; Exit;
      end;
    end;
  end;
  if not PreservePreviousCaches(Folder) then begin
    Result := '未能移存上次安装留下的 Python 缓存。请核对原目录后重试。'; Exit;
  end;
#endif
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
        if not CopyFile(Original, Stage, False) then RaiseException('更新恢复包复制失败。');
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
var Code: Integer; Reason, Registered, Version: String;
begin
#ifdef CurrentBrand
  if CurStep = ssInstall then begin
    ReadPreviousShortcutState;
    if Reinstall then begin
      if WizardSilent or not ResetConsent.Checked or
         (CompareText(ProfileFolder(ResetSource), ResetSlot) <> 0) then RaiseException('未确认重装或资料已变化。');
      CreateMutex('Local\Workdesk.Uninstall.' + GetSHA256OfUnicodeString(Lowercase(ResetSource)));
      if ExistingInstall then begin
        if not ReadRegistration(Registered, Version) or (CompareText(Registered, ResetSource) <> 0) or
            (Version <> DetectedVersion) then RaiseException('原安装已变化。');
        Reason := InstalledStatus(ResetSource);
        if Reason <> '' then RaiseException(Reason);
        RemoveRegisteredProgram(ResetSource);
      end;
    end;
  end;
#endif
  if CurStep = ssPostInstall then begin
    if MoveFrom = '' then CacheSetupForRecovery;
#ifdef CurrentBrand
    if Reinstall then begin
      Reason := ResetLibrary('reset', ExpandConstant('{app}'), ExpandConstant('{app}\tools\release_reset.py'));
      if Reason <> '' then RaiseException(Reason);
      BindingComplete := True;
    end;
#endif
    if MoveFrom <> '' then begin
      RelocateProfile('apply');
      BindingComplete := True;
    end;
  end;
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

#ifdef CurrentBrand
function PrepareWorkdeskUninstall(const Folder: String): String;
var Exe, Previous, Params: String; Code, I: Integer; Output: TExecOutput;
begin
  Result := '';
  if RegQueryStringValue(HKCU64, UninstallKey, 'InstallLocation', Previous) and
     (CompareText(AddBackslash(Folder), AddBackslash(Previous)) <> 0) then begin
    Result := '安装登记指向其他目录，请从 Windows 的已安装应用打开对应的卸载入口。';
    Exit;
  end;
  Exe := AddBackslash(Folder) + 'Workdesk.exe';
  if not FileExists(Exe) then begin
    Result := '安装目录缺少 Workdesk.exe。请核对程序是否被移动，将原文件放回后重试。' + #13#10 + Folder;
    Exit;
  end;
  { Block a new start until this uninstaller exits. The release controller checks
    the same per-installation name inside the existing lifecycle lock. }
  CreateMutex('Local\Workdesk.Uninstall.' + GetSHA256OfUnicodeString(Lowercase(RemoveBackslashUnlessRoot(Folder))));
  if UninstallSilent then Params := '--verify-uninstall' else Params := '--prepare-uninstall';
  if not ExecAndCaptureOutput(Exe, Params, Folder, SW_HIDE, ewWaitUntilTerminated, Code, Output) then begin
    Result := '无法运行安装目录中的 Workdesk.exe。' + #13#10 + SysErrorMessage(Code);
    Exit;
  end;
  if Code <> 0 then begin
    Result := '无法确认这份安装已安全停止。请查看原窗口或运行记录，处理后重试。';
    for I := GetArrayLength(Output.StdErr) - 1 downto 0 do
      if Trim(Output.StdErr[I]) <> '' then begin
        Result := Result + #13#10 + Trim(Output.StdErr[I]);
        Break;
      end;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var Reason: String;
begin
  if CurUninstallStep = usUninstall then begin
    Reason := PrepareWorkdeskUninstall(ExpandConstant('{app}'));
    if Reason <> '' then begin
      Log('Workdesk uninstall deferred: ' + Reason);
      if not UninstallSilent then MsgBox(Reason, mbError, MB_OK);
      Abort;
    end;
    ProtectWorkdeskShortcuts;
  end;
end;
#else
function InitializeUninstall: Boolean;
begin
  Result := InstalledStatus(ExpandConstant('{app}')) = '';
  if not Result then SuppressibleMsgBox('请先通过开始菜单停止 {#VisibleName}，再卸载。', mbError, MB_OK, IDOK);
end;
#endif
