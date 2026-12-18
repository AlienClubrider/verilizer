// Port to the Verilizer server's HTTP API (docs/CONTRACT.md). Tools depend on this interface, not on fetch.

export interface VerilizerApi {
  readonly baseUrl: string;
  get<T = unknown>(path: string): Promise<T>;
  post<T = unknown>(path: string, body?: unknown): Promise<T>;
  put<T = unknown>(path: string, body?: unknown): Promise<T>;
  del<T = unknown>(path: string): Promise<T>;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export const DEFAULT_BASE_URL = "http://127.0.0.1:8895";

export function httpApi(baseUrl = process.env.VERILIZER_URL || process.env.VERIFY_URL || DEFAULT_BASE_URL, timeoutMs = 30_000): VerilizerApi {
  const base = baseUrl.replace(/\/+$/, "");
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(base + path, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const why = (e as Error).name === "TimeoutError" ? `did not answer within ${timeoutMs / 1000}s` : "is not reachable";
      throw new ApiError(`The Verilizer server at ${base} ${why}. Start it with "verilizer start" (or set VERILIZER_URL), then try again.`, 0);
    }
    const text = await res.text();
    let data: unknown = undefined;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
    if (!res.ok) {
      const msg = data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : `HTTP ${res.status} from ${method} ${path}`;
      throw new ApiError(msg, res.status);
    }
    return data as T;
  };
  return {
    baseUrl: base,
    get: (p) => call("GET", p),
    post: (p, b) => call("POST", p, b ?? {}),
    put: (p, b) => call("PUT", p, b ?? {}),
    del: (p) => call("DELETE", p),
  };
}
