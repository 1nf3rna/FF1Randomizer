using System.Net.Http.Headers;
using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authentication.OAuth;
using Microsoft.Extensions.Caching.Memory;

sealed class DiscordMembership(string guildId, HashSet<string> allowedRoles)
{
    const string SessionKey = "discord-session";
    public const string Unavailable = "discord-unavailable";

    public static DiscordMembership? FromConfiguration(IConfiguration config)
    {
        var guild = config["Discord:GuildId"];
        var roles = config.GetSection("Discord:RoleIds").Get<string[]>() ?? [];
        if (!ValidId(guild) || roles.Length == 0 || roles.Any(id => !ValidId(id) || id == guild))
            return null;
        return new(guild!, roles.ToHashSet(StringComparer.Ordinal));
    }

    static bool ValidId(string? id) => id is { Length: > 0 and <= 20 } &&
        id[0] != '0' && id.All(char.IsAsciiDigit) && ulong.TryParse(id, out _);

    record User(string? Id);
    record Member(User? User, string[]? Roles, bool Pending);

    async Task<string?> AuthorizedId(HttpContext http, HttpClient client, string token)
    {
        var log = http.RequestServices.GetRequiredService<ILogger<DiscordMembership>>();
        var cancellation = http.RequestAborted;
        async Task<HttpResponseMessage> CheckMember(bool allowRetry)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get,
                $"https://discord.com/api/v10/users/@me/guilds/{guildId}/member");
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            var response = await client.SendAsync(request, cancellation);
            // Retry only the read-only role lookup, once, if Discord gives a short wait.
            if (!allowRetry || (int)response.StatusCode != 429 || response.Headers.RetryAfter?.Delta is not { } delay
                || delay.TotalSeconds is < 0 or > 3)
                return response;
            response.Dispose();
            log.LogInformation("Discord rate limited the role check. Retrying in {Seconds}s.", delay.TotalSeconds);
            await Task.Delay(delay, cancellation);
            return await CheckMember(false);
        }

        try
        {
            using var response = await CheckMember(true);
            if (!response.IsSuccessStatusCode)
            {
                log.LogWarning("Discord membership check returned HTTP {Status}.", (int)response.StatusCode);
                if ((int)response.StatusCode is 408 or 429 or >= 500)
                    http.Items[Unavailable] = true;
                return null;
            }

            var member = await response.Content.ReadFromJsonAsync<Member>(cancellation);
            if (member is not { User.Id: { } id, Roles: { } roles } || !ValidId(id))
                throw new JsonException();
            if (member.Pending)
                log.LogWarning("Discord server membership is pending.");
            else if (!roles.Any(allowedRoles.Contains))
                log.LogWarning("Discord member has no allowed preset role.");
            else
                return id;
            return null;
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or JsonException or IOException)
        {
            cancellation.ThrowIfCancellationRequested();
            log.LogWarning("Discord membership check failed ({ErrorType}).", ex.GetType().Name);
            http.Items[Unavailable] = true;
            return null;
        }
    }

    public async Task SignIn(OAuthCreatingTicketContext context)
    {
        var http = context.HttpContext;
        if (string.IsNullOrEmpty(context.AccessToken) ||
            await AuthorizedId(http, context.Backchannel, context.AccessToken) is not string id)
            throw new InvalidOperationException("Discord could not verify a permitted server role.");

        // The role decision lasts for this session. Discard the Discord token after login.
        var key = Guid.NewGuid().ToString("N");
        http.RequestServices.GetRequiredService<IMemoryCache>().Set(key, id, TimeSpan.FromHours(2));
        context.Properties.Items[SessionKey] = key;
        context.Identity!.AddClaim(new Claim(ClaimTypes.NameIdentifier, id));
        context.Identity.AddClaim(new Claim(ClaimTypes.Role, "PresetMaintainer"));
    }

    public static async Task ValidateSession(CookieValidatePrincipalContext context)
    {
        var http = context.HttpContext;
        var cache = http.RequestServices.GetRequiredService<IMemoryCache>();
        if (context.Properties.Items.TryGetValue(SessionKey, out var key) && key != null &&
            cache.TryGetValue(key, out string? id) && id != null &&
            context.Principal?.FindFirstValue(ClaimTypes.NameIdentifier) == id)
        {
            http.Items[SessionKey] = key;
            return;
        }

        http.RequestServices.GetRequiredService<ILogger<DiscordMembership>>()
            .LogInformation("Preset session missing or expired in server memory. Sign in again after a restart.");
        http.Response.Headers["X-Preset-Session"] = "expired";
        context.RejectPrincipal();
        if (key != null) cache.Remove(key);
        await http.SignOutAsync(context.Scheme.Name);
    }

    public static Task SignOut(CookieSigningOutContext context)
    {
        if (context.HttpContext.Items[SessionKey] is string key)
            context.HttpContext.RequestServices.GetRequiredService<IMemoryCache>().Remove(key);
        return Task.CompletedTask;
    }
}
