using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.HttpOverrides;

try
{
    if (args is ["--export-netlify", var seedDirectory])
    {
        PresetValidation.ExportNetlify(seedDirectory);
        return;
    }
    // Resolve appsettings beside the installed service regardless of the launch directory.
    var builder = WebApplication.CreateBuilder(new WebApplicationOptions
    {
        Args = args,
        ContentRootPath = AppContext.BaseDirectory
    });
    PresetService.Build(builder).Run();
}
catch (InvalidDataException ex)
{
    Console.Error.WriteLine($"Unable to start preset service. {ex.Message}");
    Environment.ExitCode = 1;
}

public static class PresetService
{
    public static WebApplication Build(WebApplicationBuilder builder)
    {
        // Default request logs include the Discord callback's authorization code and state.
        builder.Logging.AddFilter("Microsoft.AspNetCore.Hosting.Diagnostics", LogLevel.Warning);
        var config = builder.Configuration;
        var directory = config["PresetDirectory"] ??
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                "ff1randomizer", "FF1PresetService", "data", "presets");
        if (!File.Exists(Path.Combine(directory, "events", "current_events.json")))
            throw new InvalidDataException($"Missing events/current_events.json in '{directory}'. " +
                "Seed that directory from FF1Blazorizer/wwwroot/presets or set PresetDirectory to an existing copy.");
        var store = new PresetStore(directory);
        var clientId = config["Discord:ClientId"];
        var clientSecret = config["Discord:ClientSecret"];
        var membership = DiscordMembership.FromConfiguration(config);
        var managementEnabled = membership != null && !string.IsNullOrWhiteSpace(clientId)
            && !string.IsNullOrWhiteSpace(clientSecret);

        builder.WebHost.ConfigureKestrel(options => options.Limits.MaxRequestBodySize = 128 * 1024);
        builder.Services.AddResponseCompression(options => options.EnableForHttps = true);
        builder.Services.AddCors(options => options.AddPolicy("PublicCatalog",
            policy => policy.AllowAnyOrigin().WithMethods("GET").WithExposedHeaders("X-Preset-Revision")));
        if (managementEnabled)
            AddManagement(builder.Services, clientId!, clientSecret!, membership!);

        var app = builder.Build();
        app.UseForwardedHeaders(new ForwardedHeadersOptions { ForwardedHeaders = ForwardedHeaders.XForwardedProto });
        app.Use(async (context, next) =>
        {
            context.Response.Headers.CacheControl = "no-store";
            context.Response.Headers.XContentTypeOptions = "nosniff";
            if (!context.Request.IsHttps)
            {
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                return;
            }
            try { await next(); }
            catch (JsonException) { await Results.BadRequest("Invalid JSON or unexpected fields.").ExecuteAsync(context); }
            catch (InvalidDataException ex) { await Results.BadRequest(ex.Message).ExecuteAsync(context); }
            catch (Exception ex) when (ex is FileNotFoundException or KeyNotFoundException)
            {
                context.Response.StatusCode = 404;
            }
        });
        app.UseResponseCompression();
        app.UseCors();
        if (managementEnabled)
        {
            app.UseCookiePolicy(new CookiePolicyOptions { Secure = CookieSecurePolicy.Always });
            app.UseAuthentication();
            app.UseAuthorization();
        }

        var api = app.MapGroup("/api/presets");
        api.MapGet("", (HttpResponse response) =>
        {
            var snapshot = store.Catalog;
            response.Headers["X-Preset-Revision"] = snapshot.Revision;
            return Results.Bytes(snapshot.Bytes, "application/json");
        }).RequireCors("PublicCatalog");
        api.MapGet("/revisions", (CancellationToken cancellation) =>
            Results.ServerSentEvents(store.Revisions(cancellation))).RequireCors("PublicCatalog");
        app.Logger.LogInformation("Serving presets from {Directory}", Path.GetFullPath(directory));
        if (!managementEnabled)
        {
            app.Logger.LogWarning("Read-only catalog. Check Discord__ClientId, Discord__ClientSecret, Discord__GuildId and Discord__RoleIds__0.");
            api.MapGet("/session", () => Results.StatusCode(503));
            api.MapGet("/login", () => Results.Problem("Discord sign-in is not configured.", statusCode: 503));
            return app;
        }
        api.MapGet("/login", () => Results.Challenge(new AuthenticationProperties { RedirectUri = "/manage-presets" }, ["Discord"]));
        api.MapGet("/session", (HttpContext context, IAntiforgery csrf) => new
        {
            id = context.User.FindFirstValue(ClaimTypes.NameIdentifier),
            token = csrf.GetAndStoreTokens(context).RequestToken,
            entries = context.Request.Query["include"] == "entries" ? store.List() : null
        }).RequireAuthorization("Maintainer");
        api.MapPost("/logout", async (HttpContext context) =>
        {
            await context.SignOutAsync();
            return Results.NoContent();
        }).RequireAuthorization("Maintainer").AddEndpointFilter(CheckCsrf);

