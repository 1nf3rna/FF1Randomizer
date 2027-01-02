using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using FF1Lib;

static class PresetValidation
{
    public const string Manifest = "current_events.json";
    public static readonly JsonSerializerOptions Json = new() { MaxDepth = 8, AllowDuplicateProperties = false };

    public static bool IsPreset(string file) =>
        Regex.IsMatch(file, @"\A[A-Za-z0-9][A-Za-z0-9 _'(),!&+\-]{0,119}\.json\z") &&
        !Regex.IsMatch(file, @"(?i)^(default|current_events|con|prn|aux|nul|com[0-9]|lpt[0-9]) *\.", RegexOptions.CultureInvariant);

    static readonly Dictionary<string, PropertyInfo> Properties = typeof(Flags)
        .GetProperties(BindingFlags.Public | BindingFlags.Instance)
        .Where(p => p.SetMethod?.IsPublic == true && !p.IsDefined(typeof(JsonIgnoreAttribute))
            && !p.IsDefined(typeof(FlagIsAllClasses)))
        .ToDictionary(p => p.Name);

    // Export current FF1Lib constraints alongside the validated first-install seed.
    public static void ExportNetlify(string directory)
    {
        var store = new PresetStore(directory);
        var files = new Dictionary<string, JsonElement>();
        foreach (var entry in store.List().Where(e => e.Version == null))
        {
            var value = store.Download(entry.Scope, entry.File, null);
            files.Add((entry.Scope == "events" ? "events/" : "") + entry.File, value);
        }

        object Rule(PropertyInfo p)
        {
            var type = p.PropertyType;
            if (type == typeof(bool) || type == typeof(bool?))
                return new { kind = "boolean", nullable = type == typeof(bool?) };
            if (type.IsEnum)
                return new { kind = "enum", names = Enum.GetNames(type), values = Enum.GetValues(type).Cast<object>().Select(Convert.ToInt64) };
            if (p.GetCustomAttribute<IntegerFlagAttribute>() is { } i)
                return new { kind = "integer", min = i.Min, max = i.Max, step = i.Step };
            if (p.GetCustomAttribute<DoubleFlagAttribute>() is { } d)
                return new { kind = "number", min = d.Min, max = d.Max, step = d.Step };
            return new { kind = "null", nullable = p.Name is nameof(Flags.ResourcePack) or nameof(Flags.ReplacementMap) };
        }
        var rules = Properties.ToDictionary(pair => pair.Key, pair => Rule(pair.Value));
        Console.WriteLine("export default " + JsonSerializer.Serialize(new { files, rules }) + ";");
    }

    public static bool HasName(JsonElement json) =>
        json.ValueKind == JsonValueKind.Object && json.TryGetProperty("Name", out var name) &&
        !string.IsNullOrWhiteSpace(name.GetStringSafe());

    public static void ValidatePreset(JsonElement json)
    {
        if (!HasName(json))
            throw new InvalidDataException("Expected a nonempty Name string.");

        if (json.EnumerateObject().Any(p => p.Name is not ("Name" or "Flags" or "Description")) ||
            (json.TryGetProperty("Description", out var description) && description.GetStringSafe() is not { Length: <= 4096 }) ||
            !json.TryGetProperty("Flags", out var flags) || flags.ValueKind != JsonValueKind.Object ||
            !flags.EnumerateObject().Any())
            throw new InvalidDataException("Expected Name, nonempty Flags and an optional Description string.");

        foreach (var flag in flags.EnumerateObject())
            if (!Properties.TryGetValue(flag.Name, out var property) || !ValidValue(property, flag.Value))
                throw new InvalidDataException($"Unknown flag or invalid value for {flag.Name}.");
    }

    static string? GetStringSafe(this JsonElement value) =>
        value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    static bool ValidValue(PropertyInfo property, JsonElement value)
    {
        var type = property.PropertyType;
        // Older bundled presets encode the None shop mode as false.
        if (property.Name == nameof(Flags.ShufflePravokaShops) && value.ValueKind == JsonValueKind.False) return true;
        if (value.ValueKind == JsonValueKind.Null)
            return type == typeof(bool?) || property.Name is nameof(Flags.ResourcePack) or nameof(Flags.ReplacementMap);
        if (type == typeof(bool) || type == typeof(bool?))
            return value.ValueKind is JsonValueKind.True or JsonValueKind.False;
        if (type.IsEnum)
            return value.GetStringSafe() is string name
                ? Enum.GetNames(type).Contains(name, StringComparer.OrdinalIgnoreCase)
                : value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var id)
                    && Enum.GetValues(type).Cast<object>().Any(v => Convert.ToInt64(v) == id);
        if (value.ValueKind != JsonValueKind.Number) return false;
        if (property.GetCustomAttribute<IntegerFlagAttribute>() is { } i)
            return value.TryGetInt32(out var n) && n >= i.Min && n <= i.Max && (n - i.Min) % i.Step == 0;
        if (property.GetCustomAttribute<DoubleFlagAttribute>() is { } d && value.TryGetDouble(out var x))
        {
            var steps = (x - d.Min) / d.Step;
            return x >= d.Min && x <= d.Max && Math.Abs(steps - Math.Round(steps)) < 1e-8;
        }
        return false;
    }

    [JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
    record Schedule(Group[] current, string[] weekly, string[] monthly);
    [JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
    record Group(string name, string[] files);

    // Only called for the already validated, active schedule.
    public static JsonElement WithoutEvents(JsonElement manifest, HashSet<string> excluded)
    {
        var schedule = manifest.Deserialize<Schedule>(Json)!;
        string[] Remove(string[] files) => files.Where(f => !excluded.Contains(f)).ToArray();
        var groups = schedule.current.Select(group => group with { files = Remove(group.files) })
            .Where(group => group.files.Length != 0).ToArray();
        return JsonSerializer.SerializeToElement(new Schedule(groups, Remove(schedule.weekly), Remove(schedule.monthly)));
    }

    public static string[] ParseManifest(JsonElement json)
    {
        var schedule = json.Deserialize<Schedule>(Json);
        if (schedule?.current == null || schedule.weekly == null || schedule.monthly == null ||
            schedule.current.Any(g => string.IsNullOrWhiteSpace(g?.name) || g.name.Length > 120 ||
                g.name.Any(char.IsControl) || g.files is not { Length: > 0 }))
            throw new InvalidDataException("Expected current groups with name and files, weekly and monthly arrays.");

        var files = schedule.current.SelectMany(g => g.files).Concat(schedule.weekly).Concat(schedule.monthly).ToArray();
        if (files.Any(f => f == null || !IsPreset(f)) || files.Distinct().Count() != files.Length)
            throw new InvalidDataException("Invalid or duplicate event filename.");
        return files;
    }
}
