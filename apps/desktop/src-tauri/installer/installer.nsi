; The Brimtail Studio installer. Tauri fills in the names in double braces (see tauri.installer.conf.json), and
; scripts/stage-installer.mjs gathers the files it packs into bundle-extra.
;
; A first install asks for everything (license, Node.js, search AI, folder, shortcuts), and changes
; nothing on the PC before the last button. Run again, it updates, repairs or uninstalls.
; It never touches your projects and memories: those are in %LOCALAPPDATA%\BrimtailStudio.
Unicode true
ManifestDPIAware true
ManifestDPIAwareness PerMonitorV2
SetCompressor /SOLID "{{compression}}"
RequestExecutionLevel user

!include MUI2.nsh
!include FileFunc.nsh
!include WordFunc.nsh
!include LogicLib.nsh
!include x64.nsh
!include WinVer.nsh
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"

!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define BUNDLEID "{{bundle_id}}"
!define PUBLISHER "Brimtail"
!define HOMEPAGE "{{homepage}}"
!define APPEXE "{{main_binary_name}}.exe"
!define TAURIDIR "{{tauri_dir}}"
!define EXTRA "${TAURIDIR}\bundle-extra"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define APPKEY "Software\${PUBLISHER}\${PRODUCTNAME}"
!define WEBVIEW2 "EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
; NODE_VERSION, NODE_MB, SEARCH_ID, SEARCH_MB, APP_KB
!include "${EXTRA}\sizes.nsh"
!include "shell.nsh"

Name "${PRODUCTNAME}"
OutFile "{{out_file}}"
BrandingText " "
InstallDir ""
AllowSkipFiles off
ShowInstDetails hide
ShowUninstDetails hide

VIProductVersion "{{version_with_build}}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME} installer"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "Copyright (c) 2026 Brimtail"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

Var Mode          ; new, update or repair
Var OldVersion
Var Uninstall     ; 1 when Uninstall is picked on the Repair page
Var DataDir       ; the user's projects and memories: only read here, never changed
Var OwnNode       ; 1 when Brimtail has its own Node.js already
Var NodeVersion   ; the Node.js on this PC, empty when there is none
Var NodeOk        ; 1 when that one is new enough
Var WantNode
Var WantSearch
Var WantStart
Var WantDesktop
Var NeedWebView
Var AskTitle
Var AskText
Var AskYes
Var AskNo
Var AskCareful    ; 1 when Enter should pick the second button
Var AskResult     ; 1 for the first button, 0 for the second
Var FolderBox
Var StartBox
Var DesktopBox
Var RepairRadio
Var UninstallRadio
Var SpaceLabel
Var Finished      ; 1 on the last page, where the second button is Close
Var ToolsBox
Var DataBox
Var AddedTools    ; Claude Code and/or Codex, when Brimtail installed them
Var WantTools
Var WantData
Var Stayed        ; what couldn't be removed

; ---- Pop-ups with our own words on the buttons ----
!macro AskFunction un
Function ${un}AskNow
  ${If} ${Silent}
    StrCpy $AskResult 0
    Return
  ${EndIf}
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  System::Call '*(&w256 "${PRODUCTNAME}") p.r1'
  StrCpy $0 $AskTitle
  System::Call '*(&w1024 r0) p.r2'
  StrCpy $0 $AskText
  System::Call '*(&w1024 r0) p.r3'
  StrCpy $0 $AskYes
  System::Call '*(&w256 r0) p.r4'
  StrCpy $0 $AskNo
  System::Call '*(&w256 r0) p.r5'
  StrCpy $7 2
  ${If} $AskNo == ""
    StrCpy $7 1
  ${EndIf}
  System::Call '*(i 101, p r4, i 102, p r5) p.r6'
  StrCpy $0 101
  ${If} $AskCareful = 1
    StrCpy $0 102
  ${EndIf}
  ; TASKDIALOGCONFIG: Esc closes it, and that counts as the second button
  System::Call '*(i 96, p $HWNDPARENT, p 0, i 8, i 0, p r1, p 0, p r2, p r3, i r7, p r6, i r0, i 0, p 0, i 0, p 0, p 0, p 0, p 0, p 0, p 0, p 0, p 0, i 0) p.r0'
  Push $0
  System::Call 'comctl32::TaskDialogIndirect(p r0, *i .r7, p 0, p 0) i.r0'
  ${If} $0 <> 0
    MessageBox MB_YESNO|MB_ICONQUESTION "$AskTitle$\r$\n$\r$\n$AskText$\r$\n$\r$\n[$AskYes] = Yes" IDYES +3
    StrCpy $7 102
    Goto +2
    StrCpy $7 101
  ${EndIf}
  Pop $0
  System::Free $0
  System::Free $1
  System::Free $2
  System::Free $3
  System::Free $4
  System::Free $5
  System::Free $6
  StrCpy $AskResult 0
  ${If} $7 = 101
    StrCpy $AskResult 1
  ${EndIf}
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; ---- Is Brimtail open, and may it be closed? AskResult 1 = it's closed ----
; Only the copy in this folder is looked at. When its window goes, its core stops the agents and saves.
Function ${un}CloseApp
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  StrCpy $AskResult 1
  ${IfNot} ${FileExists} "$INSTDIR\${APPEXE}"
    Goto done
  ${EndIf}
  !insertmacro RestartManager_StartSession $4
  ${If} $4 == ""
    Goto done
  ${EndIf}
  !insertmacro RestartManager_RegisterFile $4 "$INSTDIR\${APPEXE}"
  System::Call 'RSTRTMGR::RmGetList(p r4, *i .r1, *i 0 r2, p 0, *i .r3) i.r0'
  ${If} $0 <> 234 ; ERROR_MORE_DATA: somebody has it open
    !insertmacro RestartManager_EndSession $4
    Goto done
  ${EndIf}
  StrCpy $AskTitle "${PRODUCTNAME} is open"
  StrCpy $AskText "It has to close first."
  ClearErrors
  FileOpen $0 "$DataDir\daemon.json" r
  ${IfNot} ${Errors}
    FileRead $0 $1
    FileClose $0
    ${WordFind} "$1" '"agents_working":true' "E+1{" $2
    ${IfNot} ${Errors}
      StrCpy $AskText "Your agents are working right now. Closing it stops them, and their last step may not be finished.$\r$\n$\r$\nTo let them finish first, cancel and come back later."
    ${EndIf}
  ${EndIf}
  ClearErrors
  StrCpy $AskYes "Close it and continue"
  StrCpy $AskNo "Cancel"
  Call ${un}AskNow
  ${If} $AskResult = 1
    System::Call 'RSTRTMGR::RmShutdown(p r4, i ${RmForceShutdown}, p 0) i.r0'
    ${If} $0 <> 0
      StrCpy $AskResult 0
      MessageBox MB_ICONEXCLAMATION "${PRODUCTNAME} couldn't be closed. Close it yourself (also in the tray by the clock), then try again."
    ${Else}
      ; Its core removes this file when everything is saved.
      StrCpy $1 0
      ${DoWhile} ${FileExists} "$DataDir\daemon.json"
        Sleep 250
        IntOp $1 $1 + 1
        ${If} $1 > 60
          ${Break}
        ${EndIf}
      ${Loop}
      Sleep 500
    ${EndIf}
  ${EndIf}
  !insertmacro RestartManager_EndSession $4
  done:
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function ${un}FindData
  ReadEnvStr $DataDir BRIMTAIL_DATA_DIR
  ${If} $DataDir == ""
    StrCpy $DataDir "$LOCALAPPDATA\BrimtailStudio"
  ${EndIf}
