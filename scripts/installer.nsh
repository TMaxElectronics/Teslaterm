; Added to electron-builder's Windows setup program ("nsis" > "include" in package.json)

; Pages of the installer: welcome, folder, progress, finish (with "Run Teslaterm"). An update started by Teslaterm
; ("--updated --force-run", js/main/updates/AppUpdate.ts) only shows the progress and starts Teslaterm again.
; Pages of the uninstaller: confirm, progress, finish.
;
; "Erase all Teslaterm settings": a tick box on the folder page and on the uninstaller's confirm page, off by default,
; for the case that broken settings keep Teslaterm from starting. Only what the user ticks there counts: silent runs
; and updates never show these pages, and are checked once more before anything is erased.

; The user's data folder of an installed Teslaterm: Electron takes the same roaming folder of Windows and the "name"
; of package.json (js/main/AppName.ts)
!define TT_DATA_FOLDER "$APPDATA\${APP_PACKAGE_NAME}"
; Kept: copies of the settings of real UD3s, from before firmware updates (FirmwareUpdater.ts). Nothing reads them
; when Teslaterm starts, and they can't be made again
!define TT_KEPT_FOLDER "settings-backups"

; Moves a control of the page up. Changes $R0 to $R5
!macro ttMoveUp ID
  FindWindow $R0 "#32770" "" $HWNDPARENT
  GetDlgItem $R1 $R0 ${ID}
  System::Call '*(i 0, i 0, i 0, i 28) p.R2'
  System::Call 'user32::MapDialogRect(p R0, p R2)'
  System::Call '*$R2(i, i, i, i.R5)'
  System::Call 'user32::GetWindowRect(p R1, p R2)'
  System::Call 'user32::MapWindowPoints(p 0, p R0, p R2, i 2)'
  System::Call '*$R2(i.R3, i.R4, i, i)'
  System::Free $R2
  IntOp $R4 $R4 - $R5
  System::Call 'user32::SetWindowPos(p R1, p 0, i R3, i R4, i 0, i 0, i 0x15)'
!macroend

; UN: "" in the installer, "un." in the uninstaller
!macro ttEraseFunctions UN
  Var ttEraseBox
  Var ttErase

  ; Adds the tick box, not ticked (text on the stack) at the bottom of the page, if there are settings at all
  Function ${UN}ttAddEraseBox
    Pop $R6
    StrCpy $ttEraseBox 0
    ${IfNot} ${FileExists} "${TT_DATA_FOLDER}\*.*"
      StrCpy $ttErase ""
      Return
    ${EndIf}
    FindWindow $R0 "#32770" "" $HWNDPARENT
    System::Call '*(i 0, i 0, i 0, i 18) p.R2'
    System::Call 'user32::MapDialogRect(p R0, p R2)'
    System::Call '*$R2(i, i, i, i.R3)'
    System::Call 'user32::GetClientRect(p R0, p R2)'
    System::Call '*$R2(i, i, i.R4, i.R5)'
    System::Free $R2
    IntOp $R5 $R5 - $R3
    ; A child of the page that wraps its text, can be reached with Tab and ticks itself
    System::Call 'user32::CreateWindowEx(i 0, t "BUTTON", t R6, i 0x50012003, i 0, i R5, i R4, i R3, p R0, p 1250, p 0, p 0) p.R1'
    StrCpy $ttEraseBox $R1
    SendMessage $HWNDPARENT ${WM_GETFONT} 0 0 $R2
    SendMessage $ttEraseBox ${WM_SETFONT} $R2 1
  FunctionEnd

  Function ${UN}ttReadEraseBox
    ${If} $ttEraseBox != 0
      SendMessage $ttEraseBox ${BM_GETCHECK} 0 0 $ttErase
    ${EndIf}
  FunctionEnd

  ; Deletes the file or folder on the stack. Links to other folders are removed, never followed (RMDir /r would)
  Function ${UN}ttDelete
    Exch $R0
    Push $R1
    Push $R2
    System::Call 'kernel32::GetFileAttributes(t R0) i.R1'
    ${If} $R1 != -1
      IntOp $R2 $R1 & 0x10
      ${If} $R2 = 0
        SetFileAttributes $R0 NORMAL
        Delete $R0
      ${Else}
        IntOp $R2 $R1 & 0x400
        ${If} $R2 = 0
          FindFirst $R1 $R2 "$R0\*.*"
          ${DoWhile} $R2 != ""
            ${If} $R2 != "."
            ${AndIf} $R2 != ".."
              Push "$R0\$R2"
              Call ${UN}ttDelete
            ${EndIf}
            FindNext $R1 $R2
          ${Loop}
          FindClose $R1
        ${EndIf}
        RMDir $R0
      ${EndIf}
    ${EndIf}
    Pop $R2
    Pop $R1
    Pop $R0
  FunctionEnd

  Function ${UN}ttEraseSettings
    ${If} $ttErase != "1"
    ${OrIf} ${Silent}
    ${OrIf} ${isUpdated}
    ${OrIf} $APPDATA == ""
      Return
    ${EndIf}
    System::Call 'kernel32::GetFileAttributes(t "${TT_DATA_FOLDER}") i.R1'
    ${If} $R1 = -1
      Return
    ${EndIf}
    IntOp $R2 $R1 & 0x400
    ${If} $R2 <> 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "The settings were not erased, because their folder is a link to another one:$\r$\n${TT_DATA_FOLDER}"
      Return
    ${EndIf}

    ; A running Teslaterm holds this file (only one may use the folder). The installed one was closed before, but one
    ; from another folder uses the same settings: nothing is erased while it runs
    ${Do}
      Delete "${TT_DATA_FOLDER}\lockfile"
      ${IfNot} ${FileExists} "${TT_DATA_FOLDER}\lockfile"
        ${ExitDo}
      ${EndIf}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Teslaterm is still running: close it to erase its settings, or cancel to keep them." IDRETRY +2
      Return
    ${Loop}

    DetailPrint "Erasing the settings"
    StrCpy $R3 ""
    FindFirst $R1 $R2 "${TT_DATA_FOLDER}\*.*"
    ${DoWhile} $R2 != ""
      ${If} $R2 != "."
      ${AndIf} $R2 != ".."
      ${AndIf} $R2 != "${TT_KEPT_FOLDER}"
        Push "${TT_DATA_FOLDER}\$R2"
        Call ${UN}ttDelete
        ${If} ${FileExists} "${TT_DATA_FOLDER}\$R2"
          StrCpy $R3 "$R2"
        ${EndIf}
      ${EndIf}
      FindNext $R1 $R2
    ${Loop}
    FindClose $R1
    ; (only if nothing was kept)
    RMDir "${TT_DATA_FOLDER}"
    ${If} $R3 != ""
      MessageBox MB_OK|MB_ICONEXCLAMATION "Some settings could not be erased, another program uses them:$\r$\n${TT_DATA_FOLDER}\$R3"
    ${EndIf}
  FunctionEnd
