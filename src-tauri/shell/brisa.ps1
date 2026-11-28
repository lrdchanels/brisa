# Brisa: runs when PowerShell opens (after your profile). Wraps your prompt so that, at every prompt,
# the shell tells Brisa which folder it is in (OSC 7 sequence). It does not change what you see.
$global:__brisaPrompt = $function:prompt
function global:prompt {
  $loc = $executionContext.SessionState.Path.CurrentLocation
  if ($loc.Provider.Name -eq 'FileSystem') {
    [Console]::Write([char]27 + ']7;file://localhost/' + ($loc.ProviderPath -replace '\\', '/') + [char]7)
  }
  if ($global:__brisaPrompt) { & $global:__brisaPrompt } else { "PS $($loc)> " }
}