FunctionEnd

; Claude's or Codex's own app may be using Brimtail's Node.js: a program in use can be moved, not deleted.
Function ${un}MoveNodeAway
  Delete "$INSTDIR\node-old-*.exe"
  ${If} ${FileExists} "$INSTDIR\node\node.exe"
    System::Call 'kernel32::GetTickCount() i.r9'
    Rename "$INSTDIR\node\node.exe" "$INSTDIR\node-old-$9.exe"
    Delete "$INSTDIR\node-old-$9.exe"
  ${EndIf}
  RMDir /r "$INSTDIR\node"
  ClearErrors
FunctionEnd

; The last page: two buttons at the bottom, Back is gone.
Function ${un}LastButtons
  GetDlgItem $0 $HWNDPARENT 3
  ShowWindow $0 ${SW_HIDE}
FunctionEnd
!macroend

; ---- Pages ----
!define MUI_ICON "${TAURIDIR}\icons\icon.ico"
!define MUI_UNICON "${TAURIDIR}\icons\icon.ico"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP "${TAURIDIR}\installer\header.bmp"
!define MUI_HEADERIMAGE_BITMAP_STRETCH AspectFitHeight
!define MUI_WELCOMEFINISHPAGE_BITMAP "${TAURIDIR}\installer\side.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH AspectFitHeight
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "${TAURIDIR}\installer\side.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP_STRETCH AspectFitHeight

!define MUI_WELCOMEPAGE_TITLE "Welcome to ${PRODUCTNAME}"
!define MUI_WELCOMEPAGE_TEXT "Version ${VERSION}$\r$\n$\r$\n${PRODUCTNAME} is an app where Claude Code and Codex work on your projects together. Everything stays on this PC.$\r$\n$\r$\nThe next pages let you choose what to install. Nothing on your PC changes before the last one."
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowWelcome
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE LeaveWelcome
!insertmacro MUI_PAGE_WELCOME

!define MUI_PAGE_HEADER_TEXT "License"
!define MUI_PAGE_HEADER_SUBTEXT "Use it, change it and share it for free. Selling it isn't allowed."
!define MUI_LICENSEPAGE_TEXT_TOP "Please read the license. Scroll down to see all of it."
!define MUI_LICENSEPAGE_TEXT_BOTTOM "Choose Agree to go on. Decline closes the installer, and nothing is installed."
!define MUI_LICENSEPAGE_BUTTON "Agree"
!define MUI_PAGE_CUSTOMFUNCTION_PRE OnlyNew
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowLicense
!insertmacro MUI_PAGE_LICENSE "${EXTRA}\app\LICENSE.txt"

Page custom NodePage
Page custom SearchPage SearchLeave
Page custom FolderPage FolderLeave

!define MUI_PAGE_HEADER_TEXT "Installing"
!define MUI_PAGE_HEADER_SUBTEXT "This takes a minute."
!define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "Done"
!define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "Everything is in place."
!define MUI_INSTFILESPAGE_ABORTHEADER_TEXT "Not finished"
!define MUI_INSTFILESPAGE_ABORTHEADER_SUBTEXT "Your projects and memories weren't touched. Run the installer again to fix it."
!insertmacro MUI_PAGE_INSTFILES

!define MUI_FINISHPAGE_TITLE "${PRODUCTNAME} is ready"
!define MUI_FINISHPAGE_TEXT " "
!define MUI_FINISHPAGE_BUTTON "Open ${PRODUCTNAME}"
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowFinish
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE OpenApp
!insertmacro MUI_PAGE_FINISH

UninstPage custom un.ConfirmPage un.ConfirmLeave
!define MUI_PAGE_HEADER_TEXT "Uninstalling"
!define MUI_PAGE_HEADER_SUBTEXT "Your projects' own files are not touched."
!insertmacro MUI_UNPAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "${PRODUCTNAME} is uninstalled"
!define MUI_FINISHPAGE_TEXT "Your projects' files are where they were. Your chats, memories and settings are still in:$\r$\n$\r$\n$DataDir$\r$\n$\r$\nInstall ${PRODUCTNAME} again and they're back. If you're sure you never want them again, you can delete that folder yourself."
!define MUI_FINISHPAGE_BUTTON "Close"
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ShowFinish
!insertmacro MUI_UNPAGE_FINISH

!define MUI_CUSTOMFUNCTION_ABORT OnCancel
!insertmacro MUI_LANGUAGE "English"
LangString ^SpaceRequired 1033 " "

