import { SynologyClient } from '../api/client';
import { ManifestEntry, ManifestManager, SyncManifest, validateManifest } from './manifest';
import { calculateSHA256 } from './utils';
import { isHash, record, validPath } from './validation';
import { t } from '../locales';
import { deleteRemoteAndWait, hasRemoteFile, readRemoteRecord } from './remote-access';
import { assertActive } from './cancellation';

interface PendingJournal {
    schemaVersion?: number;
    path: string;
    manifest: SyncManifest;
    previousHash?: string | null;
}

/** 标识确定性的 WAL 损坏或远端内容分叉异常（区别于瞬时网络/鉴权错误）。 */
export class UnrecoverableJournalError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UnrecoverableJournalError';
    }
}

/** One write-ahead remote operation at a time, replayable after any network/process failure. */
export class RemoteTransaction {
    constructor(private client: SynologyClient, private manager: ManifestManager, private folder: string, private signal?: AbortSignal) {}
    private path(name: string) { return `${this.folder}/${name}`; }

    async recover(deviceId: string, discardUnrecoverable = false): Promise<void> {
        assertActive(this.signal);
        await this.manager.assertLock();
        const buffer = await readRemoteRecord(this.client, this.path('.sync_pending.json'));
        if (buffer === null) {
            if (discardUnrecoverable) await this.cleanupPendingDataIfPresent();
            return;
        }
        try {
            await this.replayPendingJournal(buffer, deviceId, discardUnrecoverable);
        } catch (error) {
            // 仅在用户显式触发“恢复中断的同步”且确认为确定性 WAL 损坏/分叉时才清理日志，瞬时网络或鉴权失败绝不误删
            if (!discardUnrecoverable || !(error instanceof UnrecoverableJournalError)) throw error;
            await this.discardPendingJournal();
        }
    }

    private async replayPendingJournal(buffer: ArrayBuffer, deviceId: string, discardUnrecoverable: boolean): Promise<void> {
        const journal = this.parseJournal(buffer);
        const entry = journal.manifest.files[journal.path]!;
        const current = await this.manager.downloadManifest();
        this.verifyMonotonicity(current, journal.manifest);

        // 旧版日志未记录 previousHash，仅当远端尚未提交该修订时才可安全推断其基线哈希
        const previous = current.files[journal.path];
        const previousHash = journal.schemaVersion === 2 ? journal.previousHash
            : !previous ? null : previous.rev < entry.rev ? (previous.deleted ? null : previous.hash) : undefined;
        const content = await readRemoteRecord(this.client, this.path(journal.path));
        const currentHash = content === null ? null : await calculateSHA256(content);
        const desiredHash = entry.deleted ? null : entry.hash;
        if (currentHash !== desiredHash && currentHash !== previousHash) {
            throw new UnrecoverableJournalError(t('safety.pendingChanged', { path: journal.path }));
        }

        assertActive(this.signal);
        await this.manager.assertLock();
        if (currentHash !== desiredHash) {
            if (entry.deleted) {
                assertActive(this.signal);
                await deleteRemoteAndWait(this.client, this.path(journal.path), this.signal);
            } else {
                const payload = await this.readVerifiedPayload(entry.hash, discardUnrecoverable);
                assertActive(this.signal);
                await this.manager.assertLock();
                assertActive(this.signal);
                await this.client.uploadFile(this.path(journal.path), payload);
            }
        }
        assertActive(this.signal);
        await this.manager.uploadManifest(journal.manifest, deviceId);
        // 必须先删除 .sync_pending.json（事务提交边界），再清理 .sync_pending_data，保证断网重试幂等
        await this.discardPendingJournal();
    }

    private parseJournal(buffer: ArrayBuffer): PendingJournal {
        let journal: unknown;
        try {
            journal = JSON.parse(new TextDecoder().decode(buffer));
        } catch {
            throw new UnrecoverableJournalError(t('safety.invalidManifest'));
        }
        if (!record(journal) || typeof journal.path !== 'string' || !validPath(journal.path)) {
            throw new UnrecoverableJournalError(t('safety.invalidManifest'));
        }
        try {
            validateManifest(journal.manifest);
        } catch (error) {
            throw new UnrecoverableJournalError(error instanceof Error ? error.message : t('safety.invalidManifest'));
        }
        const entry = journal.manifest.files[journal.path];
        if (!entry) throw new UnrecoverableJournalError(t('safety.invalidManifest'));
        if (journal.schemaVersion !== undefined && journal.schemaVersion !== 2) {
            throw new UnrecoverableJournalError(t('safety.invalidManifest'));
        }
        if (journal.schemaVersion === 2 && journal.previousHash !== null && !isHash(journal.previousHash)) {
            throw new UnrecoverableJournalError(t('safety.invalidManifest'));
        }
        return journal as unknown as PendingJournal;
    }

