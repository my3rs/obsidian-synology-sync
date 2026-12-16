import { App } from 'obsidian';
import { t } from '../locales';
import { canonicalSyncTarget } from './remote-access';
import { isHash, record, validPath } from './validation';

export interface LocalFileEntry {
    localMtime: number;
    localSize?: number;
    localHash: string;
    syncedRev: number;
    syncedHash: string;
}

export interface LocalSyncData {
    schemaVersion: 2;
    deviceId: string;
    target: string;
    files: Record<string, LocalFileEntry>;
}

export class SyncState {
    private data: LocalSyncData;
    private path: string;
    private recoveredFromBackup = false; // 标记当前内存快照是否由 .bak 恢复，决定下次 save() 写入顺序

    constructor(private app: App, pluginDir: string, private target = '') {
        this.path = `${pluginDir}/sync_data.json`.replace(/\/\//g, '/');
        this.data = this.empty();
    }

    private empty(): LocalSyncData {
        return { schemaVersion: 2, deviceId: crypto.randomUUID(), target: this.target, files: {} };
    }

    async load() {
        this.data = this.empty();
        this.recoveredFromBackup = false;
        let failure: Error | undefined;
        for (const path of [this.path, `${this.path}.bak`]) {
            if (!await this.app.vault.adapter.exists(path)) continue;
            try {
                const parsed: unknown = JSON.parse(await this.app.vault.adapter.read(path));
                this.data = this.parse(parsed) ?? this.data;
                this.recoveredFromBackup = path.endsWith('.bak');
                return;
            } catch (error) { failure ??= error instanceof Error ? error : new Error(String(error)); }
        }
        // A truncated write may be recovered from the independently persisted copy.
        // Invalid copies must never become a new empty authoritative snapshot.
        if (failure) throw failure;
    }

    private parse(parsed: unknown): LocalSyncData | null {
        if (!record(parsed)) throw new Error(t('safety.invalidManifest'));
        // Legacy and foreign target snapshots cannot authorize a deletion.
        if (parsed.schemaVersion === 1 || parsed.schemaVersion === undefined) return null;
        if (parsed.schemaVersion !== 2) throw new Error(t('safety.invalidManifest'));
        if (typeof parsed.target !== 'string' || canonicalSyncTarget(parsed.target) !== canonicalSyncTarget(this.target)) return null;
        if (!record(parsed.files) || typeof parsed.deviceId !== 'string') throw new Error(t('safety.invalidManifest'));
        for (const [path, value] of Object.entries(parsed.files)) {
            if (!validPath(path) || !record(value) || !isHash(value.localHash) || !isHash(value.syncedHash)
                || !Number.isSafeInteger(value.syncedRev) || Number(value.syncedRev) < 1
                || typeof value.localMtime !== 'number' || !Number.isFinite(value.localMtime)
                || (value.localSize !== undefined && (typeof value.localSize !== 'number' || value.localSize < 0 || !Number.isFinite(value.localSize)))) {
                throw new Error(t('safety.invalidManifest'));
            }
        }
        return parsed as unknown as LocalSyncData;
    }

    async save() {
        // Failure must reach the caller; it must never be reported as a successful sync.
        const serialized = JSON.stringify(this.data);
        if (this.recoveredFromBackup) {
            // 主文件已损坏或缺失、当前唯一完好副本在 .bak 中时，先修复写入主文件再更新 .bak，避免主备双毁
            await this.app.vault.adapter.write(this.path, serialized);
            await this.app.vault.adapter.write(`${this.path}.bak`, serialized);
            this.recoveredFromBackup = false;
            return;
        }
        // Keep a second complete copy before replacing the primary. No assumption
        // about an adapter's rename/overwrite atomicity is needed on mobile.
        await this.app.vault.adapter.write(`${this.path}.bak`, serialized);
        await this.app.vault.adapter.write(this.path, serialized);
    }

    getFileState(path: string): LocalFileEntry | undefined { return this.data.files[path]; }
    updateFileState(path: string, state: LocalFileEntry) { this.data.files[path] = state; }
    removeFileState(path: string) { delete this.data.files[path]; }
    getAllPaths(): string[] { return Object.keys(this.data.files); }
    clear() { this.data.files = {}; }
    getDeviceId(): string { return this.data.deviceId; }
}
