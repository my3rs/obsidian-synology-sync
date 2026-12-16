import { SynologyClient } from '../api/client';
import { t } from '../locales';
import { ensureSyncFolder } from './remote-folders';

type Operation = 'createFolder' | 'createLock' | 'prepareFolder' | 'upload' | 'download' | 'delete' | 'list';

export class SyncOperationError extends Error {
    constructor(readonly operation: Operation, readonly path: string, readonly originalError: unknown) {
        const detail = originalError instanceof Error ? originalError.message : String(originalError);
        // The legacy client can repeat the HTTP status when the response body is the same status.
        const message = detail.replace(/\bHTTP\s*[:：]?\s*(\d{3})\s*[:：]?\s*HTTP\s*[:：]?\s*\1\b/gi, 'HTTP $1');
        super(t('sync.operationFailed', { operation: t(`sync.operation.${operation}`), path, error: message }));
        this.name = 'SyncOperationError';
    }
}

async function run<T>(operation: Operation, path: string, task: () => Promise<T>): Promise<T> {
    try { return await task(); }
    catch (error) {
        if (error instanceof SyncOperationError) throw error;
        throw new SyncOperationError(operation, path, error);
    }
}

/** Sync-specific folder safety and context, using the existing API request implementations. */
export function withRemoteDiagnostics(client: SynologyClient): SynologyClient {
    // 单轮同步内缓存已确认存在的远端目录，避免每次上传都逐层重复探测全部祖先目录
    const ensuredFolders = new Set<string>();
    const invalidateFolderCache = (path: string) => {
        const prefix = path + '/';
        for (const cached of [...ensuredFolders]) {
            if (cached === path || cached.startsWith(prefix)) ensuredFolders.delete(cached);
        }
    };

    return new Proxy(client, {
        get(target, property, receiver): unknown {
            switch (property) {
                case 'createFolder': return (path: string, action: 'overwrite' | 'stop' = 'overwrite') =>
                    run(action === 'stop' ? 'createLock' : 'createFolder', path, () => target.createFolder(path, action));
                case 'ensureRemoteFolder': return (path: string) =>
                    run('prepareFolder', path, () => ensureSyncFolder(target, path, ensuredFolders));
                case 'uploadFile': return (path: string, buffer: ArrayBuffer) => run('upload', path, async () => {
                    const parent = path.slice(0, path.lastIndexOf('/'));
                    const wasCached = ensuredFolders.has(parent);
                    if (!wasCached) await ensureSyncFolder(target, parent, ensuredFolders);
                    try {
                        // 禁用遗留的 code-1000 覆盖重建父目录回退，防止误覆写含同步锁的目录
                        return await target.uploadFile(path, buffer, true);
                    } catch (error) {
                        // 仅当父目录命中了本轮缓存时才失效重探测并重试一次，避免中途外部删目录引发失败
                        if (!wasCached) throw error;
                        invalidateFolderCache(parent);
                        await ensureSyncFolder(target, parent, ensuredFolders);
                        return target.uploadFile(path, buffer, true);
                    }
                });
                case 'downloadFile': return (path: string) => run('download', path, () => target.downloadFile(path));
                case 'deleteFile': return (path: string) => run('delete', path, async () => {
                    invalidateFolderCache(path);
                    return target.deleteFile(path);
                });
                case 'listFiles': return (path: string) => run('list', path, () => target.listFiles(path));
                default: return Reflect.get(target, property, receiver) as unknown;
            }
        }
    });
}
