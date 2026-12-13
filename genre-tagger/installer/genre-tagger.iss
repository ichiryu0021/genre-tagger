; 曲风测算 · Genre Tagger 安装脚本（Inno Setup 6）
; 构建：powershell -ExecutionPolicy Bypass -File scripts\build-installer.ps1
; 版本号由 ISCC /DAppVersion=x.y.z 传入，默认读 version.json

#ifndef AppVersion
  #define AppVersion "0.2.0"
#endif

#define AppName "曲风测算"
#define AppExe "曲风测算.exe"
#define AppPublisher "ichiryu0021"
#define AppUrl "https://github.com/ichiryu0021/genre-police-autovj"
#define SourceDir "..\dist\曲风测算"

[Setup]
AppId={{B7D3C2A1-5F4E-4C9B-9C2D-7A1E6F0B3D42}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppUrl}
AppSupportURL={#AppUrl}
AppUpdatesURL={#AppUrl}
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\GenreTagger
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist\installer
OutputBaseFilename=GenreTagger-Setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
MinVersion=10.0

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务："; Flags: unchecked

[Files]
; 用户数据（data\ 下的报告与备份）不随安装包覆盖，升级时保留
Source: "{#SourceDir}\*"; DestDir: "{app}"; Excludes: "data\*,data\,*.log"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExe}"; Description: "启动 {#AppName}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; 只清理快捷方式；data 目录（报告/备份）保留
Type: filesandordirs; Name: "{app}\data\tmp"
Type: files; Name: "{app}\data\logs\*.log"