!insertmacro AskFunction ""
!insertmacro AskFunction "un."

!macro Header TITLE SUB
  !insertmacro MUI_HEADER_TEXT "${TITLE}" "${SUB}"
!macroend
!macro Button ID TEXT
  GetDlgItem $0 $HWNDPARENT ${ID}
  SendMessage $0 ${WM_SETTEXT} 0 "STR:${TEXT}"
!macroend
; The text on these pages is as high as the page, and would cover the buttons we add.
!macro TextHeight PAGE CONTROL UNITS
  System::Call '*(i 0, i 0, i 195, i ${UNITS}) p.r0'
  System::Call 'user32::MapDialogRect(p ${PAGE}, p r0)'
  System::Call '*$0(i, i, i .r1, i .r2)'
  System::Free $0
  System::Call 'user32::SetWindowPos(p ${CONTROL}, p 0, i 0, i 0, i r1, i r2, i 6)'
!macroend
!macro Bold CONTROL
  CreateFont $1 "$(^Font)" "11" "700"
  SendMessage ${CONTROL} ${WM_SETFONT} $1 1
!macroend

; ---- What is on this PC? ----
; Sets NodeVersion and NodeOk from one Node.js.
Function AskNode
  Exch $0
  Push $1
  Push $2
  nsExec::ExecToStack /TIMEOUT=15000 '"$0" --version'
  Pop $1
  Pop $2
  StrCpy $1 $2 1
  ${If} $1 == "v"
    ${WordFind} "$2" "$\r" "+1" $2
    ${WordFind} "$2" "$\n" "+1" $2
    StrCpy $NodeVersion $2 "" 1
    ${WordFind} "$NodeVersion" "." "+1" $1
    ${If} $1 >= 24
      StrCpy $NodeOk 1
    ${EndIf}
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function FindNode
  StrCpy $NodeVersion ""
  StrCpy $NodeOk 0
  ; The first one Windows finds, as the app does. "where" with $PATH: looks in no other folder.
  nsExec::ExecToStack /TIMEOUT=15000 '"$SYSDIR\where.exe" $$PATH:node.exe'
  Pop $0
  Pop $1
  ${If} $0 = 0
    ${WordFind} "$1" "$\r" "+1" $1
    Push $1
    Call AskNode
  ${EndIf}
  ${If} $NodeOk <> 1
  ${AndIf} ${FileExists} "$PROGRAMFILES64\nodejs\node.exe"
    StrCpy $2 $NodeVersion
    Push "$PROGRAMFILES64\nodejs\node.exe"
    Call AskNode
    ${If} $NodeVersion == ""
      StrCpy $NodeVersion $2
    ${EndIf}
  ${EndIf}
  StrCpy $WantNode 1
  ${If} $NodeOk = 1
    StrCpy $WantNode 0
  ${EndIf}
FunctionEnd

Function .onInit
  SetShellVarContext current
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "${PRODUCTNAME} needs 64-bit Windows 10 or newer." /SD IDOK
    Quit
  ${EndIf}
  SetRegView 64
  Call FindData
  StrCpy $Mode new
  StrCpy $WantSearch 1
  StrCpy $WantStart 1
  StrCpy $WantDesktop 1
  StrCpy $OwnNode 0
  StrCpy $Uninstall 0
  ReadRegStr $0 HKCU "${APPKEY}" ""
  ${If} $0 != ""
  ${AndIf} ${FileExists} "$0\${APPEXE}"
  ${AndIf} $INSTDIR == ""
    StrCpy $INSTDIR $0
    ReadRegStr $OldVersion HKCU "${UNINSTKEY}" "DisplayVersion"
    ReadRegStr $WantStart HKCU "${APPKEY}" "StartMenu"
    ReadRegStr $WantDesktop HKCU "${APPKEY}" "Desktop"
    StrCpy $Mode update
    ${If} $OldVersion == ${VERSION}
      StrCpy $Mode repair
    ${EndIf}
    ${VersionCompare} "${VERSION}" "$OldVersion" $1
    ${If} $1 = 2
      MessageBox MB_ICONINFORMATION "You have ${PRODUCTNAME} $OldVersion, which is newer than this installer (${VERSION}). Nothing was changed.$\r$\n$\r$\nYour projects may already use the newer version, so an older one can't open them." /SD IDOK
      SetErrorLevel 3
      Quit
    ${EndIf}
    ${IfNot} ${FileExists} "$INSTDIR\models\*.*"
      StrCpy $WantSearch 0
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\node\node.exe"
      StrCpy $OwnNode 1
    ${EndIf}
  ${EndIf}
  ${If} $INSTDIR == ""
    StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
  ${EndIf}
  ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\${WEBVIEW2}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "Software\Microsoft\${WEBVIEW2}" "pv"
  ${EndIf}
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    StrCpy $NeedWebView 1
  ${EndIf}
  ${If} $OwnNode = 1
    StrCpy $WantNode 1
  ${Else}
    Call FindNode
  ${EndIf}
FunctionEnd

Function un.onInit
  SetShellVarContext current
  SetRegView 64
  Call un.FindData
  StrCpy $WantTools 1
  StrCpy $WantData 0
  StrCpy $Stayed ""
  Call un.FindTools
FunctionEnd

; The window's X and the second button. On the last page that's Close: everything is done.
Function OnCancel
  ${If} $Finished = 1
    SetErrorLevel 0
  ${EndIf}
FunctionEnd

Function OnlyNew
  ${If} $Mode != new
    Abort
  ${EndIf}
FunctionEnd

