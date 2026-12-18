param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Invoke-ReferencePicker {
    $raw = & node "$PSScriptRoot\reference-picker.cjs" @args
    if (!$raw) { throw 'Run npm.cmd run build and check Node.js dependencies.' }
    $result = ($raw -join "`n") | ConvertFrom-Json
    if ($null -eq $result) { return }
    # A roster array projects .error into an array of nulls, which is truthy.
    if ($result -is [pscustomobject] -and $result.PSObject.Properties['error']) {
        throw [string]$result.error
    }
    return $result
}

$form = New-Object Windows.Forms.Form
$form.Text = 'Kindroid | Private reference manager'
$form.ClientSize = [Drawing.Size]::new(540,622)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.Font = [Drawing.Font]::new('Segoe UI',10)
function Add-PickerControl($type,$x,$y,$width,$height,$caption) {
    $control = New-Object "Windows.Forms.$type"
    $control.SetBounds($x,$y,$width,$height)
    $control.Text = $caption
    $form.Controls.Add($control)
    return $control
}
$kin = Add-PickerControl ComboBox 16 16 330 32 ''
$slot = Add-PickerControl ComboBox 356 16 168 32 ''
$kin.DropDownWidth = 600
$kin.DropDownStyle = $slot.DropDownStyle = 'DropDownList'
$slot.Items.AddRange(@('Face','Body','Secondary Angle'))
$slot.SelectedIndex = 0
$slots = @('face','body','angle')
$status = Add-PickerControl Label 16 56 508 44 ''
$preview = Add-PickerControl PictureBox 16 100 508 300 ''
$preview.SizeMode = 'Zoom'
$preview.BackColor = [Drawing.Color]::WhiteSmoke
$stored = Add-PickerControl Button 16 408 245 38 'Preview stored reference'
$revoke = Add-PickerControl Button 275 408 249 38 'Revoke generation'
$choose = Add-PickerControl Button 16 454 245 38 'Choose image...'
$save = Add-PickerControl Button 275 454 249 38 'Upload'
$note = Add-PickerControl Label 16 502 508 42 'JPEG, PNG or WebP. Single frame, up to 5 MiB and 20 MP.'
$authorize = Add-PickerControl Button 16 556 224 48 'Authorize for generation'
$bulk = Add-PickerControl Button 248 556 276 48 'Authorize completed reference sets'
$dialog = New-Object Windows.Forms.OpenFileDialog
$dialog.Filter = 'Reference images|*.jpg;*.jpeg;*.png;*.webp|All files|*.*'

