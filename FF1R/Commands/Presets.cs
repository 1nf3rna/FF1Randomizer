namespace FF1R.Commands
{
	using System;
	using System.IO;
	using System.Net.Http;
	using System.Net.Http.Headers;
	using System.Net.Http.Json;
	using System.Text.Json;
	using System.Threading.Tasks;
	using System.ComponentModel.DataAnnotations;
	using McMaster.Extensions.CommandLineUtils;

	using FFR.Common;

	[Command("presets", Description = "Manage presets"),
		Subcommand("list", typeof(List)),
		Subcommand("add", typeof(Add)),
		Subcommand("upload", typeof(Upload)),
		Subcommand("remove", typeof(Remove))]
	class Presets
	{
		int OnExecute(IConsole console)
		{
			console.Error.WriteLine("You must specify an action.");
			return 1;
		}

		[Command("ls", Description = "List all presets")]
		class List
		{
			int OnExecute(IConsole console)
			{
				foreach(var name in FFR.Common.Presets.List())
					console.WriteLine(name);
				return 0;
			}
		}

		[Command("add", Description = "Add a new preset")]
		class Add
		{
			[Required(ErrorMessage = "You must specify the preset's name")]
			[Argument(0, Description = "The name to give the new preset")]
			public string Name { get; }

			[Required(ErrorMessage = "You must specify the preset's flag string")]
			[Argument(1, Description = "The flag string to give the new preset")]
			public string FlagString { get; }

			int OnExecute(IConsole console)
			{
				FFR.Common.Presets.Add(Name, FlagString);
				return 0;
			}
		}

		[Command("upload", Description = "Publish a preset or event schedule to the live site")]
		class Upload
		{
			[Required, Argument(0, Description = "Path to a JSON file")]
			public string FilePath { get; }

			[Option("--event", Description = "Publish to the events directory")]
			public bool Event { get; }

			async Task<int> OnExecuteAsync(IConsole console)
			{
				var session = Environment.GetEnvironmentVariable("PresetSession");
				if (string.IsNullOrWhiteSpace(session) ||
					!Uri.TryCreate(Environment.GetEnvironmentVariable("PresetServiceUrl"), UriKind.Absolute, out var url) ||
					url.Scheme != Uri.UriSchemeHttps ||
					url.Query != "" || url.Fragment != "" || url.UserInfo != "")
				{
					console.Error.WriteLine("Set PresetServiceUrl to the HTTPS catalog endpoint and PresetSession to a signed-in maintainer session.");
					return 1;
				}

				var name = Path.GetFileName(FilePath);
				if (!name.EndsWith(".json", StringComparison.Ordinal))
				{
					console.Error.WriteLine("Choose a .json file.");
					return 1;
				}

				var folder = Event || name == "current_events.json" ? "events/" : "starter/";
				var api = url.AbsoluteUri.TrimEnd('/');
				var destination = api + "/manage/" + folder + Uri.EscapeDataString(name);
				try
				{
					var handler = new HttpClientHandler { AllowAutoRedirect = false };
					handler.CookieContainer.Add(url, new System.Net.Cookie("__Host-FF1Presets", session, "/") { Secure = true });
					using var client = new HttpClient(handler);
					var credentials = await client.GetFromJsonAsync<JsonElement>(api + "/session");
					client.DefaultRequestHeaders.Add("X-CSRF-Token", credentials.GetProperty("token").GetString());
					using var content = new StreamContent(File.OpenRead(FilePath));
					content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
					using var result = await client.PutAsync(destination, content);
					if (result.StatusCode != System.Net.HttpStatusCode.NoContent)
					{
						console.Error.WriteLine($"Upload failed (HTTP {(int)result.StatusCode}).");
						if (result.StatusCode == System.Net.HttpStatusCode.BadRequest)
							console.Error.WriteLine(await result.Content.ReadAsStringAsync());
						return 1;
					}
					console.WriteLine($"Published {folder}{name}.");
					return 0;
				}
				catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or HttpRequestException or TaskCanceledException or JsonException or System.Net.CookieException or System.Collections.Generic.KeyNotFoundException)
				{
					console.Error.WriteLine($"Upload failed: {ex.Message}");
					return 1;
				}
			}
		}

		[Command("rm", Description = "Remove a preset")]
		class Remove
		{
			[Required(ErrorMessage = "You must specify the preset's name")]
			[Argument(0, Description = "The name to give the new preset")]
			public string Name { get; }

			int OnExecute(IConsole console)
			{
				try
				{
					FFR.Common.Presets.Remove(Name);
					return 0;
				}
				catch(System.IO.FileNotFoundException)
				{
					console.Error.WriteLine($"Preset not found: '{Name}'");
					return 1;
				}
			}
		}
	}
}
