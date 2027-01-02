# Live presets

## CircleCI and Netlify

The approved CircleCI workflow builds the Blazor site, runs the .NET service tests, publishes the service and uses its `--export-netlify` command to validate the initial presets and export FF1Lib flag rules. It also tests a Node.js [Netlify Function](https://docs.netlify.com/build/functions/overview/) against a local [Netlify Blobs](https://docs.netlify.com/build/data-and-storage/netlify-blobs/) server. The two API implementations share the integration tests in `contract.mjs`.

| Branch         | Preset API and management site                                  | Discord redirect URI                                           |
| -------------- | --------------------------------------------------------------- | -------------------------------------------------------------- |
| `master`       | [Production](https://finalfantasyrandomizer.com/manage-presets) | `https://finalfantasyrandomizer.com/api/presets/callback`      |
| `dev`          | [Beta](https://beta.finalfantasyrandomizer.com/manage-presets)  | `https://beta.finalfantasyrandomizer.com/api/presets/callback` |
| Other branches | Static preview with bundled presets                             | None                                                           |

The management UI and API deploy together to the stable Netlify site for each environment. The versioned builds read the public catalog from the corresponding `presetOrigin` in [the branch config](../.circleci/configs/config.json). CircleCI sets `GameSiteUrl` so the manager’s navigation links open the corresponding versioned site. Only the stable deploy includes the function. Production and beta use independent stores.

### Configure each stable Netlify site once

1. Register the exact callback above in the Discord developer portal. Set the following **Functions** environment variables in the production deploy context of each stable site. Use the site’s own OAuth application credentials. Keep the secret out of CircleCI artifacts and browser configuration.
   - `Discord__ClientId`
   - `Discord__ClientSecret`
   - `Discord__GuildId` (numeric server ID)
   - `Discord__RoleIds__0` (numeric role ID, followed by `Discord__RoleIds__1` etc. for additional roles)
2. Use Node.js 22.13 or later for builds and Functions. Keep the existing Netlify deployment credentials in CircleCI. Approve the deployment after the build succeeds.
3. Verify `/api/presets` returns JSON and sign in at `/manage-presets`. Missing Discord configuration leaves the catalog read-only. Discord role verification happens only at sign-in. Role changes apply at the next sign-in. Existing sessions remain valid until logout or expiry.

The private CircleCI seed directory is `~/ff1randomizer/FF1PresetService/data/presets`. The build copies the published preset JSON there and excludes history from the seed. The function initializes the site's `ff1-presets` Blobs store only when the catalog is absent. Subsequent deploys preserve edits. A conditional write rejects conflicting edits. The next catalog read sees a successful change immediately. Open tabs check the revision about every five seconds. Sealed sessions are stored separately, require the HttpOnly cookie and expire after two hours. Keep backups of catalog and history blobs. Do not delete the catalog as part of a deploy.

## Local .NET startup

From the repository root, seed the private data directory **once**. Skip this step if the directory already contains your live catalog. The .NET service logs and skips presets that are missing a `Name` string at startup. It leaves those files on disk. The loaded schedule omits unavailable events and any groups left empty. Upload a corrected preset under the same filename or fix the file on disk and restart.

```sh
mkdir -p "$HOME/ff1randomizer/FF1PresetService/data"
mkdir -m 700 "$HOME/ff1randomizer/FF1PresetService/data/presets" &&
    cp -R FF1Blazorizer/wwwroot/presets/. "$HOME/ff1randomizer/FF1PresetService/data/presets/"
```

From the repository root, publish the Blazor site and start the service on loopback.

```sh
(cd FF1Blazorizer && dotnet publish -c Debug -o output) &&
    cd FF1PresetService &&
    dotnet publish -c Debug -o output &&
    dotnet output/FF1PresetService.dll --urls http://127.0.0.1:5080
```

Open [Manage presets](http://localhost:5080/manage-presets). Register exactly `http://localhost:5080/api/presets/callback` as a Discord redirect URI and configure the Discord settings below. Keep using `localhost` in the browser so the callback and cookies use the same host. The service accepts plain HTTP management requests only from direct loopback connections with a matching local host and port. Other hosts require HTTPS.

The service reads the management UI from the sibling `FF1Blazorizer/output/wwwroot` folder. If you publish elsewhere, set `BlazorWebRoot` to the absolute path of the public Blazor `wwwroot` directory. Keep the server configuration, secrets and writable presets outside it.

Run the [game site on port 8000](../README.md#developing-on-linux) alongside the service. The management page, sign-in, callback, downloads and edits stay on port 5080. Links from management to Randomize, About and What's New open the game site on port 8000, including in new tabs. The local service redirects old game links on port 5080 to port 8000 with their query strings intact. A 401 from `/api/presets/session` is expected before sign-in. Missing Discord settings leave the catalog read-only.

## Alternative self-hosted .NET setup

Deploy the Blazor site and **one** instance of FF1PresetService (.NET 10). The service keeps a snapshot in memory and is the only writer to its persistent directory. Subsequent preset and schedule changes go through **Manage presets** at `/manage-presets`. Static hosting alone cannot run the service.

1. Create a private persistent directory owned by the service account, outside the web root and release directories. Seed it once from `FF1Blazorizer/wwwroot/presets`. Include the top-level JSON files, `events/` and `events/current_events.json`. Do not overwrite this directory on later builds. Restrict write access to the service account. Back up the entire directory including the private `.history` folders. Keep the service's ASP.NET Core Data Protection keys private and persistent too.
2. Create a [Discord OAuth2 application](https://docs.discord.com/developers/topics/oauth2) and register the exact redirect URI `https://YOUR-SITE/api/presets/callback`. The service requests `identify` and [`guilds.members.read`](https://docs.discord.com/developers/resources/user#get-current-user-guild-member). Only members of the configured server who hold **at least one** allowed role can sign in. Use numeric IDs, not names. The service rejects the server-wide `@everyone` role.
3. Supply these environment variables to the **service**. Keep secrets out of the repository and Blazor configuration.

| Variable                | Value                                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `PresetDirectory`       | Optional absolute path of the private persistent directory. Defaults to `$HOME/ff1randomizer/FF1PresetService/data/presets` |
| `Discord__ClientId`     | Discord application ID                                                                                                      |
| `Discord__ClientSecret` | Discord OAuth secret from the deployment secret store                                                                       |
| `Discord__GuildId`      | Numeric ID of the Discord server that owns the roles                                                                        |
| `Discord__RoleIds__0`   | Numeric ID of the first permitted Discord role                                                                              |
| `Discord__RoleIds__1`   | Optional second role ID. Continue with consecutive indices for more roles.                                                  |
| `AllowedHosts`          | Public host name of the management site                                                                                     |

The service also reads `appsettings.json` beside `FF1PresetService.dll` regardless of the working directory. To persist the role settings locally, use this structure with your own numeric IDs. Environment variables override the corresponding keys. Keep the OAuth secret in the deployment secret store.

```json
{
  "Discord": {
    "GuildId": "YOUR_SERVER_ID",
    "RoleIds": ["YOUR_ROLE_ID"]
  }
}
```

4. Publish and run the service. For example, from the repository root with the variables already set, use

   ```sh
   dotnet publish FF1PresetService/FF1PresetService.csproj -c Release -o /opt/ff1-presets
   dotnet /opt/ff1-presets/FF1PresetService.dll --urls http://127.0.0.1:5080
   ```

5. Serve Blazor over HTTPS. Route `/api/presets` and every subpath to the service **before** the site's catch-all rewrite. Keep the original path, query and host. Allow the SPA fallback to handle `/manage-presets`. The default client setting in `FF1Blazorizer/wwwroot/appsettings.json` is `/api/presets`. With a local TLS-terminating nginx proxy, the API location can be configured as follows.

   ```nginx
   location /api/presets {
       proxy_pass http://127.0.0.1:5080;
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-Proto https;
       proxy_buffering off;
       proxy_cache off;
       proxy_read_timeout 1h;
       client_max_body_size 128k;
   }
   ```

   Use this location only on the HTTPS listener. The service trusts the loopback proxy for the forwarded scheme. Never expose the storage directory as static files. Never deploy FF1PresetService.Tests, which simulates Discord locally.

6. Check that `/api/presets` returns JSON, that an account without an allowed role cannot sign in, and that an upload updates a second open randomizer tab. Server-sent events on `/api/presets/revisions` refresh the list without reapplying flags. A connection that reopens receives the latest revision. Restart the service after changing configured role IDs, server ID or credentials.

Both services check Discord server membership and allowed roles only during sign-in. They discard the Discord access token after the check. Protected requests use the resulting server-side session, and writes also require a CSRF token. Removing a member’s last allowed role blocks their next sign-in. Existing sessions last up to two hours or until logout. Restarting the .NET service also clears its in-memory sessions.

If the service logs `No principal`, look just above it for the `DiscordMembership` message. A missing session after a restart clears the old browser cookie. Sign in again at [Manage presets](http://localhost:5080/manage-presets) for local development. If the message says the member has no allowed role, check the signed-in Discord account and the role IDs configured for that server.

If Discord rate limits the sign-in role check and specifies a wait of up to three seconds in `Retry-After`, the service retries that check once. If Discord remains unavailable, wait a moment and sign in again. Existing sessions can continue managing presets without contacting Discord.

## Publishing

- The preset’s `Name` is a required nonempty string independent of the filename. For example, `2027_Duck_Derby_Week_1.json` can contain `"Name": "Week 1"`. Uploads, restores and file renames preserve the supplied name. The event schedule still references exact filenames.
- Use a nonempty `Flags` object and an optional `Description` string. Files must be UTF-8 JSON up to 128 KiB. The server checks writable flag names, types, enum values, ranges and steps against FF1Lib. Embedded resource packs and replacement maps are excluded. The bundled `default.json` stays fixed.
- Upload event files to Events, then download, edit and upload [current_events.json](../FF1Blazorizer/wwwroot/presets/events/current_events.json). The schedule lists current groups in array order followed by weekly and monthly entries under Asyncs. Empty sections use `[]`. References are exact leaf filenames, must exist and cannot repeat. A failed upload leaves the catalog unchanged.
- Unpublishing an event removes its schedule entry and keeps its file unlisted. Rename or archive it while unlisted. To relist it, upload or restore a schedule that references it. Restore any missing files before restoring a schedule.
- Unpublishing a starter or archiving a file moves it to private history with the corresponding status. Replacing, renaming and restoring also preserve the previous content. History downloads and restores use the original filename. Restoring a renamed file leaves its new name intact. History is retained until the operator removes it, so monitor disk usage.
- The offline fallback shows the original bundled files with a warning. Removing a live entry cannot retract previously distributed static or cached copies. Keep private material out of the Blazor bundle.
- The optional FF1R upload command uses `PresetServiceUrl` (absolute HTTPS catalog URL) and `PresetSession` (the short-lived authenticated session cookie value). Treat the session as a secret and clear it after use. The former shared upload token has no access.

## Integration tests

Run from the repository root with .NET 10 and Node.js 22.13 or later. The tests use a temporary copy of the bundled presets and a loopback host with simulated Discord responses.

```sh
dotnet build FF1PresetService.Tests
node --test FF1PresetService/test.mjs
```

To exercise the Netlify implementation as well, run the build script in a clean disposable checkout. It stamps version and branding into tracked source files.

```sh
CIRCLE_BRANCH=dev CIRCLE_SHA1="$(git rev-parse HEAD)" .circleci/build.sh
```