!macroend

!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !insertmacro MUI_PAGE_WELCOME
  !insertmacro ttEraseFunctions ""
  !include "${PROJECT_DIR}\scripts\installer-folder-page.nsh"
!macroend

; Always for the current user: no page with "for all users", which would need administrator rights
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

; The uninstaller deletes the whole install folder. So a folder that already holds other files is never used itself:
; Teslaterm then goes into a "teslaterm" folder inside it. (electron-builder's own check, replaced here, is content
; with any path that contains "teslaterm".)
!macro customPageAfterChangeDir
  Function ttHoldsOtherFiles
    StrCpy $R0 "0"
    ${If} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
      Return
    ${EndIf}
    FindFirst $R1 $R2 "$INSTDIR\*.*"
    ${DoWhile} $R2 != ""
      ${If} $R2 != "."
      ${AndIf} $R2 != ".."
        StrCpy $R0 "1"
        ${ExitDo}
      ${EndIf}
      FindNext $R1 $R2
    ${Loop}
    FindClose $R1
  FunctionEnd

  Function ttInstFilesPre
    Call instFilesPre
    Call ttHoldsOtherFiles
    ${DoWhile} $R0 == "1"
      StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
      Call ttHoldsOtherFiles
    ${Loop}
  FunctionEnd

  !undef MUI_PAGE_CUSTOMFUNCTION_PRE
  !define MUI_PAGE_CUSTOMFUNCTION_PRE ttInstFilesPre
!macroend

!macro customFinishPage
  Function StartApp
    ${If} ${isUpdated}
      StrCpy $1 "--updated"
    ${Else}
      StrCpy $1 ""
    ${EndIf}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd

  Function ttFinishPre
    ${If} ${isUpdated}
      ${If} ${isForceRun}
        HideWindow
        Call StartApp
      ${EndIf}
      Abort
    ${EndIf}
  FunctionEnd

  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !define MUI_PAGE_CUSTOMFUNCTION_PRE ttFinishPre
  !insertmacro MUI_PAGE_FINISH
!macroend

!macro customUnWelcomePage
  !insertmacro ttEraseFunctions "un."

  ; electron-builder has a (skipped) page after this one, so NSIS would write "Next" on the button and in the text
  Function un.ttConfirmShow
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^UninstallBtn)"
    FindWindow $0 "#32770" "" $HWNDPARENT
    GetDlgItem $0 $0 1006
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^ClickUninstall)"
    Push "Also erase all Teslaterm settings (saved coils, favourites, everything else)."
    Call un.ttAddEraseBox
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ttConfirmShow
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.ttReadEraseBox
  !insertmacro MUI_UNPAGE_CONFIRM
!macroend

!macro customInstall
  ; The setup program has just put a copy of itself (over 100 MB) into %LOCALAPPDATA%\teslaterm-updater for
  ; electron-updater, which Teslaterm does not use (js/main/updates/AppUpdate.ts)
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  ${StdUtils.GetParentPath} $R9 "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$R9"
  ; At the very end: nothing is erased if the installation fails. Teslaterm was closed before
  Call ttEraseSettings
!macroend

!macro customUnInstall
  ; Teslaterm was closed before; the program's files follow
  Call un.ttEraseSettings
!macroend
