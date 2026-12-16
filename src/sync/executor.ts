import { App, TFile } from 'obsidian';
import { SynologyClient } from '../api/client';
import { LocalFS } from '../fs/local';
import { t } from '../locales';
import { LocalFileInfo, SyncPlan } from './differ';
import { ManifestManager, SyncManifest } from './manifest';
import { SyncState } from './state';
import { RemoteTransaction } from './transaction';
import { calculateSHA256 } from './utils';
import { SyncLogger } from './logger';
import { hasRemoteFile } from './remote-access';
import { assertActive } from './cancellation';
import { isAuthError } from '../api/response';
import { DEFAULT_MAX_FILE_SIZE_MB, normalizeMaxFileSizeMB } from './validation';
import { pathsCollideOnDisk } from './collisions';

export class PlanExecutor {
    private fs: LocalFS;
    constructor(private app: App, private client: SynologyClient, private state: SyncState,
        private logger: SyncLogger, private manager: ManifestManager, private transaction: RemoteTransaction,
        private folder: string, private signal?: AbortSignal, private maxFileSizeMB = DEFAULT_MAX_FILE_SIZE_MB) {
        this.fs = new LocalFS(app, signal);
    }

    private async unchanged(path: string, expected: LocalFileInfo | undefined): Promise<void> {
        assertActive(this.signal);
        const current = await this.fs.read(path);
        if (expected ? !current || await calculateSHA256(current) !== expected.hash : current !== null) {
            throw new Error(t('safety.localChanged', { path }));
        }
        assertActive(this.signal);
    }

    private snapshot(path: string, manifest: SyncManifest) {
        const file = this.app.vault.getAbstractFileByPath(path);
        const entry = manifest.files[path];
        if (!(file instanceof TFile) || !entry || entry.deleted) throw new Error(t('safety.localChanged', { path }));
        this.state.updateFileState(path, {
            localMtime: file.stat.mtime,
            localSize: file.stat.size,
            localHash: entry.hash,
            syncedRev: entry.rev,
            syncedHash: entry.hash
        });
    }

    /** 校验远端文件与清单一致；返回远端实际是否存在（若已在协议外被手动删除返回 false 以免死锁）。 */
    private async remoteUnchanged(path: string, manifest: SyncManifest): Promise<boolean> {
        const entry = manifest.files[path];
        if (entry && !entry.deleted) {
            const remotePath = `${this.folder}/${path}`;
            let remoteBytes: ArrayBuffer;
            try {
                remoteBytes = await this.client.downloadFile(remotePath);
            } catch (error) {
                if (isAuthError(error)) throw error;
                if (!await hasRemoteFile(this.client, remotePath)) return false;
                throw error;
            }
            if (await calculateSHA256(remoteBytes) !== entry.hash) throw new Error(t('safety.hashMismatch'));
            return true;
        } else if (await hasRemoteFile(this.client, `${this.folder}/${path}`)) {
            // A file created outside the protocol must first be discovered by a full scan.
            throw new Error(t('safety.hashMismatch'));
        }
        return true;
    }

    private async upload(path: string, manifest: SyncManifest, deviceId: string, expected: LocalFileInfo | undefined) {
        await this.unchanged(path, expected);
        const buffer = await this.fs.read(path);
        if (!buffer) throw new Error(t('safety.localChanged', { path }));
        const hash = await calculateSHA256(buffer);
        const next: SyncManifest = { schemaVersion: 1, files: { ...manifest.files, [path]: {
            rev: (manifest.files[path]?.rev ?? 0) + 1, hash, size: buffer.byteLength,
            updatedBy: deviceId, updatedAt: Date.now()
        } } };
        const remotePath = `${this.folder}/${path}`;
        if (!manifest.files[path] || manifest.files[path].deleted) {
            // The original uploader creates missing parents; preflight must not list them before creation.
            await this.client.ensureRemoteFolder(remotePath.slice(0, remotePath.lastIndexOf('/')));
        }
        const existsOnRemote = await this.remoteUnchanged(path, manifest);
        if (!existsOnRemote) {
            await this.client.ensureRemoteFolder(remotePath.slice(0, remotePath.lastIndexOf('/')));
        }
        await this.transaction.commit(path, next, deviceId, buffer, existsOnRemote ? manifest.files[path] : undefined);
        manifest.files = next.files;
        this.snapshot(path, manifest);
        await this.logger.addLog({ action: 'Upload', file: path });
    }

