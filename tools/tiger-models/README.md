# Tiger Team model services

Set `MODEL_SSH_HOST` to the private relay host. It sends Tiger Team model calls to the Cloudflare `/ai/run` REST API through the
AI Gateway `default`. The model IDs do not change. It needs Node.js 20.3 or newer and no packages.

The relay listens on `127.0.0.1:8319`. CLIProxyAPI uses `127.0.0.1:8317`.

## Request

`POST /ai/run` with `content-type: application/json` and exactly these fields:

```json
{ "model": "typesafe/jev", "input": {}, "feature": "agent-eval-judge", "skipCache": true }
```

`MODELS` in [relay.mjs](relay.mjs) is the list of permitted models. A successful response is the Cloudflare `result` value.
An error response is `{ "error": "<code>" }`.

| Status | Code |
| --- | --- |
| 400 | `invalid_request` |
| 404 | `not_found` |
| 413 | `request_too_large` |
| 415 | `unsupported_media_type` |
| 429 | `upstream_rate_limited` |
| 502 | `upstream_failed` |
| 503 | `relay_busy` |
| 504 | `upstream_timeout` |

The relay permits 64 connections and 16 active requests. A request can have 14 MiB. A response can have 4 MiB. An upstream call stops after 120 seconds, or when the caller leaves.
The relay does not retry, does not follow redirects, turns AI Gateway logs off and writes no request data.
Streaming (`input.stream`) is refused.

## Access

The relay does not check who calls it. Each process on the host can spend account credit through it.
Do not make the port public. Put an authenticated private path in front of it before a remote caller uses it.

## Workers AI setup

1. In Cloudflare, make an API token with only the **Individual AI Gateway Run** permission for the gateway `default`.
2. Copy `relay.mjs` and `server.mjs` to `/opt/tiger-models/`. Install the verified Node.js binary as `/opt/tiger-models/node`.
3. Make the directory `/etc/tiger-models/` with owner `root` and mode `0700`. Use `systemd-creds encrypt` on the private host
   to create the encrypted credential `cloudflare-token` there with mode `0600`. Keep the token out of commands and source control.
4. Set `CLOUDFLARE_ACCOUNT_ID` in `/etc/tiger-models/account.env` to the 32-character account ID.
   Copy `tiger-models.service` to `/etc/systemd/system/`.
5. Run `sudo systemctl daemon-reload`, then `sudo systemctl enable --now tiger-models`.
6. Check the listener. This request calls no model and must give 404:
   `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8319/`

To remove the relay, run `sudo systemctl disable --now tiger-models`. Delete the copied files and revoke the token.

## Test

Run the tests in the project Nix shell. The relay tests require Node.js 22 or later.

```sh
node --test tools/tiger-models/relay.test.mjs
```

The tests use a local synthetic upstream. They do not prove that the token or a live model works.

## Private Claude proxy

Use a dedicated VM. Keep both ports off the web proxy. Use the same verified Linux x86-64
programs as the source host. Verify each file with `sha256sum` before installation.

| Program in `/usr/local/bin` | Version | SHA-256 |
| --- | --- | --- |
| `cli-proxy-api` | 8.1.18 | `7dd39a1d4989deeae263a70e18351f011394fe6fe8f9f283857d540ca9edbecc` |
| `cloudflared` | 2026.10.0 | `d33ff2d14475178d2012c2c56beba87389ac5ded27649519f198a7d3134a99db` |

1. Create the system user `tiger-cliproxy` with home directory `/var/lib/tiger-cliproxy`.
   Set the directory mode to `0700` and make this user the owner.
2. Install [cliproxy.yaml](cliproxy.yaml) in `/etc/tiger-team/`. Give the service user read access.
   Install [tiger-cliproxy.service](tiger-cliproxy.service) in `/etc/systemd/system/`.
3. Sign in to Claude from an operator terminal. Use the account for Tiger Team.
   Keep personal and work authentication files on their original hosts.

```sh
ssh -t -o ExitOnForwardFailure=yes -L 127.0.0.1:54545:127.0.0.1:54545 "$MODEL_SSH_HOST" \
  'sudo -Hu tiger-cliproxy /usr/local/bin/cli-proxy-api -config /etc/tiger-team/cliproxy.yaml -claude-login -no-browser'
```

4. On the private host, run `sudo systemctl daemon-reload` and `sudo systemctl enable --now tiger-cliproxy`.
   Check that `GET /v1/models` on port 8317 lists Sonnet 5.6 and Opus 5.6. Test each with a synthetic chat request.

## Private tunnel and rollback

1. Create a separate Cloudflare Tunnel for the private host with no public hostname.
   Use `systemd-creds encrypt` on the private host to supply the encrypted credential `tunnel-token` at `/etc/tiger-models/tunnel-token` with owner `root` and mode `0600`.
   Install [tiger-model-tunnel.service](tiger-model-tunnel.service) in `/etc/systemd/system/`.
   Run `sudo systemctl daemon-reload` and `sudo systemctl enable --now tiger-model-tunnel`.
2. Test both ports through private HTTP VPC services on this tunnel. Use `127.0.0.1` for the origin.
   Check response shapes for all six relay models. Check that no prompt or response is in the gateway logs.
   Check the four-second limit for hint and route calls. Test streaming through the Claude proxy.
3. Remove the temporary VPC service for port 8317 to free the port. Keep the service for port 8319.
   Record the current tunnel ID of the private Pi VPC service. Change only its tunnel target to the private host.
   Keep port 8317 and the service ID. Check the Pi Worker. Keep its direct Workers AI fallback available during an outage.
4. Set the production deployment variable `TIGER_TEAM_AI_RELAY_SERVICE_ID` to the VPC service ID for port 8319.
   Deploy through the normal release process. Check the bot binding and a synthetic request.
   Leave web search on the native binding.
5. To roll back, restore the original tunnel target. Clear the variable and deploy again.
   Check both original routes before you stop the services on the private host. Keep the shared proxy on the source host.
