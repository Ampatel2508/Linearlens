# Dev launcher for the LinearLens acoustic sidecar.
#
#   .\run.ps1
#
# Port 8100: 4000 is the NestJS API, 3000/3001 are the frontends.

$ErrorActionPreference = "Stop"

$python = Join-Path $PSScriptRoot ".venv\Scripts\python.exe"
if (-not (Test-Path $python)) {
    Write-Error "No virtualenv found at $python. See README.md for setup (py -3.10 -m venv .venv)."
}

# Keep the ~1.2 GB HuggingFace cache inside the service directory rather than in
# the user profile, so it is predictable and survives redeploys.
$env:HF_HOME = Join-Path $PSScriptRoot ".hf-cache"

# Restrict which directories the service will read audio from. Must include the
# API's AUDIO_STORAGE_DIR. Without this, any readable path would be accepted.
if (-not $env:ACOUSTIC_ALLOWED_AUDIO_ROOTS) {
    $apiRoot = Split-Path -Parent $PSScriptRoot
    $env:ACOUSTIC_ALLOWED_AUDIO_ROOTS = @(
        (Join-Path $apiRoot "tmp\audio_files"),
        (Join-Path $apiRoot "tmp\uploads")
    ) -join ";"
}

Write-Host "HF_HOME                       = $env:HF_HOME"
Write-Host "ACOUSTIC_ALLOWED_AUDIO_ROOTS  = $env:ACOUSTIC_ALLOWED_AUDIO_ROOTS"
Write-Host ""

# --workers 1 is mandatory: each worker would load its own ~1.2 GB model and they
# would contend for the single torch thread.
# No --reload: watchfiles re-imports the package on every save, which re-runs warmup
# and re-installs the import-order-sensitive compatibility patches.
& $python -m uvicorn main:app --host 127.0.0.1 --port 8100 --workers 1 --log-level info
