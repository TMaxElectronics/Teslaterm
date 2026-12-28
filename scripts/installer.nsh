; Added to electron-builder's Windows setup program ("nsis" > "include" in package.json)

; Pages of the installer: welcome, folder, progress, finish (with "Run Teslaterm"). An update started by Teslaterm
; ("--updated --force-run", js/main/updates/AppUpdate.ts) only shows the progress and starts Teslaterm again.
; Pages of the uninstaller: confirm, progress, finish.

!macro customWelcomePage
  !insertmacro skipPageIfUpdated
  !insertmacro MUI_PAGE_WELCOME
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
  ; electron-builder has a (skipped) page after this one, so NSIS would write "Next" on the button and in the text
  Function un.ttConfirmShow
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^UninstallBtn)"
    FindWindow $0 "#32770" "" $HWNDPARENT
    GetDlgItem $0 $0 1006
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^ClickUninstall)"
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ttConfirmShow
  !insertmacro MUI_UNPAGE_CONFIRM
!macroend

!macro customInstall
  ; The setup program has just put a copy of itself (over 100 MB) into %LOCALAPPDATA%\teslaterm-updater for
  ; electron-updater, which Teslaterm does not use (js/main/updates/AppUpdate.ts)
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  ${StdUtils.GetParentPath} $R9 "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$R9"
!macroend