; ---- 1. Welcome, or what to do with the version that's there ----
Function ShowWelcome
  ${If} $Mode == update
    SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:Update ${PRODUCTNAME}"
    SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:You have $OldVersion. This will update it to ${VERSION}.$\r$\n$\r$\nYour projects, chats, memories and settings stay as they are. So do its folder and your shortcuts."
    !insertmacro Button 1 "Update"
  ${ElseIf} $Mode == repair
    SendMessage $mui.WelcomePage.Title ${WM_SETTEXT} 0 "STR:${PRODUCTNAME} ${VERSION} is already installed"
    SendMessage $mui.WelcomePage.Text ${WM_SETTEXT} 0 "STR:What do you want to do? Your projects, chats, memories and settings stay as they are either way."
    !insertmacro Button 1 "Continue"
    ${NSD_CreateRadioButton} 120u 85u 195u 12u "Repair it (puts the app's own files back)"
    Pop $RepairRadio
    ${NSD_CreateRadioButton} 120u 101u 195u 12u "Uninstall it"
    Pop $UninstallRadio
    SetCtlColors $RepairRadio "" "FFFFFF"
    SetCtlColors $UninstallRadio "" "FFFFFF"
    System::Call 'uxtheme::SetWindowTheme(p $RepairRadio, w " ", w " ")'
    System::Call 'uxtheme::SetWindowTheme(p $UninstallRadio, w " ", w " ")'
    ${NSD_Check} $RepairRadio
    !insertmacro TextHeight $mui.WelcomePage $mui.WelcomePage.Text 36
  ${EndIf}
FunctionEnd

Function LeaveWelcome
  ${If} $Mode == repair
    ${NSD_GetState} $UninstallRadio $0
    ${If} $0 = ${BST_CHECKED}
      Exec '"$INSTDIR\uninstall.exe"'
      Quit
    ${EndIf}
  ${EndIf}
  ${If} $Mode != new
    Call CloseApp
    ${If} $AskResult <> 1
      Abort
    ${EndIf}
  ${EndIf}
FunctionEnd

; ---- 2. License ----
Function ShowLicense
  !insertmacro Button 2 "Decline"
FunctionEnd

; ---- 3. Node.js ----
Function OpenNode
  Pop $0
  ExecShell "open" "https://nodejs.org"
FunctionEnd

Function NodePage
  ; An update asks only when the Node.js it used is gone or too old.
  ${If} $Mode != new
    ${If} $OwnNode = 1
    ${OrIf} $NodeOk = 1
      Abort
    ${EndIf}
  ${EndIf}
  !insertmacro Header "Node.js" "The engine ${PRODUCTNAME} runs on."
  nsDialogs::Create 1018
  Pop $0
  ${If} $NodeOk = 1
    ${NSD_CreateLabel} 0 0 100% 14u "Node.js is already installed"
    Pop $0
    !insertmacro Bold $0
    ${NSD_CreateLabel} 0 18u 100% 30u "You have version $NodeVersion, and that works with ${PRODUCTNAME}. There's nothing to install here."
    Pop $0
    !insertmacro Button 1 "Continue"
  ${Else}
    ${If} $NodeVersion == ""
      ${NSD_CreateLabel} 0 0 100% 14u "Brimtail needs Node.js"
    ${Else}
      ${NSD_CreateLabel} 0 0 100% 14u "You have version $NodeVersion, Brimtail needs 24 or newer"
    ${EndIf}
    Pop $0
    !insertmacro Bold $0
    ${If} $NodeVersion == ""
      StrCpy $2 "It's not on this PC yet. Brimtail gets its own copy, in its own folder. Nothing else on your PC uses or notices it, and it goes away when you uninstall Brimtail."
    ${Else}
      StrCpy $2 "Brimtail gets its own newer copy, in its own folder. The one you have stays exactly as it is, and the new copy goes away when you uninstall Brimtail."
    ${EndIf}
    ${NSD_CreateLabel} 0 18u 100% 30u "$2"
    Pop $0
    !insertmacro Button 1 "Install"
  ${EndIf}
  ${NSD_CreateGroupBox} 0 52u 100% 62u "About Node.js"
  Pop $0
  ${If} $NodeOk = 1
    ${NSD_CreateLabel} 8u 64u 95% 46u "Made by: the OpenJS Foundation and many volunteers$\r$\nLicense: MIT (free, open source)$\r$\nWhat it does: runs programs written in JavaScript, like the part of Brimtail that keeps your projects and starts your agents"
  ${Else}
    ${NSD_CreateLabel} 8u 64u 95% 46u "Made by: the OpenJS Foundation and many volunteers$\r$\nVersion: ${NODE_VERSION}, with npm (${NODE_MB} MB)$\r$\nLicense: MIT (free, open source)$\r$\nIt's inside this installer, so nothing is downloaded."
  ${EndIf}
  Pop $0
  ${NSD_CreateLink} 0 120u 100u 10u "nodejs.org"
  Pop $0
  ${NSD_OnClick} $0 OpenNode
  nsDialogs::Show
FunctionEnd

; ---- 4. Search AI ----
Function OpenSearch
  Pop $0
  ExecShell "open" "https://huggingface.co/Xenova/bge-small-en-v1.5"
FunctionEnd

Function SkipSearch
  Pop $0
  StrCpy $AskTitle "Skip the search AI?"
  StrCpy $AskText "Your agents can still search memories, but only by matching words. They may miss memories that say the same thing in a different way.$\r$\n$\r$\nYou can add it later in Settings."
  StrCpy $AskYes "Go back"
  StrCpy $AskNo "Skip anyway"
  Call AskNow
  ${If} $AskResult = 0
    StrCpy $WantSearch 0
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $HWNDPARENT ${WM_COMMAND} 1 $0
  ${EndIf}
FunctionEnd

Function SearchPage
  ${If} $Mode != new
    Abort
  ${EndIf}
  StrCpy $WantSearch 1
  !insertmacro Header "Search AI" "Optional. Helps your agents find what they learned before."
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 14u "Install the search AI?"
  Pop $0
  !insertmacro Bold $0
  ${NSD_CreateLabel} 0 18u 100% 32u "A small AI model that finds memories by what they mean, not only by the same words. It runs on this PC, also without internet, and sends nothing anywhere. It can't write or do anything else."
  Pop $0
  ${NSD_CreateGroupBox} 0 52u 100% 62u "About the search AI"
  Pop $0
  ${NSD_CreateLabel} 8u 64u 95% 46u "Name: bge-small-en-v1.5$\r$\nMade by: BAAI (this version by Xenova)$\r$\nSize: ${SEARCH_MB} MB$\r$\nLicense: MIT (free, open source). It's inside this installer, so nothing is downloaded."
  Pop $0
  ${NSD_CreateLink} 0 120u 190u 10u "huggingface.co/Xenova/bge-small-en-v1.5"
  Pop $0
  ${NSD_OnClick} $0 OpenSearch
  ${NSD_CreateButton} 250u 118u 50u 14u "Skip"
  Pop $0
  ${NSD_OnClick} $0 SkipSearch
  !insertmacro Button 1 "Install"
  nsDialogs::Show
