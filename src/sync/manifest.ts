import { SynologyClient } from '../api/client';
import { isAuthError } from '../api/response';
import { isHash, record, validPath } from './validation';
import { t } from '../locales';
import { deleteRemoteAndWait, hasRemoteFile, listRemoteFiles, readRemoteRecord } from './remote-access';
import { SyncOperationError } from './remote-diagnostics';
import { diagnoseLockRead } from './lock-diagnostics';
import { assertActive } from './cancellation';

export interface ManifestEntry {
    rev: number;
    hash: string;
    size: number;
    updatedBy: string;
    updatedAt: number;
    deleted?: boolean;
    deletedAt?: number;
}

export interface SyncManifest {
    schemaVersion: 1;
    files: Record<string, ManifestEntry>;
}

export class SyncLockedError extends Error {
    constructor() { super(t('safety.locked')); this.name = 'SyncLockedError'; }
}

export function validateManifest(value: unknown): asserts value is SyncManifest {
    if (!record(value) || value.schemaVersion !== 1 || !record(value.files)) throw new Error(t('safety.invalidManifest'));
    for (const [path, entry] of Object.entries(value.files)) {
        if (!validPath(path) || !record(entry) || !Number.isSafeInteger(entry.rev) || Number(entry.rev) < 1
            || typeof entry.updatedBy !== 'string' || typeof entry.updatedAt !== 'number' || !Number.isFinite(entry.updatedAt)
            || typeof entry.size !== 'number' || entry.size < 0 || !Number.isFinite(entry.size)
            || (entry.deleted !== undefined && typeof entry.deleted !== 'boolean')
            || (entry.deleted ? entry.hash !== '' : !isHash(entry.hash))) throw new Error(t('safety.invalidManifest'));
    }
}

/** 从 .sync_lock/owner.json 中提取锁令牌，兼容新版 JSON 元数据与旧版纯文本令牌。 */
function parseLockOwnerToken(rawText: string): string {
    const trimmed = rawText.trim();
    if (trimmed.startsWith('{')) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (record(parsed) && typeof parsed.token === 'string') return parsed.token;
        } catch { /* 非 JSON 纯文本令牌直接回退原字符串 */ }
    }
    return rawText;
}

/** Exclusive, non-expiring directory. Never reclaim a lock from a possibly suspended writer. */
export class ManifestManager {
    private token = '';

    constructor(private client: SynologyClient, private remoteFolder: string, private signal?: AbortSignal) {}

    private path(name: string) { return `${this.remoteFolder}/${name}`; }

    private async createExclusiveLockDir(): Promise<{ success?: boolean } | null> {
        for (let attempt = 0; attempt < 2; attempt++) {
            assertActive(this.signal);
            try {
                return await this.client.createFolder(this.path('.sync_lock'), 'stop') as { success?: boolean } | null;
            } catch (error) {
                if (isAuthError(error)) throw error;
                // 竞争设备可能正持有锁，或恰好在 createFolder 冲突后、hasRemoteFile 前刚释放锁（TOCTOU）
                let held: boolean | null = null;
                try { held = await hasRemoteFile(this.client, this.path('.sync_lock')); } catch { /* 保留原始建目录错误 */ }
                if (held === true) throw new SyncLockedError();
                if (held === false && attempt === 0) continue;
                throw error;
            }
        }
        throw new Error(t('safety.locked'));
    }

    /** 仅当确认锁目录为空或 owner.json 严格属于本机本次生成的 token 时才清理，绝不误删其他写入者的锁。 */
    private async cleanupUnownedLock(candidateToken: string): Promise<void> {
        try {
            const lockDir = this.path('.sync_lock');
            const items = await listRemoteFiles(this.client, lockDir);
            if (items.length === 0) {
                await deleteRemoteAndWait(this.client, lockDir);
                return;
            }
            if (items.length === 1 && items[0]?.name === 'owner.json') {
                const ownerBytes = await readRemoteRecord(this.client, this.path('.sync_lock/owner.json'));
                if (ownerBytes !== null && parseLockOwnerToken(new TextDecoder().decode(ownerBytes)) === candidateToken) {
                    await deleteRemoteAndWait(this.client, lockDir);
                }
            }
        } catch {
            // 清理失败时保留原始获取锁异常，不确定归属时宁可保留锁目录
        }
    }