        // Include the updated list for Blazor without another authenticated round trip.
        IResult Changed(HttpRequest request) => request.Headers["Prefer"] == "return=representation"
            ? Results.Ok(store.List()) : Results.NoContent();
        var manage = api.MapGroup("/manage").RequireAuthorization("Maintainer").AddEndpointFilter(CheckCsrf);
        manage.MapGet("", store.List);
        manage.MapGet("/{scope}/{file}", (string scope, string file, string? version) =>
            Results.File(JsonSerializer.SerializeToUtf8Bytes(store.Download(scope, file, version)), "application/json", file));
        manage.MapPut("/{scope}/{file}", async (string scope, string file, HttpRequest request) =>
        {
            if (!request.HasJsonContentType()) return Results.StatusCode(415);
            var json = await JsonSerializer.DeserializeAsync<JsonElement>(request.Body, PresetValidation.Json);
            store.Change(scope, file, "upload", null, json);
            return Changed(request);
        });
        manage.MapPost("/{scope}/{file}", (string scope, string file, string action, string? argument, HttpRequest request) =>
        {
            if (action is not ("restore" or "rename" or "archive" or "unpublish")) return Results.BadRequest();
            store.Change(scope, file, action, argument);
            return Changed(request);
        });
        return app;
    }

    static void AddManagement(IServiceCollection services, string clientId, string clientSecret, DiscordMembership membership)
    {
        services.AddAntiforgery(options =>
        {
            options.HeaderName = "X-CSRF-Token";
            // Transport is enforced above. Allow token generation on direct loopback HTTP.
            options.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
        });
        services.AddMemoryCache();
        // Discord is used only during login. Protected endpoints use the local session.
        services.AddAuthentication(options => options.DefaultSignInScheme = CookieAuthenticationDefaults.AuthenticationScheme)
            .AddCookie(options =>
            {
                options.Cookie.Name = "__Host-FF1Presets";
                options.Cookie.SecurePolicy = CookieSecurePolicy.Always;
                options.Cookie.SameSite = SameSiteMode.Lax;
                options.ExpireTimeSpan = TimeSpan.FromHours(2);
                options.SlidingExpiration = false;
                options.Events.OnValidatePrincipal = DiscordMembership.ValidateSession;
                options.Events.OnSigningOut = DiscordMembership.SignOut;
                options.Events.OnRedirectToLogin = context => Deny(context, 401);
                options.Events.OnRedirectToAccessDenied = context => Deny(context, 403);
            })
            .AddOAuth("Discord", options =>
            {
                options.ClientId = clientId;
                options.ClientSecret = clientSecret;
                options.SaveTokens = false;
                options.CallbackPath = "/api/presets/callback";
                options.AuthorizationEndpoint = "https://discord.com/oauth2/authorize";
                options.TokenEndpoint = "https://discord.com/api/oauth2/token";
                options.Scope.Add("identify");
                options.Scope.Add("guilds.members.read");
                options.Events.OnCreatingTicket = membership.SignIn;
                options.Events.OnRemoteFailure = context =>
                {
                    context.HandleResponse();
                    context.Response.Redirect(context.HttpContext.Items.ContainsKey(DiscordMembership.Unavailable)
                        ? "/manage-presets?login=unavailable" : "/manage-presets?login=failed");
                    return Task.CompletedTask;
                };
            });
        services.AddAuthorization(options => options.AddPolicy("Maintainer",
            policy => policy.AddAuthenticationSchemes(CookieAuthenticationDefaults.AuthenticationScheme)
                .RequireAuthenticatedUser().RequireRole("PresetMaintainer")));
    }

    static Task Deny(RedirectContext<CookieAuthenticationOptions> context, int status)
    {
        context.Response.StatusCode = status;
        return Task.CompletedTask;
    }

    static async ValueTask<object?> CheckCsrf(EndpointFilterInvocationContext invocation, EndpointFilterDelegate next)
    {
        var context = invocation.HttpContext;
        if (!HttpMethods.IsGet(context.Request.Method) &&
            !await context.RequestServices.GetRequiredService<IAntiforgery>().IsRequestValidAsync(context))
            return Results.StatusCode(403);
        return await next(invocation);
    }
}
