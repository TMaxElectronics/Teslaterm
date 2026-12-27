; Added to electron-builder's Windows setup program ("nsis" > "include" in package.json)

!macro customInstall
  ; The setup program has just put a copy of itself (over 100 MB) into %LOCALAPPDATA%\teslaterm-updater for
  ; electron-updater, which Teslaterm does not use (js/main/updates/AppUpdate.ts)
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  ${StdUtils.GetParentPath} $R9 "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  RMDir "$R9"
!macroend
