function handleFileSelect(inputId) {
        const input = document.getElementById(inputId);
        const file = input.files[0];
        const reader = new FileReader();

        return new Promise((resolve, reject) => {
                reader.onload = e => {
                        const encoded = e.target.result.split(',')[1];
                        resolve(encoded);
                };
                reader.onerror = () => {
                        reader.abort();
                        reject(new DOMException("Error reading file"));
                };
                reader.readAsDataURL(file);
        });
}

function clearFileSelect(inputId) {
    const input = document.getElementById(inputId);
    input.value = null;
}

function clearTextInput(inputId) {
    const input = document.getElementById(inputId);
    input.value = "";
}

function handlePresetSelect(inputId) {
        const input = document.getElementById(inputId);
        const file = input.files[0];
        const reader = new FileReader();

        return new Promise((resolve, reject) => {
                reader.onload = e => {
                        document.querySelector('#presetNameInput').value = JSON.parse(e.target.result).Name;
                        resolve(e.target.result);
                        input.value = null;
                };
                reader.onerror = () => {
                        reader.abort();
                        reject(new DOMException("Error reading file"));
                        input.value = null;
                };
                reader.readAsText(file);
        });
}

async function getPresets(name) {
    var presets = await getFFRPreferences("presets");
    if (presets === null) {
        return {};
    } else {
        return JSON.parse(presets);
    }
}

async function storePreset(name, json) {
    var presets = await getPresets(name);
    presets[name] = json;
    setFFRPreferences("presets", presets);
}

async function deleteLocalPreset(preset) {
    var presets = await getPresets(name);
    delete presets[preset];
    setFFRPreferences("presets", presets);
}

async function listLocalPresets() {
    var presets = await getPresets(name);
    return Object.keys(presets);
}

async function loadLocalPreset(preset) {
    document.querySelector('#presetNameInput').value = preset;
    var presets = await getPresets(name);
    return presets[preset];
}

// One snapshot keeps the event schedule and its presets in sync during updates.
let livePresets = null;

async function loadPresetCatalog(url, selectedFile) {
    if (url) {
        try {
            const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
            if (!response.ok) throw new Error(response.status);
            const files = await response.json();
            const catalog = presetCatalog(Object.keys(files), files['events/current_events.json']);
            const selectionChanged = !!selectedFile &&
                JSON.stringify(livePresets?.[selectedFile]) !== JSON.stringify(files[selectedFile]);
            livePresets = files;
            return { ...catalog, selectionChanged, revision: response.headers.get('X-Preset-Revision'),
                locked: response.headers.get('X-Preset-Locked') === 'true' };
        } catch (error) {
            console.warn('Using bundled presets', error);
        }
    }

    // Blazor generates this list from wwwroot for both development and publication.
    await import('../service-worker-assets.js');
    const names = self.assetsManifest.assets.map(asset => asset.url)
        .filter(url => url.startsWith('presets/')).map(url => url.slice('presets/'.length));
    const schedule = await (await fetch('presets/events/current_events.json')).json();
    livePresets = null;
    return { ...presetCatalog(names, schedule), offline: !!url };
}

// Subscribe after loading. The first revision also covers changes during the initial request.
function watchPresets(url, listener) {
    const source = new EventSource(url.replace(/\/$/, '') + '/revisions');
    let updates = Promise.resolve();
    source.onmessage = event => {
        updates = updates.then(() => listener.invokeMethodAsync('CatalogChanged', event.data))
            .catch(error => console.warn('Preset update failed', error));
    };
    source.addEventListener('locked', event => {
        source.close();
        source.onmessage(event);
    });
    return { close: () => source.close() };
}

function presetCatalog(names, schedule) {
    const presets = names.filter(name => !name.includes('/') && name.endsWith('.json') && name !== 'default.json')
        .sort((a, b) => a.localeCompare(b));
    const eventFiles = files => files.filter(file => !file.includes('/') && names.includes('events/' + file));
    const groups = schedule.current.map(group => ({ name: group.name, files: eventFiles(group.files) }))
        .filter(group => group.files.length);
    return { presets, groups, weekly: eventFiles(schedule.weekly), monthly: eventFiles(schedule.monthly) };
}

async function computePreset(file) {
    const basic = await (await fetch('presets/default.json')).json();
    if (file === 'default') return JSON.stringify(basic);

    const preset = livePresets ? livePresets[file] :
        await (await fetch('presets/' + file.split('/').map(encodeURIComponent).join('/'))).json();
    if (!preset?.Flags || typeof preset.Name !== 'string' || !preset.Name.trim())
        throw new Error('Invalid preset');
    return JSON.stringify({
        Name: preset.Name,
        Description: preset.Description,
        Flags: { ...basic.Flags, ...preset.Flags }
    });
}

