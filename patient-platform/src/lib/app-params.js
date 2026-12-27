const isNode = typeof window === 'undefined';
const windowObj = isNode ? { localStorage: new Map() } : window;
const storage = windowObj.localStorage;
const sessionStore = isNode ? new Map() : window.sessionStorage;

// NOTE: 'base44_' storage-key prefixes are SDK compatibility surface - do NOT rename
// (deliberately excluded from the de-brand scope; renaming logs users out).
const toSnakeCase = (str) => {
	return str.replace(/([A-Z])/g, '_$1').toLowerCase();
};

const storageKeyFor = (paramName) => `base44_${toSnakeCase(paramName)}`;

// App identity / origin configuration is trusted ONLY from the build-time Vite
// env. URL query overrides are honoured only in local development served from
// an allowlisted host, so a crafted link cannot re-point a production build at
// an attacker app id, app base URL or functions version.
const URL_OVERRIDE_ALLOWED_HOSTS = ['localhost', '127.0.0.1', '::1'];

// Config params that earlier versions persisted in localStorage. They are no
// longer read from storage (a previously seeded value must not survive), so
// the legacy copies are purged on boot.
const LEGACY_CONFIG_PARAMS = ['app_id', 'from_url', 'functions_version', 'app_base_url'];

const urlOverridesAllowed = () => {
	if (isNode) return false;
	if (!import.meta.env.DEV) return false;
	return URL_OVERRIDE_ALLOWED_HOSTS.includes(window.location.hostname);
};

const getConfigParam = (paramName, buildValue) => {
	if (urlOverridesAllowed()) {
		const override = new URLSearchParams(window.location.search).get(paramName);
		if (override) return override;
	}
	return buildValue || null;
};

// Bearer tokens are NEVER persisted in localStorage. The platform handoff is
// accepted from the query string (?access_token=...) or the fragment
// (#access_token=...), consumed immediately, stripped from the URL and kept in
// sessionStorage for this tab only.
const TOKEN_KEY = 'base44_access_token'; // SDK-compatible key name (do not rename)

// Drop the tab-scoped token (and any legacy persistent copy). Exported so the
// auth layer can clear it on logout or on an auth_required/expired response.
export const clearAccessToken = () => {
	if (isNode) return;
	try { sessionStore.removeItem(TOKEN_KEY); } catch (_) { /* storage unavailable */ }
	try { storage.removeItem(TOKEN_KEY); } catch (_) { /* storage unavailable */ }
	try { storage.removeItem('token'); } catch (_) { /* storage unavailable */ }
};

// Never leave a persistent copy of the token behind.
const storeToken = (token) => {
	sessionStore.setItem(TOKEN_KEY, token);
	try { storage.removeItem(TOKEN_KEY); } catch (_) { /* storage unavailable */ }
};

const stripTokenFromQuery = () => {
	if (isNode) return;
	const urlParams = new URLSearchParams(window.location.search);
	if (!urlParams.has('access_token')) return;
	urlParams.delete('access_token');
	const newUrl = `${window.location.pathname}${urlParams.toString() ? `?${urlParams.toString()}` : ''
		}${window.location.hash}`;
	window.history.replaceState({}, document.title, newUrl);
};

// One-time platform handoff: read ?access_token= once and strip it from the URL
// immediately (history.replaceState) so it never lingers in history/referrers.
const takeTokenFromQuery = () => {
	if (isNode) return null;
	const urlParams = new URLSearchParams(window.location.search);
	if (!urlParams.has('access_token')) return null;
	const token = urlParams.get('access_token');
	urlParams.delete('access_token');
	const newUrl = `${window.location.pathname}${urlParams.toString() ? `?${urlParams.toString()}` : ''
		}${window.location.hash}`;
	window.history.replaceState({}, document.title, newUrl);
	return token || null;
};

const takeTokenFromFragment = () => {
	if (isNode) return null;
	const rawHash = window.location.hash || '';
	if (!rawHash.includes('access_token=')) return null;
	const hashParams = new URLSearchParams(rawHash.replace(/^#/, ''));
	const token = hashParams.get('access_token');
	hashParams.delete('access_token');
	const rest = hashParams.toString();
	const newUrl = `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ''}`;
	window.history.replaceState({}, document.title, newUrl);
	return token || null;
};

const getToken = () => {
	if (isNode) return null;

	// Explicit clear (?clear_access_token=true): drop any query token unread and
	// purge the storages before anything else.
	if (new URLSearchParams(window.location.search).get('clear_access_token') === 'true') {
		stripTokenFromQuery();
		clearAccessToken();
	} else {
		const queryToken = takeTokenFromQuery();
		if (queryToken) {
			storeToken(queryToken);
			return queryToken;
		}
	}

	const fragmentToken = takeTokenFromFragment();
	if (fragmentToken) {
		storeToken(fragmentToken);
		return fragmentToken;
	}

	const sessionToken = sessionStore.getItem(TOKEN_KEY);
	if (sessionToken) {
		try { storage.removeItem(TOKEN_KEY); } catch (_) { /* storage unavailable */ }
		return sessionToken;
	}

	// One-time migration of a legacy persisted token: move it to session scope
	// and delete the persistent copy.
	const legacyToken = storage.getItem(TOKEN_KEY);
	if (legacyToken) {
		storeToken(legacyToken);
		return legacyToken;
	}
	return null;
};

const purgeLegacyConfigStorage = () => {
	if (isNode) return;
	for (const paramName of LEGACY_CONFIG_PARAMS) {
		try { storage.removeItem(storageKeyFor(paramName)); } catch (_) { /* storage unavailable */ }
	}
};

const getAppParams = () => {
	if (!isNode && new URLSearchParams(window.location.search).get('clear_access_token') === 'true') {
		clearAccessToken();
	}
	purgeLegacyConfigStorage();
	return {
		appId: getConfigParam("app_id", import.meta.env.VITE_BASE44_APP_ID),
		token: getToken(),
		fromUrl: getConfigParam("from_url", isNode ? '' : window.location.href),
		functionsVersion: getConfigParam("functions_version", import.meta.env.VITE_BASE44_FUNCTIONS_VERSION),
		appBaseUrl: getConfigParam("app_base_url", import.meta.env.VITE_BASE44_APP_BASE_URL),
	};
};


export const appParams = {
	...getAppParams()
}
