export type GoogleAccessToken = { accessToken: string; expiresAt: number };
export type GoogleTokenProvider = (signal: AbortSignal) => Promise<GoogleAccessToken>;

export class GoogleIdentityError extends Error {
  constructor() {
    super("FCM could not obtain a valid access token from the configured Google identity.");
    this.name = "GoogleIdentityError";
  }
}

// This is the attached Compute Engine identity, without local ADC discovery.
export function createGoogleMetadataTokenProvider(request: typeof fetch = fetch): GoogleTokenProvider {
  return async signal => {
    try {
      const response = await request(
        "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token",
        { headers: { "Metadata-Flavor": "Google" }, redirect: "error", signal }
      );
      if (!response.ok || response.headers.get("Metadata-Flavor") !== "Google") {
        await response.body?.cancel();
        throw new GoogleIdentityError();
      }
      const { access_token, expires_in, token_type } = await response.json() as {
        access_token?: unknown; expires_in?: unknown; token_type?: unknown;
      };
      if (typeof access_token !== "string" || typeof expires_in !== "number" ||
          typeof token_type !== "string" || token_type.toLowerCase() !== "bearer") {
        throw new GoogleIdentityError();
      }
      return { accessToken: access_token, expiresAt: Date.now() + expires_in * 1000 };
    } catch {
      throw new GoogleIdentityError();
    }
  };
}

export function cacheGoogleTokens(provider: GoogleTokenProvider) {
  const lifetime = new AbortController();
  let cached: { token: string; refreshAt: number } | undefined;
  let refreshing: Promise<string> | undefined;

  async function refresh(): Promise<string> {
    const request = new AbortController();
    let fail: () => void = () => {};
    const expired = new Promise<never>((_, reject) => {
      fail = () => {
        request.abort();
        reject(new GoogleIdentityError());
      };
    });
    const timer = setTimeout(fail, 5000);
    lifetime.signal.addEventListener("abort", fail, { once: true });
    try {
      const result = await Promise.race([expired, Promise.resolve().then(() => {
        if (request.signal.aborted) throw new GoogleIdentityError();
        return provider(request.signal);
      })]);
      const now = Date.now();
      const remaining = result.expiresAt - now;
      if (lifetime.signal.aborted || typeof result.expiresAt !== "number" || !Number.isFinite(remaining) || remaining <= 0 ||
          typeof result.accessToken !== "string" || !/^[-A-Za-z0-9._~+/]+={0,2}$/.test(result.accessToken)) {
        throw new GoogleIdentityError();
      }
      cached = { token: result.accessToken, refreshAt: now + remaining - Math.min(60000, remaining / 5) };
      return cached.token;
    } catch {
      throw new GoogleIdentityError();
    } finally {
      clearTimeout(timer);
      lifetime.signal.removeEventListener("abort", fail);
    }
  }

  return {
    async getAccessToken() {
      if (lifetime.signal.aborted) throw new GoogleIdentityError();
      if (cached && Date.now() < cached.refreshAt) return cached.token;
      cached = undefined;
      refreshing ??= refresh().finally(() => { refreshing = undefined; });
      return refreshing;
    },
    invalidate() { cached = undefined; },
    close() {
      cached = undefined;
      lifetime.abort();
    }
  };
}