    private assertWithinSizeLimit(path: string, byteLength: number): void {
        const maxSizeMB = normalizeMaxFileSizeMB(this.maxFileSizeMB);
        if (byteLength > maxSizeMB * 1024 * 1024) {
            throw new Error(t('safety.largeFile', { path, limit: String(maxSizeMB) }));
        }
    }

    private async download(path: string, manifest: SyncManifest, expected: LocalFileInfo | undefined, preserveAll = false) {
        const declaredSize = manifest.files[path]?.size ?? 0;
        this.assertWithinSizeLimit(path, declaredSize);
        const buffer = await this.client.downloadFile(`${this.folder}/${path}`);
        this.assertWithinSizeLimit(path, buffer.byteLength);
        if (await calculateSHA256(buffer) !== manifest.files[path]?.hash) throw new Error(t('safety.hashMismatch'));
        await this.unchanged(path, expected);
        // Preserve the replaced bytes before any asynchronous filesystem write.
        const previous = await this.fs.read(path);
        if (previous) {
            const hash = await calculateSHA256(previous);
            if (hash !== manifest.files[path]?.hash && (preserveAll || hash !== this.state.getFileState(path)?.localHash)) await this.preserve(path, previous);
        }
        await this.unchanged(path, expected);
        await this.fs.writeChecked(path, buffer, previous);
        this.snapshot(path, manifest);
        await this.logger.addLog({ action: 'Download', file: path });
    }

    private async preserve(path: string, buffer: ArrayBuffer): Promise<string> {
        assertActive(this.signal);
        const hash = await calculateSHA256(buffer);
        const slash = path.lastIndexOf('/');
        const dot = path.lastIndexOf('.');
        const split = dot > slash ? dot : path.length;
        const copy = `${path.slice(0, split)} (Conflict ${hash})${path.slice(split)}`;
        const existing = await this.fs.read(copy);
        if (existing) {
            if (await calculateSHA256(existing) !== hash) throw new Error(t('safety.copyExists', { path: copy }));
        } else {
            assertActive(this.signal);
            await this.fs.writeChecked(copy, buffer, null);
        }
        return copy;
    }

    private async deleteLocalEntry(path: string, expected: LocalFileInfo | undefined): Promise<void> {
        await this.manager.assertLock();
        await this.unchanged(path, expected);
        await this.fs.delete(path);
        this.state.removeFileState(path);
        await this.logger.addLog({ action: 'Delete Local', file: path });
    }

    private async deleteRemoteEntry(
        path: string,
        manifest: SyncManifest,
        deviceId: string,
        retainedCopies: ReadonlyMap<string, string>,
        uploadedInRun: ReadonlySet<string>
    ): Promise<void> {
        await this.unchanged(path, undefined);
        const copy = retainedCopies.get(path);
        if (copy) {
            const retained = manifest.files[copy];
            if (!retained || retained.deleted || retained.hash !== manifest.files[path]?.hash) throw new Error(t('safety.massDelete'));
            // 仅对外置既有副本重新下载核验；本轮持锁刚上传成功的重命名副本无需重复回拉
            if (!uploadedInRun.has(copy)) await this.remoteUnchanged(copy, manifest);
        }
        const next: SyncManifest = { schemaVersion: 1, files: { ...manifest.files, [path]: {
            rev: (manifest.files[path]?.rev ?? 0) + 1, hash: '', size: 0,
            updatedBy: deviceId, updatedAt: Date.now(), deleted: true, deletedAt: Date.now()
        } } };
        const existsOnRemote = await this.remoteUnchanged(path, manifest);
        await this.transaction.commit(path, next, deviceId, undefined, existsOnRemote ? manifest.files[path] : undefined);
        manifest.files = next.files;
        this.state.removeFileState(path);
        await this.logger.addLog({ action: 'Delete Remote', file: path });
    }