FunctionEnd

Function SearchLeave
FunctionEnd

; ---- 5. Folder and shortcuts ----
Function ShowSpace
  Pop $0
  ${NSD_GetText} $FolderBox $0
  IntOp $1 ${APP_KB} / 1024
  ${If} $WantNode = 1
    IntOp $1 $1 + ${NODE_MB}
  ${EndIf}
  ${If} $WantSearch = 1
    IntOp $1 $1 + ${SEARCH_MB}
  ${EndIf}
  StrCpy $2 $0 3
  ClearErrors
  ${DriveSpace} "$2" "/D=F /S=M" $3
  ${If} ${Errors}
    ${NSD_SetText} $SpaceLabel "Needs $1 MB."
  ${Else}
    StrCpy $4 "MB"
    ${If} $3 > 10240
      IntOp $3 $3 / 1024
      StrCpy $4 "GB"
    ${EndIf}
    ${NSD_SetText} $SpaceLabel "Needs $1 MB. You have $3 $4 free."
  ${EndIf}
FunctionEnd

Function BrowseFolder
  Pop $0
  ${NSD_GetText} $FolderBox $0
  ; File Explorer's own window (IFileOpenDialog), opened in the nearest folder that exists.
  ${DoWhile} $0 != ""
    ${If} ${FileExists} "$0\*.*"
      ${Break}
    ${EndIf}
    StrCpy $1 $0
    ${GetParent} $0 $0
    ${If} $0 == $1
      StrCpy $0 ""
    ${EndIf}
  ${Loop}
  StrCpy $5 ""
  System::Call 'ole32::CoCreateInstance(g "{DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7}", p 0, i 1, g "{D57C7288-D4AD-4768-BE02-9D969532D960}", *p .r1) i.r2'
  ${If} $2 = 0
    System::Call '$1->10(*i .r2)'
    IntOp $2 $2 | 0x68 ; pick folders, on this PC, leave the current folder alone
    System::Call '$1->9(i r2)'
    System::Call '$1->17(w "Where should ${PRODUCTNAME} go?")'
    ${If} $0 != ""
      System::Call 'shell32::SHCreateItemFromParsingName(w r0, p 0, g "{43826D1E-E718-42EE-BC55-A1E261C37BFE}", *p .r3) i.r2'
      ${If} $2 = 0
        System::Call '$1->12(p r3)'
        System::Call '$3->2()'
      ${EndIf}
    ${EndIf}
    System::Call '$1->3(p $HWNDPARENT) i.r2'
    ${If} $2 = 0
      System::Call '$1->20(*p .r3) i.r2'
      ${If} $2 = 0
        System::Call '$3->5(i 0x80058000, *p .r4) i.r2'
        ${If} $2 = 0
          System::Call '*$4(&w${NSIS_MAX_STRLEN} .r5)'
          System::Call 'ole32::CoTaskMemFree(p r4)'
        ${EndIf}
        System::Call '$3->2()'
      ${EndIf}
    ${EndIf}
    System::Call '$1->2()'
  ${EndIf}
  ${If} $5 != ""
    ${NSD_SetText} $FolderBox "$5"
  ${EndIf}
FunctionEnd

Function FolderPage
  ${If} $Mode != new
    Abort
  ${EndIf}
  !insertmacro Header "Folder and shortcuts" "The last page before installing."
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 10u "Install ${PRODUCTNAME} in:"
  Pop $0
  ${NSD_CreateText} 0 12u 240u 13u "$INSTDIR"
  Pop $FolderBox
  ${NSD_OnChange} $FolderBox ShowSpace
  ${NSD_CreateButton} 245u 11u 55u 15u "Browse..."
  Pop $0
  ${NSD_OnClick} $0 BrowseFolder
  ${NSD_CreateLabel} 0 29u 100% 10u ""
  Pop $SpaceLabel
  ${NSD_CreateCheckbox} 0 46u 100% 12u "Start menu shortcut"
  Pop $StartBox
  ${NSD_SetState} $StartBox $WantStart
  ${NSD_CreateCheckbox} 0 60u 100% 12u "Desktop shortcut"
  Pop $DesktopBox
  ${NSD_SetState} $DesktopBox $WantDesktop
  ${NSD_CreateLabel} 0 80u 100% 20u "Your projects, chats and memories are kept apart from the app, in:$\r$\n$DataDir"
  Pop $0
  ${If} $NeedWebView = 1
    ${NSD_CreateLabel} 0 106u 100% 30u "This PC doesn't have Microsoft WebView2 yet, the part of Windows that shows Brimtail's window. The installer downloads it from Microsoft (needs internet)."
    Pop $0
  ${EndIf}
  !insertmacro Button 1 "Install"
  Push 0
  Call ShowSpace
  nsDialogs::Show
FunctionEnd

