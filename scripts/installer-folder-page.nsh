; Included by customWelcomePage (installer.nsh), after electron-builder's macros and before its folder page: the only
; place from which that page can get functions of its own. electron-builder uses this macro right before the page (and
; nowhere after it), so its replacement does the same as before and adds the "Erase" tick box.
!macroundef skipPageIfUpdated
!macro skipPageIfUpdated
  Function ttFolderPre
    ${If} ${isUpdated}
      Abort
    ${EndIf}
  FunctionEnd

  Function ttFolderShow
    Push "Erase all Teslaterm settings (saved coils, favourites, everything else) and start fresh."
    Call ttAddEraseBox
    ${If} $ttEraseBox != 0
      ; The folder and the space it needs move up a little, the tick box goes below them
      !insertmacro ttMoveUp 1019
      !insertmacro ttMoveUp 1001
      !insertmacro ttMoveUp 1020
      !insertmacro ttMoveUp 1023
      !insertmacro ttMoveUp 1024
      ; (the text above them reaches down to where they were: as much shorter. $R5: how far they moved)
      GetDlgItem $R1 $R0 1006
      System::Call '*(i, i, i, i) p.R2'
      System::Call 'user32::GetClientRect(p R1, p R2)'
      System::Call '*$R2(i, i, i.R3, i.R4)'
      System::Free $R2
      IntOp $R4 $R4 - $R5
      System::Call 'user32::SetWindowPos(p R1, p 0, i 0, i 0, i R3, i R4, i 0x16)'
      System::Call 'user32::RedrawWindow(p R0, p 0, p 0, i 0x85)'
    ${EndIf}
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_PRE ttFolderPre
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW ttFolderShow
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE ttReadEraseBox
!macroend
