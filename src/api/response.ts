import { t } from '../locales';

export interface ApiResponse {
    success?: boolean;
    error?: { code?: number | string };
    data?: Record<string, unknown>;
}

export class SynologyApiError extends Error {
    constructor(readonly code: number | string | undefined, readonly status: number) {
        super(`${status >= 400 ? `HTTP ${status}: ` : ''}API Error Code: ${code ?? 'Unknown'}`);
        this.name = 'SynologyApiError';
    }
}

type Response = { status: number; text: string; json: unknown };

export function checkResponseError(response: Response): void {
    const json = response.json as ApiResponse | null;
    if (json?.success === false || (response.status >= 400 && json?.error)) {
        throw new SynologyApiError(json?.error?.code, response.status);
    }
    if (response.status >= 400) throw new Error(`HTTP ${response.status}: ${response.text || `HTTP ${response.status}`}`);
}

/** 递归检查错误链中是否包含 HTTP 401 未授权错误。 */
export function isAuthError(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current; depth++) {
        if (current instanceof SynologyApiError) return current.status === 401;
        if (current instanceof Error && /\bHTTP\s+401\b/.test(current.message)) return true;
        if (typeof current === 'object' && 'originalError' in current) {
            current = (current as { originalError?: unknown }).originalError;
            continue;
        }
        break;
    }
    return false;
}

/** 格式化面向用户的 API 错误提示，对 401 未授权提供清晰引导并保留原始错误码。 */
export function formatApiError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    return isAuthError(error) ? t('error.unauthorized', { error: raw }) : raw;
}

/** A proxy/login page or truncated JSON must never acknowledge a remote mutation. */
export function requireApiSuccess(response: Response): ApiResponse {
    checkResponseError(response);
    const json = response.json as ApiResponse | null;
    if (json?.success !== true) throw new Error(t('safety.invalidResponse'));
    return json;
}