Function FolderLeave
  ${NSD_GetText} $FolderBox $R0
  ${NSD_GetState} $StartBox $WantStart
  ${NSD_GetState} $DesktopBox $WantDesktop
  ; Trailing \ away, and a whole path only.
  ${Do}
    StrCpy $1 $R0 1 -1
    ${If} $1 == "\"
      StrCpy $R0 $R0 -1
    ${Else}
      ${ExitDo}
    ${EndIf}
  ${Loop}
  StrCpy $1 $R0 1 1
  ${If} $1 != ":"
    MessageBox MB_ICONEXCLAMATION "Please choose a folder on one of this PC's drives, like C:\Apps\${PRODUCTNAME}."
    Abort
  ${EndIf}
  ; Next to your own files it gets a folder of its own, so installing and uninstalling never touch them.
  StrLen $2 $R0
  StrCpy $3 0
  ${If} $2 = 2
    StrCpy $3 1
  ${ElseIfNot} ${FileExists} "$R0\${APPEXE}"
    ${DirState} "$R0" $1
    ${If} $1 = 1
      StrCpy $3 1
    ${EndIf}
  ${EndIf}
  ${If} $3 = 1
    StrCpy $R0 "$R0\${PRODUCTNAME}"
    ${DirState} "$R0" $1
    ${If} $1 = 1
    ${AndIfNot} ${FileExists} "$R0\${APPEXE}"
      MessageBox MB_ICONEXCLAMATION "There are already other files in $R0. Please choose another folder."
      Abort
    ${EndIf}
    ${NSD_SetText} $FolderBox "$R0"
  ${EndIf}
  StrLen $1 $WINDIR
  StrCpy $2 $R0 $1
  ${If} $2 == $WINDIR
    MessageBox MB_ICONEXCLAMATION "That folder belongs to Windows itself. Please choose another folder."
    Abort
  ${EndIf}
  StrLen $1 $DataDir
  StrCpy $2 $R0 $1
  ${If} $2 == $DataDir
    MessageBox MB_ICONEXCLAMATION "That's where your projects and memories are kept. Please choose another folder."
    Abort
  ${EndIf}
  ; Can it be written to? Whatever this makes is removed again right away.
  StrCpy $3 0
  ${IfNot} ${FileExists} "$R0\*.*"
    StrCpy $3 1
  ${EndIf}
  ClearErrors
  CreateDirectory "$R0"
  FileOpen $1 "$R0\brimtail-try.tmp" w
  ${If} ${Errors}
    ${If} $3 = 1
      RMDir "$R0"
    ${EndIf}
    MessageBox MB_ICONEXCLAMATION "Brimtail can't write in $R0. Please choose a folder of your own, for example the one that was filled in."
    Abort
  ${EndIf}
  FileClose $1
  Delete "$R0\brimtail-try.tmp"
  ${If} $3 = 1
    RMDir "$R0"
  ${EndIf}
  StrCpy $INSTDIR $R0
  Call CloseApp
  ${If} $AskResult <> 1
    Abort
  ${EndIf}
FunctionEnd

; ---- 6. Installing ----
!macro Step TEXT
  SetDetailsPrint both
  DetailPrint "${TEXT}"
  SetDetailsPrint listonly
!macroend

