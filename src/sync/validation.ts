export function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function validPath(path: string): boolean {
    return path.length > 0 && !path.includes('\\') && !path.split('/').some(part =>
        !part || part === '.' || part === '..' || part.startsWith('.') || part === '__proto__' || part === 'constructor' || part === 'prototype');
}

export function isHash(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export const DEFAULT_MAX_FILE_SIZE_MB = 50;
export const MIN_MAX_FILE_SIZE_MB = 1;
export const MAX_MAX_FILE_SIZE_MB = 1024;

/** 规范化单文件大小上限（MB），非法值回退默认值并限制在安全范围内 */
export function normalizeMaxFileSizeMB(value: unknown): number {
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num) || num < MIN_MAX_FILE_SIZE_MB) return DEFAULT_MAX_FILE_SIZE_MB;
    return Math.min(MAX_MAX_FILE_SIZE_MB, Math.floor(num));
}
