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

/** Synology DSM WebAPI (105-107, 119) 与 Drive v2 网关 (1002) 会话失效或会话无权限错误码 */
const AUTH_ERROR_CODES = new Set<number>([105, 106, 107, 119, 1002]);

/** 判断 SynologyApiError 是否代表会话失效或无访问权限（不将通用错误码 400/401 误判为会话失效）。 */
function isAuthApiError(error: SynologyApiError): boolean {
    if (error.status === 401) return true;
    const numericCode = typeof error.code === 'string' ? Number(error.code) : error.code;
    return typeof numericCode === 'number' && Number.isInteger(numericCode) && AUTH_ERROR_CODES.has(numericCode);
}

/** 递归检查错误链中是否包含 HTTP 401 或 HTTP 200 业务鉴权错误。 */
export function isAuthError(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 8 && current; depth++) {
        if (current instanceof SynologyApiError) return isAuthApiError(current);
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
