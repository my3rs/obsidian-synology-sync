export function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function validPath(path: string): boolean {
    return path.length > 0 && !path.includes('\\')
        && ![...path].some(ch => ch.charCodeAt(0) < 32)
        && !path.split('/').some(part =>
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

export type ExternalDeletePolicy = 'preserve-local' | 'delete-local';
export const DEFAULT_EXTERNAL_DELETE_POLICY: ExternalDeletePolicy = 'preserve-local';

/** 规范化远端外部删除处理策略，非法或未配置值默认回退为保留本地文件并重传 */
export function normalizeExternalDeletePolicy(value: unknown): ExternalDeletePolicy {
    return value === 'delete-local' ? 'delete-local' : DEFAULT_EXTERNAL_DELETE_POLICY;
}

export type PathCollisionPolicy = 'block' | 'rename';
export const DEFAULT_PATH_COLLISION_POLICY: PathCollisionPolicy = 'block';

/** 规范化同名与大小写路径冲突处理策略，默认阻断提示并保护既有双链 */
export function normalizePathCollisionPolicy(value: unknown): PathCollisionPolicy {
    return value === 'rename' ? 'rename' : DEFAULT_PATH_COLLISION_POLICY;
}
