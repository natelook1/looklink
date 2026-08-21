#!/usr/bin/env pwsh
# deploy.ps1 - build and deploy LookLinks to a Docker Swarm manager over SSH
# Usage: .\deploy.ps1
#
# CHANGE ME: $SERVER (your SSH user@host), $REMOTE_STACK (wherever you keep
# stack files on that host), and $HEALTH_URL (your SHARE_DOMAIN). Assumes
# passwordless/keyed SSH and passwordless sudo for moving files into
# /opt and /etc/traefik on the remote host — adjust if your setup differs.
#
# Config files: this script deploys stack/looklinks.local.yml and
# traefik-dynamic/looklinks-app.local.yml if they exist (gitignored —
# your real domain/IP values live there), falling back to the tracked
# stack/looklinks.yml / traefik-dynamic/looklinks-app.yml (sanitized
# placeholder templates) otherwise. Deploying the tracked templates
# directly to a real server will point Traefik/the app at
# share.example.com/10.0.0.x and break everything — this happened once;
# always keep your real values in the .local.yml copies, never edit the
# tracked templates to put real values back in.

$SERVER      = "administrator@swarm-manager.example.com"
$REMOTE_TMP  = "/tmp/looklinks-api"
$REMOTE_STACK= "/opt/appdata/stacks/looklinks.yml"
$SERVICE     = "looklinks_looklinks-api"
$IMAGE       = "looklinks-api:latest"
$HEALTH_URL  = "https://share.example.com/health"

$StackFile   = if (Test-Path "stack/looklinks.local.yml") { "stack/looklinks.local.yml" } else { "stack/looklinks.yml" }
$TraefikFile = if (Test-Path "traefik-dynamic/looklinks-app.local.yml") { "traefik-dynamic/looklinks-app.local.yml" } else { "traefik-dynamic/looklinks-app.yml" }
Write-Host "Using stack file: $StackFile" -ForegroundColor DarkGray
Write-Host "Using Traefik file: $TraefikFile" -ForegroundColor DarkGray

Write-Host "`n[1/6] Clearing remote staging area..." -ForegroundColor Cyan
ssh $SERVER "rm -rf $REMOTE_TMP && mkdir -p $REMOTE_TMP/src"

Write-Host "[2/6] Uploading source + stack files..." -ForegroundColor Cyan
scp "backend/Dockerfile"                "${SERVER}:${REMOTE_TMP}/"
scp "backend/package.json"              "${SERVER}:${REMOTE_TMP}/"
scp "backend/tsconfig.json"             "${SERVER}:${REMOTE_TMP}/"
scp "backend/src/*.ts"                  "${SERVER}:${REMOTE_TMP}/src/"
# Trailing "/." on the source makes scp copy admin/'s *contents* into the
# already-created remote admin/ dir, not nest a second admin/ folder inside
# it (scp -r copies the source directory itself into an existing
# destination directory rather than merging/overwriting it — this silently
# left the container serving a stale index.html once before).
ssh $SERVER "mkdir -p ${REMOTE_TMP}/admin"
scp -r "backend/admin/."                "${SERVER}:${REMOTE_TMP}/admin/"
scp $StackFile                          "${SERVER}:/tmp/looklinks.yml"
ssh $SERVER "sudo mv /tmp/looklinks.yml ${REMOTE_STACK} && sudo chmod 664 ${REMOTE_STACK}"

Write-Host "[3/6] Ensuring the app's static Traefik route is in place..." -ForegroundColor Cyan
scp $TraefikFile                        "${SERVER}:/tmp/looklinks-app.yml"
ssh $SERVER "sudo mkdir -p /etc/traefik/dynamic && sudo mv /tmp/looklinks-app.yml /etc/traefik/dynamic/looklinks-app.yml"

Write-Host "[4/6] Building Docker image on server..." -ForegroundColor Cyan
ssh $SERVER "cd $REMOTE_TMP && docker build --no-cache -t ${IMAGE} . 2>&1"
if ($LASTEXITCODE -ne 0) {
    Write-Host "`nBuild failed. Aborting." -ForegroundColor Red
    exit 1
}

Write-Host "[5/6] Deploying stack (image + config)..." -ForegroundColor Cyan
ssh $SERVER "docker stack deploy -c $REMOTE_STACK looklinks 2>&1 && docker service update --force $SERVICE 2>&1"
if ($LASTEXITCODE -ne 0) {
    Write-Host "`nStack deploy failed. Aborting." -ForegroundColor Red
    exit 1
}

Write-Host "`n[6/6] Waiting for health check..." -ForegroundColor Cyan
$attempt = 0
while ($attempt -lt 20) {
    $attempt++
    try {
        $start = Get-Date
        $null = Invoke-WebRequest -Uri $HEALTH_URL -UseBasicParsing -TimeoutSec 8 -ErrorAction Stop
        $ms = [int]((Get-Date) - $start).TotalMilliseconds
        Write-Host "  Healthy after $attempt attempt(s) - ${ms}ms" -ForegroundColor Green
        break
    } catch {
        Write-Host "  [$attempt] Not ready yet..." -ForegroundColor Gray
        Start-Sleep 3
    }
}

Write-Host "`nDeploy complete.`n" -ForegroundColor Green
