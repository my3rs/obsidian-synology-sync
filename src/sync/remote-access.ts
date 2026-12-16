import { SynologyClient } from '../api/client';
import { normalizeRemoteFolder, parseDsmVolumePath } from '../api/paths';
import { isAuthError } from '../api/response';
import { t } from '../locales';
import { assertActive } from './cancellation';

/** 异步删除确认默认退避序列（毫秒），总等待约 4.25 秒 */
const DEFAULT_DELETE_WAIT_DELAYS: readonly number[] = [150, 300, 600, 1200, 2000];

function normalizeTargetFolder(folder: string): string {
    const trimmed = folder.trim().replace(/\/+$/, '');
    if (!trimmed) return '';
    return parseDsmVolumePath(trimmed) ? trimmed : normalizeRemoteFolder(trimmed);
}

export function syncTarget(nasUrl: string, username: string, folder: string): string {
    return JSON.stringify([nasUrl.replace(/\/+$/, ''), username, normalizeTargetFolder(folder)]);
}

/** 规范化已持久化的 target 字符串，向后兼容旧版未补全 /mydrive 前缀的 sync_data.json。 */
export function canonicalSyncTarget(target: string): string {
    try {
        const parsed: unknown = JSON.parse(target);
        if (Array.isArray(parsed) && parsed.length === 3 && parsed.every(item => typeof item === 'string')) {
            return syncTarget(parsed[0] as string, parsed[1] as string, parsed[2] as string);
        }
    } catch { /* 保持非三元组 target 原值用于兼容测试标识 */ }
    return target;
}

/** 保留底层原始错误引用，确保上层可识别鉴权错误与原始诊断信息。 */
function wrapWithOriginalError(message: string, originalError: unknown): Error {
    return Object.assign(new Error(message), { originalError });
}

/** 支持 AbortSignal 的短时等待，兼容浏览器与 Node 测试环境。 */
async function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    assertActive(signal);
    await new Promise<void>((resolve, reject) => {
        const clear = window.clearTimeout ?? clearTimeout;
        const onAbort = () => {
            clear(timer);
            try { assertActive(signal); } catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
        };
        const timer = window.setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
    assertActive(signal);
}

/** Validate the legacy client's result at the sync boundary without changing its requests. */
export async function listRemoteFiles(client: SynologyClient, path: string) {
    try {
        const result = await client.listFiles(path) as { success?: boolean; data?: { total?: number; items?: Array<{ name: string; path: string; type?: string; isdir?: boolean; size?: number }> } };
        const items = result?.data?.items;
        if (result?.success === false || !Array.isArray(items)
            || items.some(item => !item || typeof item.name !== 'string')
            || !Number.isSafeInteger(result.data?.total) || result.data?.total !== items.length) {
            throw new Error(t('safety.invalidResponse'));
        }
        return items;
    } catch (error) {
        throw wrapWithOriginalError(
            t('api.listFailed', { path, error: error instanceof Error ? error.message : String(error) }),
            error
        );
    }
}

export async function hasRemoteFile(client: SynologyClient, path: string): Promise<boolean> {
    const slash = path.lastIndexOf('/');
    return (await listRemoteFiles(client, path.slice(0, slash))).some(item => item.name === path.slice(slash + 1));
}

/** Read existing records directly, as before the refactor. Only absence needs a listing. */
export async function readRemoteRecord(client: SynologyClient, path: string): Promise<ArrayBuffer | null> {
    try { return await client.downloadFile(path); }
    catch (error) {
        // 会话已失效或无权限时无需再发起注定失败的目录列举，直接透传鉴权错误
        if (isAuthError(error)) throw error;
        // Download/metadata error codes alone cannot prove absence. Preserve both errors for diagnosis.
        try {
            if (!await hasRemoteFile(client, path)) return null;
        } catch (listingError) {
            const downloadMsg = error instanceof Error ? error.message : String(error);
            const listMsg = listingError instanceof Error ? listingError.message : String(listingError);
            const combined = downloadMsg && downloadMsg !== listMsg ? `${downloadMsg}; ${listMsg}` : listMsg;
            throw wrapWithOriginalError(
                t('safety.recordReadFailed', { path, error: combined }),
                listingError
            );
        }
        throw error;
    }
}

/**
 * 调用异步 /v2/files/delete 并轮询父目录，确认目标真正消失后返回。
 * 专用于锁与事务日志等删后立即重入的控制面关键路径，避免异步任务延迟引发虚假竞态。
 */
export async function deleteRemoteAndWait(
    client: SynologyClient,
    path: string,
    signal?: AbortSignal,
    delays: readonly number[] = DEFAULT_DELETE_WAIT_DELAYS
): Promise<void> {
    assertActive(signal);
    await client.deleteFile(path);
    for (let attempt = 0; ; attempt++) {
        assertActive(signal);
        if (!await hasRemoteFile(client, path)) return;
        if (attempt >= delays.length) throw new Error(t('safety.deletePending', { path }));
        await waitWithSignal(delays[attempt]!, signal);
    }
}