async function downloadFile(filename, encoded) {
        const url = "data:application/octet-stream;base64," + encoded;
        const result = await fetch(url);
        const blob = await result.blob();

        const anchor = document.createElement('a');
        anchor.download = filename;
        anchor.href = window.URL.createObjectURL(blob);
        anchor.dispatchEvent(new MouseEvent('click'));
}

function updateHistory(seedString, flagString, resourcePackUrlString) {
        let href = document.location.href;
        if (href.indexOf('?') > 0) {
                href = href.substr(0, href.indexOf('?'));
        }

        let rpString = '';
        if (resourcePackUrlString != '' && resourcePackUrlString != null)
        {
            rpString = '&' + 'rp=' + resourcePackUrlString;
        }

        history.replaceState({}, '', href + '?' + 's=' + seedString + '&' + 'f=' + flagString + rpString);
}

function copyLocation() {
        const textarea = document.createElement('textarea');
        textarea.value = location.href;
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
}

function getScreenRightEdge() {
        return window.innerWidth;
}

let newWorker;
if (location.protocol === 'http:') {
        const secure = new URL(location.href);
        secure.protocol = 'https:';
        location.replace(secure.href);
} else {
        Blazor.start({}).then(onBlazorStarted);
}

function onBlazorStarted() {
        if ('serviceWorker' in navigator) {
                navigator.serviceWorker.register('/service-worker.js').then(reg => {
                        console.debug('service worker registered');
                        reg.addEventListener('updatefound', () => {
                                console.debug('New update found');
                                newWorker = reg.installing;
                                newWorker.addEventListener('statechange', () => {
                                        if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                                                console.debug('Showing update notification');
                                            DotNet.invokeMethod('FF1Blazorizer', 'ShowUpdateNotification', 'reload');
                                        }
                                });
                        });
                });
        }


    if (!location.hostname.endsWith("finalfantasyrandomizer.com")) return;
    var oReq = new XMLHttpRequest();
    oReq.responseType = 'text';

    oReq.onload = function () {
    if (oReq.readyState === oReq.DONE) {
        if (oReq.status === 200) {
            var version = oReq.responseText.trim();
            if (!document.location.hostname.startsWith(version + ".") && document.location.hostname.endsWith("finalfantasyrandomizer.com")) {
                DotNet.invokeMethod('FF1Blazorizer', 'ShowUpdateNotification', 'https://'+version+'.finalfantasyrandomizer.com');
            }
        }
    }
    };
    if (document.location.hostname.match(/\d+-\d+-\d+\.finalfantasyrandomizer\.com/)) {
        oReq.open("GET", "https://finalfantasyrandomizer.com/version");
    } else {
        oReq.open("GET", "https://beta.finalfantasyrandomizer.com/version");
    }
    oReq.send();
}


/**
 * Call from Blazor to register the new service worker
 */
function updateServiceWorkerNow() {
        if (newWorker) {
                newWorker.postMessage({ action: 'skipWaiting' });
        } else {
                window.location.reload();
        }
}

let pwa;
window.addEventListener('beforeinstallprompt', (e) => { 
        e.preventDefault();
        pwa = e;
});

function showPWAInstall() {
        pwa?.prompt();
        pwa = null;
}

async function setFFRPreferences(keyname, prefdata) {
    var iframe = document.getElementsByTagName('iframe')[0];
    var win;
    // some browser (don't remember which one) throw exception when you try to access
    // contentWindow for the first time, it work when you do that second time
    try {
        win = iframe.contentWindow;
    } catch(e) {
        win = iframe.contentWindow;
    }
    // save obj in subdomain localStorage
    win.postMessage(JSON.stringify({key: keyname, method: "set", data: prefdata}), "*");
    return Promise.resolve();
};

function getPrefsWin() {
    var iframe = document.getElementById('preferences-iframe');
    var win;
    // some browser (don't remember which one) throw exception when you try to access
    // contentWindow for the first time, it work when you do that second time
    try {
        win = iframe.contentWindow;
    } catch(e) {
        win = iframe.contentWindow;
    }
    return win;
}

window.FFRPreferencesCallbacks = {};
window.onmessage = function(e) {
    if (e.data == "prefs-ready") {
        return;
    }
    var response = JSON.parse(e.data);
    if (window.FFRPreferencesCallbacks[response.key]) {
        var resolve = window.FFRPreferencesCallbacks[response.key];
        delete window.FFRPreferencesCallbacks[response.key];
        resolve(response.data);
    }
};

async function getFFRPreferences(keyname) {
    var win = getPrefsWin();
    return new Promise((resolve, reject) => {
        window.FFRPreferencesCallbacks[keyname] = resolve;
        var pm = () => {
            if (window.FFRPreferencesCallbacks[keyname]) {
                console.log("sending request for "+keyname);
                win.postMessage(JSON.stringify({key: keyname, method: "get"}), "*");
                setTimeout(pm, 300);
            }
        };
        pm();
    });
};