    async execute(plan: SyncPlan, manifest: SyncManifest, deviceId: string, local: Map<string, LocalFileInfo>,
        preserveDownloads = false, retainedCopies: ReadonlyMap<string, string> = new Map()): Promise<boolean> {
        // Sequential operations keep a single durable journal and stop immediately on failure.
        const uploadedInRun = new Set<string>();
        const completedRemoteDeletions = new Set<string>();
        // 若本地将文件替换为同名目录（或反之），先移除旧远端路径再上传新路径，防止父目录创建撞上旧文件
        for (const path of plan.deletionsRemote) {
            if (retainedCopies.has(path)) continue;
            const hasPrefixCollision = [...plan.uploads].some(uploadPath => {
                const a = path.toLowerCase();
                const b = uploadPath.toLowerCase();
                return a !== b && (a.startsWith(b + '/') || b.startsWith(a + '/'));
            });
            if (!hasPrefixCollision) continue;
            await this.deleteRemoteEntry(path, manifest, deviceId, retainedCopies, uploadedInRun);
            completedRemoteDeletions.add(path);
        }
        for (const path of plan.uploads) {
            await this.upload(path, manifest, deviceId, local.get(path));
            uploadedInRun.add(path);
        }
        // 在大小写不敏感磁盘（macOS / Windows）上，先清理与待下载/冲突文件碰撞的本地旧路径（如 note.md -> Note.md），防止下载后误删新文件
        const completedLocalDeletions = new Set<string>();
        const incomingTargets = [...plan.downloads, ...plan.conflicts];
        for (const path of plan.deletionsLocal) {
            if (!incomingTargets.some(target => pathsCollideOnDisk(path, target))) continue;
            await this.deleteLocalEntry(path, local.get(path));
            completedLocalDeletions.add(path);
        }
        for (const path of plan.downloads) await this.download(path, manifest, local.get(path), preserveDownloads);
        for (const path of plan.conflicts) {
            assertActive(this.signal);
            const entry = manifest.files[path];
            if (!entry || entry.deleted) {
                // Preserve an unknown local file against an existing deletion as a separate file.
                await this.unchanged(path, local.get(path));
                const buffer = await this.fs.read(path);
                if (buffer) await this.preserve(path, buffer);
                await this.unchanged(path, local.get(path));
                await this.fs.delete(path);
                this.state.removeFileState(path);
            } else if (!local.has(path)) {
                await this.download(path, manifest, undefined);
            } else {
                const buffer = await this.client.downloadFile(`${this.folder}/${path}`);
                if (await calculateSHA256(buffer) !== entry.hash) throw new Error(t('safety.hashMismatch'));
                const copy = await this.preserve(path, buffer);
                // Publish the preserved remote version before replacing its original path.
                const copyInfo = { hash: entry.hash, mtime: 0 };
                if (manifest.files[copy]?.hash !== entry.hash) {
                    await this.upload(copy, manifest, deviceId, copyInfo);
                    uploadedInRun.add(copy);
                }
                await this.upload(path, manifest, deviceId, local.get(path));
                uploadedInRun.add(path);
            }
            await this.logger.addLog({ action: 'Conflict', file: path, details: t('safety.conflictPreserved') });
        }
        for (const path of plan.deletionsRemote) {
            if (completedRemoteDeletions.has(path)) continue;
            await this.deleteRemoteEntry(path, manifest, deviceId, retainedCopies, uploadedInRun);
        }
        for (const path of plan.deletionsLocal) {
            if (completedLocalDeletions.has(path)) continue;
            await this.deleteLocalEntry(path, local.get(path));
        }
        for (const path of plan.snapshotClears) this.state.removeFileState(path);
        for (const [path, entry] of plan.snapshotUpdates) {
            await this.unchanged(path, local.get(path));
            this.state.updateFileState(path, entry);
        }
        await this.logger.flush();
        return Object.values(plan).some((value: Set<string> | Map<string, unknown>) => value.size > 0);
    }
}
