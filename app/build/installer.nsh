; Extra installer steps for FL Collab (included by electron-builder's NSIS template).
; Adds a "Choose what to install" page with the FL Collab app (always) and the
; Stream Out VST3 plugin (optional), copies the plugin to the shared VST3 folder,
; and removes it again on uninstall.

!include nsDialogs.nsh
!include LogicLib.nsh

!define PLUGIN_NAME "FL Collab Stream Out.vst3"
!define PLUGIN_MARKER "$INSTDIR\resources\plugin-installed.txt"

!macro customPageAfterChangeDir
  Var PluginCheckbox
  Var InstallPlugin

  Page custom ComponentsPageCreate ComponentsPageLeave

  Function ComponentsPageCreate
    ${If} $InstallPlugin == ""
      StrCpy $InstallPlugin ${BST_CHECKED}
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "Choose what to install" "FL Collab and its FL Studio plugin"
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}

    ${NSD_CreateCheckbox} 0 0 100% 12u "FL Collab app (required)"
    Pop $1
    ${NSD_Check} $1
    EnableWindow $1 0
    ${NSD_CreateLabel} 12u 13u -12u 20u "Pass projects around, version history, MP3 previews, comments, plugin check, Go Live and follow-along."
    Pop $1

    ${NSD_CreateCheckbox} 0 40u 100% 12u "Stream Out plugin for FL Studio (VST3)"
    Pop $PluginCheckbox
    ${NSD_SetState} $PluginCheckbox $InstallPlugin
    ${NSD_CreateLabel} 12u 53u -12u 30u "Put it on FL's Master track when you Go Live so friends hear exactly what FL plays. Installs to Common Files\VST3. Then click Find plugins in FL's Plugin manager."
    Pop $1

    ${NSD_CreateLabel} 0 95u 100% 30u "Optional: follow-along (friends see your tempo, position and step sequencer live) also needs loopMIDI, free from tobias-erichsen.de."
    Pop $1

    nsDialogs::Show
  FunctionEnd

  Function ComponentsPageLeave
    ${NSD_GetState} $PluginCheckbox $InstallPlugin
  FunctionEnd
!macroend

!macro customInstall
  ${If} $InstallPlugin == ${BST_CHECKED}
    ClearErrors
    CreateDirectory "$COMMONFILES64\VST3"
    RMDir /r "$COMMONFILES64\VST3\${PLUGIN_NAME}"
    CopyFiles /SILENT "$INSTDIR\resources\plugin\${PLUGIN_NAME}" "$COMMONFILES64\VST3"
    ${If} ${Errors}
    ${OrIfNot} ${FileExists} "$COMMONFILES64\VST3\${PLUGIN_NAME}\Contents\x86_64-win\${PLUGIN_NAME}"
      MessageBox MB_ICONEXCLAMATION|MB_OK "The Stream Out plugin couldn't be copied to $COMMONFILES64\VST3. If FL Studio is open, close it and run this installer again."
    ${Else}
      FileOpen $0 "${PLUGIN_MARKER}" w
      FileWrite $0 "$COMMONFILES64\VST3\${PLUGIN_NAME}"
      FileClose $0
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  ; Updates run the old uninstaller too: keep the plugin then (the new installer replaces it).
  ${IfNot} ${isUpdated}
    ${If} ${FileExists} "${PLUGIN_MARKER}"
      RMDir /r "$COMMONFILES64\VST3\${PLUGIN_NAME}"
    ${EndIf}
  ${EndIf}
!macroend
