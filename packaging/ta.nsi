; Windows installer for ta (formerly tim-agent; NSIS): for winget and a plain double-click install.
; Built by .github/workflows/release.yml on a Windows runner:
;   makensis /NOCD /DVERSION=0.9.0 /DTGZ=ta-0.9.0.tgz packaging\ta.nsi
; from the repo root (/NOCD: the tgz and the .exe are there, not in packaging\).
; Needs Node.js (the app runs on it); the installer looks for the official MSI location.
Unicode true
!ifndef VERSION
  !error "VERSION is required"
!endif
!ifndef TGZ
  !error "TGZ is required"
!endif
; The npm package name inside the tarball (node_modules\<PKG>): ta, or tim-agent before the rename.
!ifndef PKG
  !define PKG "ta"
!endif

Name "ta ${VERSION}"
OutFile "ta-${VERSION}-setup.exe"
; New installs: Programs\ta. An install made before the rename (Programs\tim-agent) is updated in
; place: .onInit takes its folder from the uninstall entry (key name kept: "tim-agent"). Entries
; before 0.8.76 have no InstallLocation, only UninstallString = <folder>\uninstall.exe.
InstallDir "$LOCALAPPDATA\Programs\ta"
RequestExecutionLevel user
SetCompressor /SOLID lzma

; ta's icon (packaging/ta.ico: 256/48/32/16) for the installer, the uninstaller and Start menu.
!define MUI_ICON "packaging\ta.ico"
!define MUI_UNICON "packaging\ta.ico"
!include "MUI2.nsh"
!include "LogicLib.nsh"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var NodeExe
Var PathVar
!include "FileFunc.nsh"
; /PATHVAR=<name> on the command line: edit that user variable instead of Path (CI check).
Function .onInit
  ; /D=<dir> on the command line wins (NSIS sets $INSTDIR from it before .onInit).
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/D=" $R1
  ${IfNot} ${Errors}
    Return
  ${EndIf}
  ReadRegStr $R2 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent" "InstallLocation"
  ${If} $R2 == ""
    ReadRegStr $R3 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent" "UninstallString"
    ${If} $R3 != ""
      ${GetParent} $R3 $R2
    ${EndIf}
  ${EndIf}
  ${If} $R2 != ""
  ${AndIf} ${FileExists} "$R2\*.*"
    StrCpy $INSTDIR $R2
  ${EndIf}
FunctionEnd

!macro PATHVAR_FROM_CMDLINE UN
  StrCpy $PathVar "Path"
  ${${UN}GetParameters} $R9
  ClearErrors
  ${${UN}GetOptions} $R9 "/PATHVAR=" $R8
  ${IfNot} ${Errors}
    StrCpy $PathVar $R8
  ${EndIf}
!macroend
Var NpmCli

!macro FIND_NODE
  StrCpy $NodeExe ""
  ${If} ${FileExists} "$PROGRAMFILES64\nodejs\node.exe"
    StrCpy $NodeExe "$PROGRAMFILES64\nodejs\node.exe"
  ${ElseIf} ${FileExists} "$PROGRAMFILES\nodejs\node.exe"
    StrCpy $NodeExe "$PROGRAMFILES\nodejs\node.exe"
  ${EndIf}
  ${If} $NodeExe == ""
    MessageBox MB_ICONSTOP "Node.js is required: install Node.js 22 or newer with the official MSI installer from https://nodejs.org, then run this setup again."
    Abort
  ${EndIf}
  StrCpy $NpmCli "$PROGRAMFILES64\nodejs\node_modules\npm\bin\npm-cli.js"
  ${IfNot} ${FileExists} $NpmCli
    StrCpy $NpmCli "$PROGRAMFILES\nodejs\node_modules\npm\bin\npm-cli.js"
  ${EndIf}
  ${IfNot} ${FileExists} $NpmCli
    MessageBox MB_ICONSTOP "Could not find npm next to $NodeExe. Reinstall Node.js with the official MSI installer, then run this setup again."
    Abort
  ${EndIf}
!macroend