    private verifyMonotonicity(current: SyncManifest, nextManifest: SyncManifest): void {
        // 完整快照日志绝不允许回滚任何已提交的更高修订版本
        for (const [path, value] of Object.entries(current.files)) {
            const next = nextManifest.files[path];
            if (!next || next.rev < value.rev || (next.rev === value.rev && (next.hash !== value.hash || !!next.deleted !== !!value.deleted))) {
                throw new UnrecoverableJournalError(t('safety.pendingChanged', { path }));
            }
        }
    }

    private async readVerifiedPayload(expectedHash: string, discardUnrecoverable: boolean): Promise<ArrayBuffer> {
        const dataPath = this.path('.sync_pending_data');
        let buffer: ArrayBuffer;
        try {
            buffer = await this.client.downloadFile(dataPath);
        } catch (error) {
            // 仅在显式恢复模式且通过目录列举确认暂存文件确实缺失时，才认定为损坏日志
            if (discardUnrecoverable && !await hasRemoteFile(this.client, dataPath)) {
                throw new UnrecoverableJournalError(t('safety.hashMismatch'));
            }
            throw error;
        }
        if (await calculateSHA256(buffer) !== expectedHash) {
            throw new UnrecoverableJournalError(t('safety.hashMismatch'));
        }
        return buffer;
    }

    private async discardPendingJournal(): Promise<void> {
        assertActive(this.signal);
        await this.manager.assertLock();
        assertActive(this.signal);
        await deleteRemoteAndWait(this.client, this.path('.sync_pending.json'), this.signal);
        await this.cleanupPendingDataIfPresent();
    }

    private async cleanupPendingDataIfPresent(): Promise<void> {
        const dataPath = this.path('.sync_pending_data');
        if (!await hasRemoteFile(this.client, dataPath)) return;
        assertActive(this.signal);
        await this.manager.assertLock();
        assertActive(this.signal);
        await deleteRemoteAndWait(this.client, dataPath, this.signal);
    }

    private async applyStagedCommit(
        path: string,
        manifest: SyncManifest,
        deviceId: string,
        buffer?: ArrayBuffer,
        previous?: ManifestEntry
    ): Promise<void> {
        const entry = manifest.files[path];
        if (!entry) throw new Error(t('safety.invalidManifest'));
        assertActive(this.signal);
        await this.manager.assertLock();
        if (entry.deleted) {
            // 远端尚存文件时执行异步删除并确认消失；若远端已不存在则直接提交墓碑
            if ((previous && !previous.deleted) || await hasRemoteFile(this.client, this.path(path))) {
                assertActive(this.signal);
                await deleteRemoteAndWait(this.client, this.path(path), this.signal);
            }
        } else {
            if (!buffer) throw new Error(t('safety.invalidManifest'));
            assertActive(this.signal);
            await this.client.uploadFile(this.path(path), buffer);
        }
        assertActive(this.signal);
        await this.manager.uploadManifest(manifest, deviceId);
        // 先确认删除 .sync_pending.json（提交边界），再清理 .sync_pending_data
        await this.discardPendingJournal();
    }

    async commit(path: string, manifest: SyncManifest, deviceId: string, buffer?: ArrayBuffer, previous?: ManifestEntry): Promise<void> {
        validateManifest(manifest);
        assertActive(this.signal);
        await this.manager.assertLock();
        if (await readRemoteRecord(this.client, this.path('.sync_pending.json')) !== null) throw new Error(t('safety.pending'));
        assertActive(this.signal);
        if (buffer) await this.client.uploadFile(this.path('.sync_pending_data'), buffer);
        assertActive(this.signal);
        await this.manager.assertLock();
        assertActive(this.signal);
        await this.client.uploadFile(this.path('.sync_pending.json'), new TextEncoder().encode(JSON.stringify({
            schemaVersion: 2, path, manifest, previousHash: !previous || previous.deleted ? null : previous.hash
        })).buffer);
        // 持锁热路径直接复用内存中的已校验 buffer 完成提交，避免回拉 .sync_pending_data 与重复下载旧目标文件
        await this.applyStagedCommit(path, manifest, deviceId, buffer, previous);
    }
}
