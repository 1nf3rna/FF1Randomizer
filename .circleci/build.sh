#!/bin/sh
set -o errexit
set -x

sed -i "s/SHA/${CIRCLE_SHA1}/" FF1Lib/FFRVersion.cs
sed -i "s|BRANCH|${CIRCLE_BRANCH}|" FF1Lib/FFRVersion.cs

cd FF1Blazorizer

if [ "${CIRCLE_BRANCH}" = "master" ]; then
    version=$(grep " Version.*" /root/ff1randomizer/FF1Lib/FFRVersion.cs | grep -Eo "[0-9\.]+" | tr '.' '-')
else
    version=beta-$(echo "$CIRCLE_SHA1" | cut -c1-8)
fi

config=$(jq -ce --arg branch "$CIRCLE_BRANCH" '.branchConfig | (map(select(.branch == $branch))[0] // map(select(.branch == "default"))[0])' ../.circleci/configs/config.json)
echo "$config" | cat
# Configure the public endpoint before Blazor hashes the offline assets.
origin=$(echo "$config" | jq -r '.presetOrigin')
jq --arg origin "$origin" --arg version "$version" '.PresetServiceUrl =
    (if $origin == "" then "" else $origin + "/api/presets/releases/" + $version end)' wwwroot/appsettings.json > appsettings.tmp
mv appsettings.tmp wwwroot/appsettings.json
longName=$(echo "$config" | jq -r ".longName")
shortName=$(echo "$config" | jq -r ".shortName")
cssFile=$(echo "$config" | jq -r ".cssFile")
themeColor=$(echo "$config" | jq -r ".themeColor")
siteIcon=$(echo "$config" | jq -r ".siteIcon")
releaseBuild=$(echo "$config" | jq -r ".releaseBuild")

sed -i "s/NAME_LONG/${longName} ${version}/g" wwwroot/manifest.published.json
sed -i "s/NAME_SHORT/$shortName/g" wwwroot/manifest.published.json
sed -i "s/DARK_BACKGROUND_COLOR/$themeColor/g" wwwroot/manifest.published.json
sed -i "s/DARK_BACKGROUND_COLOR/$themeColor/g" wwwroot/index.html
sed -i "s/main.css/$cssFile/g" wwwroot/css/site.css
sed -i "s/SITE_ICON_COLOR/$siteIcon/g" wwwroot/manifest.published.json
sed -i "s/SITE_ICON_COLOR/$siteIcon/g" wwwroot/index.html
mv -f wwwroot/manifest.published.json wwwroot/manifest.json
if "$releaseBuild"; then
    dotnet publish -c Release -o output -p:RunAOTCompilation=true
else
    dotnet publish -c Debug -o output
fi

cd ..
# The .NET project is a build-time validator and seed exporter for Netlify.
dotnet build FF1PresetService/FF1PresetService.csproj -c Release -o output/preset-build

# Seed a private workspace from this build only. Never package runtime history.
seed="$PWD/FF1PresetService/data/presets"
if [ -e "$seed" ]; then
    # A local build can share a checkout with a running service. Leave its data alone.
    seed=$(mktemp -d output/seed.XXXXXXXX)
fi
(umask 077; mkdir -p "$seed/events")
cp FF1Blazorizer/output/wwwroot/presets/*.json "$seed/"
cp FF1Blazorizer/output/wwwroot/presets/events/*.json "$seed/events/"
# Keep the function alongside Blazor's static files, outside the public directory.
site=FF1Blazorizer/output
cp -R FF1PresetService/Netlify/functions FF1PresetService/Netlify/lib \
    FF1PresetService/Netlify/package*.json FF1PresetService/Netlify/netlify.toml "$site/"
dotnet output/preset-build/FF1PresetService.dll --export-netlify "$seed" > "$site/lib/seed.mjs"
jq -n --arg version "$version" --arg origin "$origin" '{version: $version, origin: $origin}' > "$site/lib/release.json"