    async acquireLock(deviceId: string): Promise<boolean> {
        assertActive(this.signal);
        await this.client.ensureRemoteFolder(this.remoteFolder);
        const created = await this.createExclusiveLockDir();
        if (created?.success !== true) throw new Error(t('safety.invalidResponse'));
        const candidateToken = crypto.randomUUID();
        this.token = candidateToken;
        try {
            assertActive(this.signal);
            // 写入包含设备标识与加锁时间的 JSON，便于排障且向下兼容纯文本令牌校验
            const payload = JSON.stringify({ token: this.token, deviceId, acquiredAt: Date.now() });
            await this.client.uploadFile(this.path('.sync_lock/owner.json'), new TextEncoder().encode(payload).buffer);
            await this.assertLock();
        } catch (error) {
            this.token = '';
            await this.cleanupUnownedLock(candidateToken);
            throw error;
        }
        return true;
    }

    async assertLock(): Promise<void> {
        if (!this.token) throw new Error(t('safety.locked'));
        const owner = parseLockOwnerToken(new TextDecoder().decode(await this.readLockOwner()));
        if (owner !== this.token) throw new Error(t('safety.locked'));
    }

    private async sleepLockRetry(ms: number): Promise<void> {
        assertActive(this.signal);
        await new Promise<void>((resolve, reject) => {
            const clear = window.clearTimeout ?? clearTimeout;
            const onAbort = () => {
                clear(timer);
                try { assertActive(this.signal); } catch (err) { reject(err instanceof Error ? err : new Error(String(err))); }
            };
            const timer = window.setTimeout(() => {
                this.signal?.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            this.signal?.addEventListener('abort', onAbort, { once: true });
        });
        assertActive(this.signal);
    }

    private async readLockOwner(): Promise<ArrayBuffer> {
        for (let attempt = 0; ; attempt++) {
            try {
                return await this.client.downloadFile(this.path('.sync_lock/owner.json'));
            } catch (error) {
                const original = error instanceof SyncOperationError ? error.originalError : error;
                // Some lock reads fail with a bare HTTP 400 after earlier reads succeeded.
                // Retry only this read, never a mutation or a specific API/authentication error.
                const bare400 = original instanceof Error && /^HTTP\s*:?\s*400(?:\s*:\s*HTTP\s*:?\s*400)?\s*$/i.test(original.message);
                if (!bare400) throw error;
                if (attempt >= 2) throw await diagnoseLockRead(this.client, this.path('.sync_lock/owner.json'), error);
                await this.sleepLockRetry(500 * (attempt + 1));
            }
        }
    }

    async releaseLock(_deviceId: string): Promise<void> {
        await this.assertLock();
        // 锁释放会在中断后的 finally 中执行，此处不传 AbortSignal，确保锁被确认删除
        await deleteRemoteAndWait(this.client, this.path('.sync_lock'));
        this.token = '';
    }

    async downloadManifest(): Promise<SyncManifest> {
        const buffer = await readRemoteRecord(this.client, this.path('.sync_manifest.json'));
        if (buffer === null) return { schemaVersion: 1, files: {} };
        const parsed: unknown = JSON.parse(new TextDecoder().decode(buffer));
        validateManifest(parsed);
        return parsed;
    }

    async uploadManifest(manifest: SyncManifest, _deviceId: string): Promise<void> {
        validateManifest(manifest);
        await this.assertLock();
        // Tombstones are retained until every offline peer can be accounted for.
        await this.client.uploadFile(this.path('.sync_manifest.json'), new TextEncoder().encode(JSON.stringify(manifest)).buffer);
    }
}
