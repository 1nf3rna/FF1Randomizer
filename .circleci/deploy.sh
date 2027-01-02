#!/bin/bash
set -e

config=$(jq -ce --arg branch "$CIRCLE_BRANCH" '.branchConfig | (map(select(.branch == $branch))[0] // map(select(.branch == "default"))[0])' .circleci/configs/config.json)
branch=$(echo "$config" | jq -r ".branch")
netlifyID=$(echo "$config" | jq -r ".netlifyID")
deployPreview=$(echo "$config" | jq -r ".deployPreview")

# How to create the DNS entry for the wiki.
#
# Don't know if we can update it this way
#
# https://open-api.netlify.com/?_ga=2.12914164.25821680.1650985378-627951885.1650985378#operation/createDnsRecord
#
# The DNS record id is 626a081a0c4b884a22af9eb6
#
#curl --location --request POST 'https://api.netlify.com/api/v1/dns_zones/finalfantasyrandomizer_com/dns_records' \
#    		      --header "Authorization: Bearer ${NETLIFY_AUTH_TOKEN}" \
#    		      --header 'Content-Type: application/json' \
#                      --data-binary '{"type":"A", "hostname": "wiki.finalfantasyrandomizer.com", "value": "207.246.91.234"}'

export NODE_VERSION=22.22.1
if "$deployPreview"; then
    deploy_response=$(netlify deploy --no-build --json --dir=FF1Blazorizer/output/wwwroot --site="$netlifyID")
    url=$(echo "$deploy_response" | jq -r ".deploy_url")

    GH_USER=FFRDevops
    pr_response=$(curl --location --request GET "https://api.github.com/repos/$CIRCLE_PROJECT_USERNAME/$CIRCLE_PROJECT_REPONAME/pulls?head=$CIRCLE_PROJECT_USERNAME:$CIRCLE_BRANCH&state=open" -u $GH_USER:"$GH_API")

    if [ "$(echo "$pr_response" | jq length)" -eq 0 ]; then
        echo "No PR found to update"
        exit 0
    else
        pr_comment_url=$(echo "$pr_response" | jq -r ".[]._links.comments.href")
    fi
    post_data='{"body": "Automatic deployment: '$url'"}'
    curl -X POST -H "Accept: application/vnd.github.v3+json" -H "Content-Type:application/json" "$pr_comment_url" -u $GH_USER:"$GH_API" -d "$post_data"
else
    if [ "$branch" = "master" ]; then
	version=$(grep " Version.*" FF1Lib/FFRVersion.cs | grep -Eo "[0-9\.]+" | tr '.' '-')
    elif [ "$branch" = "dev" ]; then
	version=beta-$(echo "$CIRCLE_SHA1" | cut -c1-8)
    else
    	echo "Don't know what to do to deploy branch '$branch' expected 'master' or 'dev'"
    	exit 1
    fi

    siteExists=$(curl --location --request GET 'https://api.netlify.com/api/v1/dns_zones/finalfantasyrandomizer_com/dns_records' \
    		      --header "Authorization: Bearer ${NETLIFY_AUTH_TOKEN}" \
    		      --header 'Content-Type: application/json' | jq -r ".[].hostname" | grep -q "${version}" && echo true || echo false
    	      )

    if [ "${siteExists}" = true ]; then
    	echo "The version ${version} was found in the dns entries, make sure you increment the version in FF1Lib/FFRVersion.cs"
    	exit 1
    fi

    # Check access to the stable catalog before creating the versioned site.
    npm ci --prefix FF1Blazorizer/output --ignore-scripts --no-audit --no-fund
    node FF1Blazorizer/output/lib/publish.mjs prepare "$netlifyID" "$version"
    createdSite=$(curl --location --request POST 'https://api.netlify.com/api/v1/sites' \
    		       --header "Authorization: Bearer ${NETLIFY_AUTH_TOKEN}" \
    		       --header 'Content-Type: application/json' \
    		       --data-raw "{\"custom_domain\": \"${version}.finalfantasyrandomizer.com\", \"force_ssl\": \"true\"}")


    errors=$(echo "$createdSite" | jq ".errors")
    if [ "$errors" != "null" ]; then
    	echo "errors encountered while creating site:"
    	echo "$errors"
    	exit 2
    fi

    id=$(echo "$createdSite" | jq -er ".site_id // .id")
    echo "$id"

    netlify deploy --no-build --dir=FF1Blazorizer/output/wwwroot --prod --site="$id"

    cd FF1Blazorizer/output
    site=wwwroot
    for extension in br gz; do
        if [ -f "$site/index.html.$extension" ]; then
            rm "$site/index.html.$extension"
        fi
    done
    printf '/manage-presets https://%s.finalfantasyrandomizer.com/manage-presets 302\n' "$version" > "$site/_redirects"
    # Copy over index.redirect.html, this will make the front page of
    # either the main site or the beta site to redirect to the
    # instanced site that we just deployed.
    sed "s/VERSION/${version}/g" "$site/index.redirect.html" > "$site/index.html"

    # Also record version into a simple file that we can fetch to find out the latest version.
    echo "${version}" > "$site/version"

    # Only a successful stable deploy may retire the outgoing catalog.
    netlify deploy --no-build --dir="$site" --functions=functions --prod --site="$netlifyID"
    node lib/publish.mjs activate "$netlifyID" "$version"
fi