Section "Install"
  AddSize ${APP_KB}
  Call CloseApp
  ${If} $AskResult <> 1
    SetErrorLevel 2
    Abort "${PRODUCTNAME} is still open. Nothing was changed."
  ${EndIf}

  ${If} $NeedWebView = 1
    webview:
    !insertmacro Step "Getting Microsoft WebView2..."
    InitPluginsDir
    System::Call 'urlmon::URLDownloadToFileW(p 0, w "https://go.microsoft.com/fwlink/p/?LinkId=2124703", w "$PLUGINSDIR\webview2.exe", i 0, p 0) i.r0'
    ${If} $0 = 0
      !insertmacro Step "Installing Microsoft WebView2..."
      ExecWait '"$PLUGINSDIR\webview2.exe" /silent /install' $0
    ${EndIf}
    ${If} $0 <> 0
      StrCpy $AskTitle "Microsoft WebView2 couldn't be installed"
      StrCpy $AskText "Brimtail needs it to show its window. Check that this PC has internet, then try again.$\r$\n$\r$\nNothing else was changed yet."
      StrCpy $AskYes "Try again"
      StrCpy $AskNo "Stop"
      Call AskNow
      ${If} $AskResult = 1
        Goto webview
      ${EndIf}
      SetErrorLevel 2
      Abort "Microsoft WebView2 couldn't be installed ($0)."
    ${EndIf}
  ${EndIf}

  !insertmacro Step "Installing ${PRODUCTNAME}..."
  SetOutPath "$INSTDIR"
  ; Its own folders are replaced whole, so no old file stays behind.
  ${If} $Mode != new
    RMDir /r "$INSTDIR\core"
    RMDir /r "$INSTDIR\mcp"
    RMDir /r "$INSTDIR\brimtail-source"
  ${EndIf}
  File "/oname=${APPEXE}" "{{main_binary_path}}"
  {{#each resources_dirs}}
  CreateDirectory "$INSTDIR\\{{this}}"
  {{/each}}
  {{#each resources}}
  File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}
  File /r "${EXTRA}\app\*.*"

  ReadRegStr $0 HKCU "${APPKEY}" "Node"
  ${If} $WantNode = 1
    ${If} $0 != "${NODE_VERSION}"
    ${OrIf} $Mode != update
    ${OrIfNot} ${FileExists} "$INSTDIR\node\node.exe"
      !insertmacro Step "Installing Node.js..."
      Call MoveNodeAway
      SetOutPath "$INSTDIR\node"
      File /r "${EXTRA}\node\*.*"
      WriteRegStr HKCU "${APPKEY}" "Node" "${NODE_VERSION}"
    ${EndIf}
  ${EndIf}

  ReadRegStr $0 HKCU "${APPKEY}" "SearchAI"
  ${If} $WantSearch = 1
    ${If} $0 != "${SEARCH_ID}"
    ${OrIf} $Mode != update
      !insertmacro Step "Installing the search AI..."
      RMDir /r "$INSTDIR\models"
      SetOutPath "$INSTDIR\models"
      File /r "${EXTRA}\models\*.*"
      WriteRegStr HKCU "${APPKEY}" "SearchAI" "${SEARCH_ID}"
    ${EndIf}
  ${EndIf}
  SetOutPath "$INSTDIR"

  !insertmacro Step "Finishing..."
  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${APPKEY}" "" "$INSTDIR"
  WriteRegStr HKCU "${APPKEY}" "StartMenu" "$WantStart"
  WriteRegStr HKCU "${APPKEY}" "Desktop" "$WantDesktop"
  ; An update leaves your shortcuts as you have them.
  ${If} $Mode != update
    ${If} $WantStart = 1
      CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${APPEXE}"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}
    ${If} $WantDesktop = 1
      CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${APPEXE}"
      !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" '"$INSTDIR\${APPEXE}"'
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINSTKEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1
  !if "${HOMEPAGE}" != ""
    WriteRegStr HKCU "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr HKCU "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" $0
SectionEnd

; ---- 7. Ready ----
Function OpenApp
  SetOutPath "$INSTDIR"
  Exec '"$INSTDIR\${APPEXE}"'
FunctionEnd

Function ShowFinish
  StrCpy $1 "- ${PRODUCTNAME} ${VERSION}"
  ${If} $Mode == update
    StrCpy $1 "$1 (updated from $OldVersion)"
  ${EndIf}
  ${If} $WantNode = 1
    StrCpy $1 "$1$\r$\n- Node.js ${NODE_VERSION}, only for Brimtail"
  ${Else}
    StrCpy $1 "$1$\r$\n- Node.js: uses the one you already had ($NodeVersion)"
  ${EndIf}
  ${If} $WantSearch = 1
    StrCpy $1 "$1$\r$\n- The search AI"
  ${ElseIf} $Mode == new
    StrCpy $1 "$1$\r$\n- Search AI: skipped (you can add it in Settings)"
  ${EndIf}
  SendMessage $mui.FinishPage.Text ${WM_SETTEXT} 0 "STR:Installed:$\r$\n$1$\r$\n$\r$\nThe app is in:$\r$\n$INSTDIR$\r$\n$\r$\nYour projects and memories are kept in:$\r$\n$DataDir"
  StrCpy $Finished 1
  Call LastButtons
  !insertmacro Button 2 "Close"
  EnableWindow $0 1
  System::Call 'user32::GetSystemMenu(p $HWNDPARENT, i 0) p.r1'
  System::Call 'user32::EnableMenuItem(p r1, i 0xF060, i 0)'
  ; "Open" needs more room: it also takes the place Back had.
  System::Call '*(i, i, i, i) p.r2'
  GetDlgItem $0 $HWNDPARENT 3
  System::Call 'user32::GetWindowRect(p r0, p r2)'
  System::Call 'user32::MapWindowPoints(p 0, p $HWNDPARENT, p r2, i 2)'
  System::Call '*$2(i .r3, i .r4, i, i)'
  GetDlgItem $0 $HWNDPARENT 1
  System::Call 'user32::GetWindowRect(p r0, p r2)'
  System::Call 'user32::MapWindowPoints(p 0, p $HWNDPARENT, p r2, i 2)'
  System::Call '*$2(i, i, i .r5, i .r6)'
  System::Free $2
  IntOp $5 $5 - $3
  IntOp $6 $6 - $4
  System::Call 'user32::SetWindowPos(p r0, p 0, i r3, i r4, i r5, i r6, i 0x14)'
FunctionEnd

; ---- Uninstalling ----
; Brimtail leaves a note for every tool it installed itself. One that was here before has no note.
Function un.FindTools
  StrCpy $AddedTools ""
  ${If} ${FileExists} "$DataDir\added-tools\claude"
  ${AndIf} ${FileExists} "$APPDATA\npm\node_modules\@anthropic-ai\claude-code\*.*"
    StrCpy $AddedTools "Claude Code"
  ${EndIf}
  ${If} ${FileExists} "$DataDir\added-tools\codex"
  ${AndIf} ${FileExists} "$APPDATA\npm\node_modules\@openai\codex\*.*"
    ${If} $AddedTools == ""
      StrCpy $AddedTools "Codex"
    ${Else}
      StrCpy $AddedTools "$AddedTools and Codex"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.ConfirmPage
  !insertmacro Header "Uninstall ${PRODUCTNAME}" "This removes the app from this PC."
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 14u "Uninstall ${PRODUCTNAME}?"
  Pop $0
  !insertmacro Bold $0
  ${NSD_CreateLabel} 0 18u 100% 20u "This removes the app, its shortcuts, and the Node.js and search AI that came with it, from:$\r$\n$INSTDIR"
  Pop $0
  ${If} $AddedTools != ""
    ${NSD_CreateCheckbox} 0 44u 100% 12u "Also remove $AddedTools"
    Pop $ToolsBox
    ${NSD_SetState} $ToolsBox $WantTools
    ${If} $AddedTools == "Claude Code and Codex"
      StrCpy $0 "them"
    ${Else}
      StrCpy $0 "it"
    ${EndIf}
    ${NSD_CreateLabel} 12u 57u 96% 18u "Brimtail installed $0 for you. Your sign-in and chats there stay."
    Pop $0
  ${Else}
    ${NSD_CreateLabel} 0 46u 100% 20u "Claude Code, Codex and Node.js that you installed yourself stay."
    Pop $0
  ${EndIf}
  StrCpy $DataBox ""
  ${If} $DataDir == "$LOCALAPPDATA\BrimtailStudio"
  ${AndIf} ${FileExists} "$DataDir\studio.sqlite"
    ${NSD_CreateCheckbox} 0 80u 100% 12u "Also delete my chats, memories, settings and their backups"
    Pop $DataBox
    ${NSD_SetState} $DataBox $WantData
    ${NSD_CreateLabel} 12u 93u 96% 40u "Leave this off to keep them: if you install ${PRODUCTNAME} again, everything is back. They're in $DataDir. Your project folders are never deleted."
    Pop $0
  ${Else}
    ${NSD_CreateLabel} 0 80u 100% 40u "Your chats, memories and settings stay on this PC, in:$\r$\n$DataDir"
    Pop $0
  ${EndIf}
  !insertmacro Button 1 "Uninstall"
  nsDialogs::Show
FunctionEnd

Function un.ConfirmLeave
  ${If} $AddedTools != ""
    ${NSD_GetState} $ToolsBox $WantTools
  ${EndIf}
  ${If} $DataBox != ""
    ${NSD_GetState} $DataBox $WantData
  ${EndIf}
  ${If} $WantData = 1
    StrCpy $AskTitle "Delete your chats, memories and settings?"
    StrCpy $AskText "They're gone for good, together with the backups Brimtail made and the older versions in Time Machine. This can't be undone.$\r$\n$\r$\nThe files in your project folders stay."
    StrCpy $AskYes "Delete them"
    StrCpy $AskNo "Go back"
    StrCpy $AskCareful 1
    Call un.AskNow
    StrCpy $AskCareful 0
    ${If} $AskResult <> 1
      Abort
    ${EndIf}
  ${EndIf}
  Call un.CloseApp
  ${If} $AskResult <> 1
    Abort
  ${EndIf}
FunctionEnd

Function un.ShowFinish
  Call un.LastButtons
  GetDlgItem $0 $HWNDPARENT 2
  ShowWindow $0 ${SW_HIDE}
  ${If} $WantData = 1
    StrCpy $1 "Your chats, memories and settings are deleted too. The files in your project folders are where they were."
  ${Else}
    StrCpy $1 "Your project folders are where they were. Your chats, memories and settings are still in:$\r$\n$\r$\n$DataDir$\r$\n$\r$\nInstall ${PRODUCTNAME} again and they're back. If you're sure you never want them again, you can delete that folder yourself."
  ${EndIf}
  ${If} $Stayed != ""
    StrCpy $1 "$1$\r$\n$\r$\nCouldn't be removed, probably because it's still open:$\r$\n$Stayed"
  ${EndIf}
  SendMessage $mui.FinishPage.Text ${WM_SETTEXT} 0 "STR:$1"
FunctionEnd

; Removes one tool the way it came: with npm, from Brimtail's own Node.js or the one on this PC.
!macro RemoveTool AGENT NAME PACKAGE FOLDER
  ${If} ${FileExists} "$DataDir\added-tools\${AGENT}"
  ${AndIf} ${FileExists} "$APPDATA\npm\node_modules\${FOLDER}\*.*"
    !insertmacro Step "Removing ${NAME}..."
    ${If} ${FileExists} "$INSTDIR\node\node_modules\npm\bin\npm-cli.js"
      nsExec::ExecToLog /TIMEOUT=180000 '"$INSTDIR\node\node.exe" "$INSTDIR\node\node_modules\npm\bin\npm-cli.js" uninstall -g --prefix "$APPDATA\npm" ${PACKAGE}'
    ${Else}
      nsExec::ExecToLog /TIMEOUT=180000 '"$SYSDIR\cmd.exe" /d /c npm uninstall -g --prefix "$APPDATA\npm" ${PACKAGE}'
    ${EndIf}
    Pop $0
    ${If} ${FileExists} "$APPDATA\npm\node_modules\${FOLDER}\*.*"
      StrCpy $Stayed "$Stayed${NAME} ($APPDATA\npm)$\r$\n"
    ${Else}
      Delete "$DataDir\added-tools\${AGENT}"
    ${EndIf}
  ${EndIf}
!macroend

Section "Uninstall"
  ${IfNot} ${FileExists} "$INSTDIR\${APPEXE}"
  ${AndIfNot} ${FileExists} "$INSTDIR\core\main.mjs"
    Abort "${PRODUCTNAME} isn't in this folder."
  ${EndIf}
  Call un.CloseApp
  ${If} $AskResult <> 1
    SetErrorLevel 2
    Abort "${PRODUCTNAME} is still open. Nothing was changed."
  ${EndIf}
  SetOutPath "$TEMP"
  !insertmacro Step "Uninstalling ${PRODUCTNAME}..."
  ; Only what the installer put here. Anything else in this folder stays.
  !macro DeleteOurs LINK
    !insertmacro IsShortcutTarget "${LINK}" "$INSTDIR\${APPEXE}"
    Pop $0
    ${If} $0 = 1
      !insertmacro UnpinShortcut "${LINK}"
      Delete "${LINK}"
    ${EndIf}
  !macroend
  !insertmacro DeleteOurs "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  !insertmacro DeleteOurs "$DESKTOP\${PRODUCTNAME}.lnk"
  ${If} $WantTools = 1
    !insertmacro RemoveTool claude "Claude Code" @anthropic-ai/claude-code "@anthropic-ai\claude-code"
    !insertmacro RemoveTool codex "Codex" @openai/codex "@openai\codex"
  ${EndIf}
  !insertmacro Step "Uninstalling ${PRODUCTNAME}..."
  Call un.MoveNodeAway
  RMDir /r "$INSTDIR\core"
  RMDir /r "$INSTDIR\mcp"
  RMDir /r "$INSTDIR\brimtail-source"
  RMDir /r "$INSTDIR\models"
  Delete "$INSTDIR\${APPEXE}"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\THIRD-PARTY-LICENSES.txt"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTKEY}"
  DeleteRegKey HKCU "${APPKEY}"
  DeleteRegKey /ifempty HKCU "Software\${PUBLISHER}"
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\${BUNDLEID}"
  ; Only after you ticked the box and said yes again, and only Brimtail's own two folders.
  ${If} $WantData = 1
  ${AndIf} $DataDir == "$LOCALAPPDATA\BrimtailStudio"
    !insertmacro Step "Deleting your chats, memories and settings..."
    ; Not RMDir /r: that also empties folders a link points to, which could be your own.
    nsExec::Exec '"$SYSDIR\cmd.exe" /d /s /c "rd /s /q "$DataDir""'
    Pop $0
    nsExec::Exec '"$SYSDIR\cmd.exe" /d /s /c "rd /s /q "$LOCALAPPDATA\${BUNDLEID}""'
    Pop $0
    ${If} ${FileExists} "$DataDir\*.*"
      StrCpy $Stayed "$Stayed$DataDir$\r$\n"
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\node-old-*.exe"
  ${AndIfNot} ${Silent}
    MessageBox MB_ICONINFORMATION "The Claude or Codex app is still using one file from Brimtail. After you close those apps you can delete this folder:$\r$\n$INSTDIR"
  ${EndIf}
SectionEnd