function Reset-PickerImage {
    $save.Enabled = $false
    if ($preview.Image) { $preview.Image.Dispose(); $preview.Image = $null }
}
function Update-PickerState {
    Reset-PickerImage
    $stored.Enabled = $revoke.Enabled = $false
    $choose.Enabled = $false
    $authorize.Enabled = $false
    $note.Text = ''
    try {
        $script:bot = $roster[$kin.SelectedIndex].id
        $script:category = $slots[$slot.SelectedIndex]
        $state = Invoke-ReferencePicker list $bot
        $script:revision = $state.revision
        $script:exists = $state.active -contains $category
        $save.Text = if ($exists) { 'Replace reference' } else { 'Upload reference' }
        $categories = @(foreach ($index in 0..2) {
            if ($state.active -contains $slots[$index]) { $slot.Items[$index] }
        })
        $registered = if ($categories.Count) { $categories -join ', ' } else { 'None' }
        $approval = if ($state.authorized) { 'Authorized for OpenAI generation' }
                    elseif ($state.complete) { 'Not authorized. Authorize this revision for OpenAI.' }
                    else { 'Not authorized. Face and Body required. Angle optional.' }
        $status.Text = "Registered: $registered`r`nRevision $revision | $approval"
        $authorize.Enabled = $state.complete -and !$state.authorized
        $stored.Enabled = $exists
        $revoke.Enabled = $state.authorized
        $choose.Enabled = $true
    } catch { $status.Text = "Cannot load references. $($_.Exception.Message)" }
}
$revoke.Add_Click({
    if ([Windows.Forms.MessageBox]::Show($form,"Revoke generation for $($kin.Text) revision $revision?",'Revoke','YesNo','Question','Button2') -ne 'Yes') { return }
    try { [void](Invoke-ReferencePicker revoke $bot confirmed $revision) }
    catch { [void][Windows.Forms.MessageBox]::Show($form,'Revocation not confirmed. Refresh the manager.') }
    Update-PickerState
})
$stored.Add_Click({
    Reset-PickerImage
    try {
        $data = Invoke-ReferencePicker stored $bot $category $revision
        Show-PickerPreview $data
        $note.Text = 'Stored reference'
    } catch { $note.Text = $_.Exception.Message }
})
$choose.Add_Click({
    if ($dialog.ShowDialog($form) -ne 'OK') { return }
    Reset-PickerImage
    try {
        $data = Invoke-ReferencePicker preview $bot $category $revision $dialog.FileName
        Show-PickerPreview $data
        $script:hash = $data.hash
        $script:path = $dialog.FileName
        $note.Text = $dialog.SafeFileName
        $save.Enabled = $true
    } catch { $note.Text = $_.Exception.Message }
})
function Show-PickerPreview($data) {
        $stream = [IO.MemoryStream]::new([Convert]::FromBase64String($data.jpeg))
        try {
            $image = [Drawing.Image]::FromStream($stream)
            try { $preview.Image = [Drawing.Bitmap]::new($image) } finally { $image.Dispose() }
        } finally { $stream.Dispose() }
}
$save.Add_Click({
    $action = if ($exists) { 'replace' } else { 'upload' }
    $prompt = "Confirm private storage: $action $($slot.Text) for $($kin.Text)?`r`nThe updated set will require fresh OpenAI authorization."
    if ([Windows.Forms.MessageBox]::Show($form,$prompt,'Confirm private storage','YesNo','Question','Button2') -ne 'Yes') { return }
    $save.Enabled = $false
    try {
        $result = Invoke-ReferencePicker $action $bot $category $revision $path $hash
        $message = "Saved $($slot.Text) reference. Revision $($result.revision)."
    } catch { $message = "Upload not confirmed. $($_.Exception.Message)" }
    Update-PickerState
    [void][Windows.Forms.MessageBox]::Show($form,$message,'Private references')
})
function Confirm-GenerationSets($sets) {
    if (!$sets.Count) {
        [void][Windows.Forms.MessageBox]::Show($form,'No completed sets need authorization.','OpenAI authorization')
        return
    }
    $lines = foreach ($item in $sets) {
        $entry = $roster | Where-Object { $_.id -eq $item.id }
        if (!$entry) { throw 'Roster changed. Restart the manager.' }
        "$($entry.label) - revision $($item.revision)"
    }
    $prompt = "Authorize transfer of Face, Body and any stored Secondary Angle to OpenAI for requested images?`r`nNo image will be generated now.`r`n`r`n" + ($lines -join "`r`n")
    if ([Windows.Forms.MessageBox]::Show($form,$prompt,'Confirm OpenAI authorization','YesNo','Question','Button2') -ne 'Yes') { return }
    $pairs = ($sets | ForEach-Object { "$($_.id):$($_.revision)" }) -join ','
    try {
        $result = Invoke-ReferencePicker authorize $pairs confirmed
        $message = "Authorized $($result.approved) reference set(s) for generation."
    } catch { $message = $_.Exception.Message }
    Update-PickerState
    [void][Windows.Forms.MessageBox]::Show($form,$message,'OpenAI authorization')
}
$authorize.Add_Click({
    Confirm-GenerationSets @([pscustomobject]@{id=$bot;revision=$revision})
})
$bulk.Add_Click({
    try {
        $pending = @(Invoke-ReferencePicker pending)
        Confirm-GenerationSets $pending
    } catch { [void][Windows.Forms.MessageBox]::Show($form,$_.Exception.Message,'OpenAI authorization') }
})
try {
    $roster = @(Invoke-ReferencePicker roster)
    if (!$roster.Count) { throw 'No verified Kin accounts found.' }
    if ($CheckOnly) {
        [void](Invoke-ReferencePicker list $roster[0].id)
        Write-Host "Private registry connected. Available profiles: $($roster.Count)"
        return
    }
    foreach ($entry in $roster) { [void]$kin.Items.Add($entry.label) }
    $kin.SelectedIndex = 0
    $kin.Add_SelectedIndexChanged({ Update-PickerState })
    $slot.Add_SelectedIndexChanged({ Update-PickerState })
    Update-PickerState
    [void]$form.ShowDialog()
} finally { Reset-PickerImage; $dialog.Dispose(); $form.Dispose() }
