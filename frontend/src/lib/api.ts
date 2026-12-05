/** Error returned by the scheduler API: { error: { code, message, requestId, details? } }. */
export class ApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId?: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** True when the server certainly did not act on the request, so it is safe to change and resend. */
  public get definitelyRejected(): boolean {
    return this.status === 400 || this.status === 401 || this.status === 403 || this.status === 404 || this.status === 413 || this.status === 422;
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/backend/${path}`, { cache: 'no-store', ...init });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Could not reach the server. Check your connection and try again.');
  }
  const payload = (await response.json().catch(() => null)) as
    | (T & { error?: { code?: string; message?: string; requestId?: string; details?: unknown } })
    | null;
  if (!response.ok || payload === null) {
    const error = payload?.error;
    throw new ApiError(
      response.status,
      error?.code ?? 'UNKNOWN',
      error?.message ?? `Request failed (${response.status})`,
      error?.requestId ?? response.headers.get('x-request-id') ?? undefined,
      error?.details,
    );
  }
  return payload;
}
