$ErrorActionPreference = 'Stop'
$id = [guid]::NewGuid().ToString('N').Substring(0, 12)
$network = "avera-parent-flow-$id"
$db = "avera-parent-flow-db-$id"
$auth = "avera-parent-flow-auth-$id"
$rest = "avera-parent-flow-rest-$id"
$gateway = "avera-parent-flow-gateway-$id"
$edge = "avera-parent-flow-edge-$id"
$containers = New-Object System.Collections.Generic.List[string]
$networkCreated = $false
$previousFixtureId = $env:PARENT_FIXTURE_INTEGRATION

function Assert-NativeSuccess {
  if ($LASTEXITCODE -ne 0) { throw "A fixture command failed with exit code $LASTEXITCODE." }
}

function Wait-FixtureUrl([string]$Url, [string]$Method = 'GET') {
  for ($attempt = 0; $attempt -lt 40; $attempt++) {
    & docker exec $db curl --silent --fail --output /dev/null --request $Method $Url 2>$null
    if ($LASTEXITCODE -eq 0) { return }
    Start-Sleep -Seconds 1
  }
  foreach ($name in $containers) { & docker logs --tail 12 $name }
  throw "The isolated test service did not become ready: $Url"
}

try {
  foreach ($image in @('postgres:17.12.0.006', 'gotrue:v2.199.0', 'postgrest:v16.6', 'kong:2.8.1', 'edge-runtime:v1.80.0')) {
    & docker image inspect "public.ecr.aws/supabase/$image" --format '{{.Id}}' | Out-Null
    Assert-NativeSuccess
  }
  & docker network create --internal $network | Out-Null
  Assert-NativeSuccess
  $networkCreated = $true
  & docker run -d --pull never --name $db --network $network --network-alias parentdb `
    -e POSTGRES_PASSWORD=fictional-local-test-password public.ecr.aws/supabase/postgres:17.12.0.006 | Out-Null
  Assert-NativeSuccess
  $containers.Add($db)
  $ready = $false
  for ($attempt = 0; $attempt -lt 40; $attempt++) {
    & docker exec $db pg_isready -h 127.0.0.1 -U postgres *> $null
    if ($LASTEXITCODE -eq 0) { $ready = $true; break }
    Start-Sleep -Seconds 1
  }
  if (-not $ready) { throw 'The isolated database did not become ready.' }

  $root = Split-Path -Parent $PSScriptRoot
  $migrations = @(
    '20261210000000_parent_publication.sql',
    '20261210000001_parent_lookup.sql',
    '20261210000002_parent_sessions.sql',
    '20261210000003_parent_unpublish.sql',
    '20261211000000_parent_clear_published_sessions.sql',
    '20261211000001_parent_login_without_class_code.sql'
  )
  foreach ($migration in $migrations) {
    Get-Content -Raw (Join-Path $root "supabase\migrations\$migration") |
      & docker exec -i $db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q
    Assert-NativeSuccess
  }
  Get-Content -Raw (Join-Path $PSScriptRoot 'parent-publication.sql') |
    & docker exec -i $db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q
  Assert-NativeSuccess
  $setupSql = "CREATE ROLE parent_fixture_authenticator LOGIN NOINHERIT PASSWORD 'fictional-postgrest-password'; GRANT anon, authenticated, service_role TO parent_fixture_authenticator; ALTER USER supabase_auth_admin PASSWORD 'fictional-auth-password'; CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'select coalesce(nullif(current_setting(''request.jwt.claim.sub'', true), ''''), (nullif(current_setting(''request.jwt.claims'', true), '''')::jsonb->>''sub''))::uuid';"
  & docker exec $db psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q -c $setupSql
  Assert-NativeSuccess
  & docker run -d --pull never --name $auth --network $network --network-alias parentauth `
    -e GOTRUE_API_HOST=0.0.0.0 -e GOTRUE_API_PORT=9999 -e API_EXTERNAL_URL=http://parentauth:9999 `
    -e GOTRUE_DB_DRIVER=postgres -e GOTRUE_DB_DATABASE_URL=postgres://supabase_auth_admin:fictional-auth-password@parentdb:5432/postgres `
    -e GOTRUE_SITE_URL=http://parentauth:9999 -e GOTRUE_JWT_ADMIN_ROLES=service_role -e GOTRUE_JWT_AUD=authenticated -e GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated `
    -e GOTRUE_JWT_EXP=3600 -e GOTRUE_JWT_SECRET=fictional-jwt-secret-for-isolated-test-only-12345 `
    -e GOTRUE_EXTERNAL_EMAIL_ENABLED=true -e GOTRUE_MAILER_AUTOCONFIRM=true -e GOTRUE_DISABLE_SIGNUP=false `
    public.ecr.aws/supabase/gotrue:v2.199.0 | Out-Null
  Assert-NativeSuccess
  $containers.Add($auth)
  & docker run -d --pull never --name $rest --network $network --network-alias parentrest `
    -e PGRST_DB_URI=postgres://parent_fixture_authenticator:fictional-postgrest-password@parentdb:5432/postgres `
    -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET=fictional-jwt-secret-for-isolated-test-only-12345 `
    public.ecr.aws/supabase/postgrest:v16.6 | Out-Null
  Assert-NativeSuccess
  $containers.Add($rest)
  Wait-FixtureUrl 'http://parentauth:9999/health'
  Wait-FixtureUrl 'http://parentrest:3000/'
  $kongConfig = (Resolve-Path (Join-Path $PSScriptRoot 'fixtures\parent-kong.yml')).Path
  & docker run -d --pull never --name $gateway --network $network --network-alias parentgateway `
    --mount "type=bind,source=$kongConfig,target=/tmp/kong.yml,readonly" `
    -e KONG_DATABASE=off -e KONG_DECLARATIVE_CONFIG=/tmp/kong.yml -e KONG_PROXY_LISTEN=0.0.0.0:8000 -e KONG_ADMIN_LISTEN=off `
    public.ecr.aws/supabase/kong:2.8.1 | Out-Null
  Assert-NativeSuccess
  $containers.Add($gateway)
  Wait-FixtureUrl 'http://parentgateway:8000/auth/v1/health'
  Wait-FixtureUrl 'http://parentgateway:8000/rest/v1/'
  $jwt = & node -e "const c=require('node:crypto'),b=x=>Buffer.from(JSON.stringify(x)).toString('base64url');let a=b({alg:'HS256',typ:'JWT'})+'.'+b({role:'service_role',exp:Math.floor(Date.now()/1000)+3600});console.log(a+'.'+c.createHmac('sha256','fictional-jwt-secret-for-isolated-test-only-12345').update(a).digest('base64url'))"
  Assert-NativeSuccess
  $secret = & node -e "console.log(Buffer.alloc(32,7).toString('base64url'))"
  Assert-NativeSuccess
  $functions = (Resolve-Path (Join-Path $root 'supabase\functions')).Path
  & docker run -d --pull never --name $edge --network $network --network-alias parentedge `
    --mount "type=bind,source=$functions,target=/functions,readonly" `
    -e SUPABASE_URL=http://parentgateway:8000 -e "SUPABASE_SERVICE_ROLE_KEY=$jwt" `
    -e "PARENT_SESSION_SECRET=$secret" -e PARENT_PORTAL_ORIGIN=https://parents.example.test `
    public.ecr.aws/supabase/edge-runtime:v1.80.0 start --main-service /functions/parent-portal | Out-Null
  Assert-NativeSuccess
  $containers.Add($edge)
  Wait-FixtureUrl 'http://parentedge:9000/login' 'OPTIONS'
  $env:PARENT_FIXTURE_INTEGRATION = $id
  & node --test --test-name-pattern='fictional teacher publication reaches' (Join-Path $PSScriptRoot 'server.test.js')
  Assert-NativeSuccess
} finally {
  if ($null -eq $previousFixtureId) {
    Remove-Item Env:\PARENT_FIXTURE_INTEGRATION -ErrorAction SilentlyContinue
  } else {
    $env:PARENT_FIXTURE_INTEGRATION = $previousFixtureId
  }
  for ($index = $containers.Count - 1; $index -ge 0; $index--) {
    & docker stop $containers[$index] | Out-Null
    if ($LASTEXITCODE -eq 0) { & docker rm $containers[$index] | Out-Null }
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not remove test container $($containers[$index])." }
  }
  if ($networkCreated) {
    & docker network rm $network | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not remove test network $network." }
  }
}
