# Live presets

## CircleCI and Netlify

CircleCI publishes Blazorizer with preset management in the same release. It builds the .NET preset service only to run `--export-netlify`, which validates the initial presets and exports FF1Lib flag rules. Netlify runs the API as a function.

| Branch         | Current management shortcut                                  | Discord redirect URI                                           |
| -------------- | --------------------------------------------------------------- | -------------------------------------------------------------- |
| `master`       | [Production](https://finalfantasyrandomizer.com/manage-presets) | `https://finalfantasyrandomizer.com/api/presets/callback`      |
| `dev`          | [Beta](https://beta.finalfantasyrandomizer.com/manage-presets)  | `https://beta.finalfantasyrandomizer.com/api/presets/callback` |
| Other branches | Static preview with bundled presets                             | None                                                           |

The versioned Blazor site hosts the game and `/manage-presets`. The stable site redirects its management shortcut to the current version. It also hosts the preset function, Discord callback and private Netlify Blobs store. CircleCI still performs two Netlify publishes per release. Production and beta have independent stores and current versions.

### How releases handle presets

- Each release inherits the latest starter presets, event files and `events/current_events.json` from its environment’s live catalog. Unlisted events remain unlisted. The first versioned release imports the legacy catalog if one exists. Only an empty store is seeded from `FF1Blazorizer/wwwroot/presets`. Bundled files still provide the offline fallback.
- CircleCI checks inherited presets against the new flag definitions. **Needs repair** marks incompatible files in the manager and shows the validation error. Players cannot select them. Download the original JSON, correct the flags and upload it to the same destination and filename. The schedule retains its references, so a corrected event returns to its original position unless a maintainer has unlisted it.
- CircleCI embeds the release ID in the API URL before Blazor builds its offline manifest. For example, a game at `4-10-1.finalfantasyrandomizer.com` reads `https://finalfantasyrandomizer.com/api/presets/releases/4-10-1`. Beta uses the `beta-<short SHA>` subdomain and release ID.
- Only the current release can sign in or manage files. Sign in again after a release change. An older game reads its final published catalog, including its event schedule. Its manager shows a link to the current release. Clients that predate versioned URLs can still read the original unversioned catalog if present.
- Changes to the current release publish immediately. Open games check for updates about every five seconds. Redeploying the same release preserves its edits and history. A retired ID cannot be reused.
- After the stable deploy succeeds, CircleCI locks the outgoing catalog and takes the final copy, including edits made during deployment. It saves the outgoing release’s playable files under `archives/<release>` and activates the new release with fresh history. Only then does it remove the outgoing revision history. **Download any historical revisions you need before approving a release.**
- If activation fails after the stable deploy, keep the deployment workspace. Check which version is live before retrying `node lib/publish.mjs activate "$netlifyID" "$version"` from `FF1Blazorizer/output` with the same site ID, version and credentials. Do not delete the active catalog to recover.

### Configure each stable Netlify site once

1. Register the exact callback above in the Discord developer portal. Set the following **Functions** environment variables in the production deploy context of each stable site. Use the site’s own OAuth application credentials. Keep the secret out of CircleCI artifacts and browser configuration.
   - `Discord__ClientId`
   - `Discord__ClientSecret`
   - `Discord__GuildId` (numeric server ID)
   - `Discord__RoleIds__0` (numeric role ID, followed by `Discord__RoleIds__1` etc. for additional roles)
2. Use Node.js 22.13 or later for builds and Functions. The CircleCI `NETLIFY_AUTH_TOKEN` must have read and write access to [Netlify Blobs](https://docs.netlify.com/build/data-and-storage/netlify-blobs/) on the stable site. Keep it out of the client and deployment artifacts. Approve the deployment after the build succeeds.
3. Verify the versioned `PresetServiceUrl` in the game’s `appsettings.json` returns JSON and sign in at `/manage-presets`. Missing Discord configuration leaves the catalog read-only. Discord role verification happens only at sign-in. Role changes apply at the next sign-in. Sessions last until logout, expiry or the next game release.

The private CircleCI seed directory is `~/ff1randomizer/FF1PresetService/data/presets`. The function and seed stay outside the public web root. The `ff1-presets` store uses conditional writes to prevent concurrent uploads from overwriting each other.

## Alternative self-hosted .NET setup

The standalone .NET setup serves one catalog per instance. The release activation process above applies to Netlify. Deploy the Blazor site and **one** instance of FF1PresetService (.NET 10). The service keeps a snapshot in memory and is the only writer to its persistent directory. Subsequent preset and schedule changes go through **Manage presets** at `/manage-presets`. Static hosting alone cannot run the service.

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
       proxy_set_header X-Forwarded-Proto $scheme;
       proxy_buffering off;
       proxy_cache off;
       proxy_read_timeout 1h;
       client_max_body_size 128k;
   }
   ```

   Use this location only on the HTTPS listener. The service trusts the loopback proxy for the forwarded scheme. Never expose the storage directory as static files.

6. Check that `/api/presets` returns JSON, that an account without an allowed role cannot sign in, and that an upload updates a second open randomizer tab. Server-sent events on `/api/presets/revisions` refresh the list without reapplying flags. A connection that reopens receives the latest revision. Restart the service after changing configured role IDs, server ID or credentials.

Both services check Discord server membership and allowed roles only during sign-in. They discard the Discord access token after the check. Protected requests use the resulting server-side session, and writes also require a CSRF token. Removing a member’s last allowed role blocks their next sign-in. Existing sessions last up to two hours or until logout. Restarting the .NET service also clears its in-memory sessions.

If the service logs `No principal`, look just above it for the `DiscordMembership` message. A missing session after a restart clears the old browser cookie. If the message says the member has no allowed role, check the signed-in Discord account and the role IDs configured for that server.

If Discord rate limits the sign-in role check and specifies a wait of up to three seconds in `Retry-After`, the service retries that check once. If Discord remains unavailable, wait a moment and sign in again. Existing sessions can continue managing presets without contacting Discord.

## Publishing

- The preset’s `Name` is a required nonempty string independent of the filename. For example, `2027_Duck_Derby_Week_1.json` can contain `"Name": "Week 1"`. Uploads, restores and file renames preserve the supplied name. The event schedule still references exact filenames.
- Use a nonempty `Flags` object and an optional `Description` string. Files must be UTF-8 JSON up to 128 KiB. The server checks writable flag names, types, enum values, ranges and steps against FF1Lib. Embedded resource packs and replacement maps are excluded. The bundled `default.json` stays fixed.
- Upload event files to Events, then download, edit and upload [current_events.json](../FF1Blazorizer/wwwroot/presets/events/current_events.json). The schedule lists current groups in array order followed by weekly and monthly entries under Asyncs. Empty sections use `[]`. References are exact leaf filenames, must exist and cannot repeat. A failed upload leaves the catalog unchanged.
- Unpublishing an event removes its schedule entry and keeps its file unlisted. Rename or archive it while unlisted. To relist it, upload or restore a schedule that references it. Restore any missing files before restoring a schedule.
- Unpublishing a starter or archiving a file moves it to private history with the corresponding status. Replacing, renaming and restoring also preserve the previous content. History downloads and restores use the original filename. Restoring a renamed file leaves its new name intact. Netlify retains this history while the release is current. The standalone .NET service keeps it until the operator removes it.
- The offline fallback shows the original bundled files with a warning. Removing a live entry cannot retract previously distributed static or cached copies. Keep private material out of the Blazor bundle.
- The optional FF1R upload command uses `PresetServiceUrl` (the current game’s absolute HTTPS catalog URL, including its release ID on Netlify) and `PresetSession` (the short-lived authenticated session cookie value). Treat the session as a secret and clear it after use. The former shared upload token has no access.
