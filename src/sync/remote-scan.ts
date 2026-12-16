import { SynologyClient } from '../api/client';
import { SyncManifest } from './manifest';
import { calculateSHA256 } from './utils';
import { DEFAULT_MAX_FILE_SIZE_MB, normalizeMaxFileSizeMB, validPath } from './validation';
import { t } from '../locales';
import { listRemoteFiles } from './remote-access';
import { assertActive } from './cancellation';

/** A failed or malformed traversal never produces a partial authoritative result. */
export async function scanRemote(client: SynologyClient, root: string, manifest: SyncManifest, deviceId: string,
    excluded: (path: string) => boolean = () => false, signal?: AbortSignal,
    maxFileSizeMB = DEFAULT_MAX_FILE_SIZE_MB): Promise<Set<string>> {
    const maxSizeMB = normalizeMaxFileSizeMB(maxFileSizeMB);
    const maxSizeBytes = maxSizeMB * 1024 * 1024;
    const queue = [root];
    const visited = new Set<string>();
    const seenRemotePaths = new Set<string>();
    while (queue.length) {
        assertActive(signal);
        const folder = queue.shift()!;
        if (visited.has(folder)) throw new Error(t('safety.invalidManifest'));
        visited.add(folder);
        const items = await listRemoteFiles(client, folder);
        for (const item of items) {
            assertActive(signal);
            if (typeof item.name !== 'string' || item.name.includes('/') || item.name.includes('\\')) throw new Error(t('safety.invalidManifest'));
            if (item.name.startsWith('.')) continue;
            const remotePath = `${folder}/${item.name}`;
            const path = remotePath.slice(root.length + 1);
            if (!validPath(path)) throw new Error(t('safety.invalidManifest'));
            if (excluded(path)) continue;
            if (item.type === 'dir' || item.type === 'folder' || item.isdir === true) { queue.push(remotePath); continue; }
            seenRemotePaths.add(path);
            // Existing tombstones remain authoritative, including after long offline periods.
            if (manifest.files[path]?.deleted) continue;
            // 下载前先依据列表元数据拦截超大文件，避免移动端内存溢出
            if (typeof item.size === 'number' && item.size > maxSizeBytes) {
                throw new Error(t('safety.largeFile', { path, limit: String(maxSizeMB) }));
            }
            const buffer = await client.downloadFile(remotePath);
            // 兼容未返回 item.size 的服务端或测试替身，下载后再次校验实际字节数
            if (buffer.byteLength > maxSizeBytes) {
                throw new Error(t('safety.largeFile', { path, limit: String(maxSizeMB) }));
            }
            const hash = await calculateSHA256(buffer);
            const previous = manifest.files[path];
            if (previous?.hash !== hash) manifest.files[path] = {
                rev: (previous?.rev ?? 0) + 1, hash, size: buffer.byteLength,
                updatedBy: deviceId, updatedAt: Date.now()
            };
        }
    }
    // 完整列目录后，将清单中未标墓碑但远端已物理消失的幽灵条目单调推进为墓碑，交由引擎按外部删除策略收敛
    const missingRemotePaths = new Set<string>();
    const now = Date.now();
    for (const [path, entry] of Object.entries(manifest.files)) {
        if (entry.deleted || excluded(path) || seenRemotePaths.has(path)) continue;
        missingRemotePaths.add(path);
        manifest.files[path] = {
            rev: entry.rev + 1,
            hash: '',
            size: 0,
            updatedBy: deviceId,
            updatedAt: now,
            deleted: true,
            deletedAt: now
        };
    }
    return missingRemotePaths;
}