Section "ta" SEC_MAIN
  !insertmacro FIND_NODE
  SetOutPath "$INSTDIR"
  File "${TGZ}"
  DetailPrint "Installing ta ${VERSION} into $INSTDIR ..."
  ; --ignore-scripts: no dependency runs code at install time (ta needs none of them).
  nsExec::ExecToStack '"$NodeExe" "$NpmCli" install --global --prefix "$INSTDIR" --no-fund --no-audit --ignore-scripts "$INSTDIR\${TGZ}"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    DetailPrint "$1"
    MessageBox MB_ICONSTOP "npm install failed (exit $0). Fix the problem and run this setup again."
    Abort
  ${EndIf}
  ; npm resolves ^ ranges afresh for a tarball; npm ci in the package follows its
  ; npm-shrinkwrap.json, so the dependencies are exactly the ones the release checked.
  SetOutPath "$INSTDIR\node_modules\${PKG}"
  nsExec::ExecToStack '"$NodeExe" "$NpmCli" ci --omit=dev --ignore-scripts --no-fund --no-audit'
  Pop $0
  Pop $1
  SetOutPath "$INSTDIR"
  ${If} $0 != 0
    DetailPrint "$1"
    MessageBox MB_ICONSTOP "npm ci (pinned dependencies) failed (exit $0). Fix the problem and run this setup again."
    Abort
  ${EndIf}
  Delete "$INSTDIR\${TGZ}"
  ; ta.cmd / tim-agent.cmd are npm shims in $INSTDIR: put it on the user PATH.
  ; Never through ReadRegStr/WriteRegExpandStr: NSIS strings stop at 1024 chars, a longer
  ; PATH reads as "" and the install dir was written over the whole PATH (a test machine lost all
  ; 24 entries, 2026-12-28). PowerShell edits it whole; the variable name is a parameter
  ; so the CI check runs on a scratch variable (/PATHVAR=TaTestPath), never the real one.
  !insertmacro PATHVAR_FROM_CMDLINE ""
  nsExec::ExecToStack 'powershell -NoProfile -Command "$$v=\"$PathVar\"; $$d=\"$INSTDIR\"; $$p=[Environment]::GetEnvironmentVariable($$v,\"User\"); $$parts=@(); if ($$p) { $$parts=$$p -split \";\" | Where-Object { $$_ -and $$_ -ne $$d } }; [Environment]::SetEnvironmentVariable($$v, (($$parts + $$d) -join \";\"), \"User\")"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    DetailPrint "could not add $INSTDIR to PATH: $1"
  ${EndIf}
  WriteUninstaller "$INSTDIR\uninstall.exe"
  ; The icon next to the program: Start menu shortcuts and Apps & Features point at it.
  File "/oname=$INSTDIR\ta.ico" "packaging\ta.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent" "DisplayName" "ta (tim-agent)"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent" "DisplayIcon" "$INSTDIR\ta.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent" "Publisher" "DevOpsAI"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent" "UninstallString" "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent" "NoRepair" 1
  ; Start menu: open ta in Windows Terminal when it is installed, else a console window.
  ; Shortcuts from before the rename (folder tim-agent) are replaced by the ta ones.
  Delete "$SMPROGRAMS\tim-agent\tim-agent.lnk"
  Delete "$SMPROGRAMS\tim-agent\Uninstall tim-agent.lnk"
  RMDir "$SMPROGRAMS\tim-agent"
  CreateDirectory "$SMPROGRAMS\ta"
  ${If} ${FileExists} "$LOCALAPPDATA\Microsoft\WindowsApps\wt.exe"
    CreateShortcut "$SMPROGRAMS\ta\ta.lnk" "$LOCALAPPDATA\Microsoft\WindowsApps\wt.exe" "--window new --title ta -- ta" "$INSTDIR\ta.ico" 0
  ${Else}
    CreateShortcut "$SMPROGRAMS\ta\ta.lnk" "$INSTDIR\ta.cmd" "" "$INSTDIR\ta.ico" 0
  ${EndIf}
  CreateShortcut "$SMPROGRAMS\ta\Uninstall ta.lnk" "$INSTDIR\uninstall.exe" "" "$INSTDIR\ta.ico" 0
SectionEnd

Section "Uninstall"
  !insertmacro PATHVAR_FROM_CMDLINE un.
  ; Only the install dir is removed; an unreadable or empty variable is left alone.
  nsExec::ExecToStack 'powershell -NoProfile -Command "$$v=\"$PathVar\"; $$d=\"$INSTDIR\"; $$p=[Environment]::GetEnvironmentVariable($$v,\"User\"); if ($$p) { $$n=($$p -split \";\" | Where-Object { $$_ -ne $$d }) -join \";\"; if ($$n -ne $$p) { [Environment]::SetEnvironmentVariable($$v, $$n, \"User\") } }"'
  Pop $0
  Delete "$SMPROGRAMS\ta\ta.lnk"
  Delete "$SMPROGRAMS\ta\Uninstall ta.lnk"
  RMDir "$SMPROGRAMS\ta"
  Delete "$SMPROGRAMS\tim-agent\tim-agent.lnk"
  Delete "$SMPROGRAMS\tim-agent\Uninstall tim-agent.lnk"
  RMDir "$SMPROGRAMS\tim-agent"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\tim-agent"
  RMDir /r "$INSTDIR\node_modules"
  RMDir /r "$INSTDIR"
SectionEnd
