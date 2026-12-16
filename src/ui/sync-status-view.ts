import { ItemView, WorkspaceLeaf, setIcon } from 'obsidian';
import type SynologySyncPlugin from '../main';
import { LocalFileEntry, SyncState } from '../sync/state';
import { t } from '../locales';
import { remoteFilePath, resolveRemoteSyncFolder } from '../api/paths';
import { formatApiError } from '../api/response';
import { syncTarget } from '../sync/remote-access';
import { ManifestEntry, ManifestManager, SyncManifest } from '../sync/manifest';
import { calculateSHA256 } from '../sync/utils';

interface RemoteMetadata {
    data?: {
        mtime?: number;
        modified_time?: number;
        version_id?: string;
        size?: number;
        file_id?: string;
        revision_id?: string;
    }
}

export const VIEW_TYPE_SYNC_STATUS = 'synology-sync-status-view';

/** 根据实时本地哈希、本地快照与远端清单计算单文件状态（与 SyncEngine 3-Way 语义对齐）。 */
function resolveFileStatus(
    configured: boolean,
    remoteError: string,
    localHash: string | null,
    localMtime: number,
    localEntry: LocalFileEntry | undefined,
    remoteEntry: ManifestEntry | undefined
): { text: string; icon: string } {
    if (!configured) return { text: t('ui.statusView.stateUntracked'), icon: 'help-circle' };
    if (remoteError) return { text: t('ui.statusView.remoteQueryFailed'), icon: 'alert-triangle' };
    if (remoteEntry && !remoteEntry.deleted && localHash !== null && localHash === remoteEntry.hash) {
        return { text: t('ui.statusView.stateSynced'), icon: 'check-circle' };
    }
    if (localEntry) {
        const isLocalModified = localHash !== null ? localHash !== localEntry.localHash : localEntry.localMtime < localMtime;
        const isRemoteModified = remoteEntry
            ? (remoteEntry.deleted ? remoteEntry.rev > localEntry.syncedRev : remoteEntry.hash !== localEntry.syncedHash)
            : false;
        if (isLocalModified && isRemoteModified) return { text: t('ui.statusView.stateConflict'), icon: 'alert-triangle' };
        if (isLocalModified) return { text: t('ui.statusView.stateUpload'), icon: 'upload-cloud' };
        if (isRemoteModified) return { text: t('ui.statusView.stateDownload'), icon: 'download-cloud' };
        return { text: t('ui.statusView.stateSynced'), icon: 'check-circle' };
    }
    if (remoteEntry) return { text: t('ui.statusView.stateConflict'), icon: 'alert-triangle' };
    return { text: t('ui.statusView.stateUpload'), icon: 'upload-cloud' };
}

export class SyncStatusView extends ItemView {
    private plugin: SynologySyncPlugin;
    private syncState: SyncState;
    private renderSeq = 0; // 递增渲染序号，防止快速切换文件时旧异步请求覆写新 DOM
    private manifestCache: { key: string; fetchedAt: number; manifest: SyncManifest } | null = null;
    private readonly manifestCacheTtlMs = 5000;

    constructor(leaf: WorkspaceLeaf, plugin: SynologySyncPlugin) {
        super(leaf);
        this.plugin = plugin;
        this.syncState = new SyncState(this.app, this.plugin.manifest.dir!);
    }

    getViewType(): string {
        return VIEW_TYPE_SYNC_STATUS;
    }

    getDisplayText(): string {
        return t('ui.statusView.title');
    }

    getIcon(): string {
        return 'cloud';
    }

    async onOpen() {
        this.registerEvent(
            this.app.workspace.on('file-open', () => {
                void this.render();
            })
        );
        this.registerEvent(
            this.app.workspace.on('synology-sync:sync-completed' as 'file-open', () => {
                this.manifestCache = null;
                void this.render();
            })
        );
        void this.render();
    }

    async onClose() {
        this.renderSeq++;
    }

    async render() {
        const seq = ++this.renderSeq;
        const { contentEl } = this;
        contentEl.empty();

        contentEl.addClass('synology-sync-status-view');

        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile) {
            contentEl.createDiv({ text: t('ui.statusView.noFile'), cls: 'sync-status-no-file' });
            return;
        }

        contentEl.createDiv({ text: activeFile.name, cls: 'sync-status-header' });

        const loadingEl = contentEl.createDiv({ text: t('ui.statusView.loading'), cls: 'sync-status-loading' });

        const { nasUrl, username, sid, syncFolder } = this.plugin.settings;
        const configured = Boolean(nasUrl.trim() && username.trim() && sid && syncFolder.trim());
        this.syncState = new SyncState(this.app, this.plugin.manifest.dir!, syncTarget(nasUrl, username, syncFolder));
        try { await this.syncState.load(); } catch {
            if (seq !== this.renderSeq) return;
            loadingEl.setText(t('safety.invalidManifest'));
            return;
        }
        if (seq !== this.renderSeq) return;
        const localEntry = this.syncState.getFileState(activeFile.path);

        const localMtime = activeFile.stat.mtime;
        const localSize = activeFile.stat.size;
        let localHash: string | null = null;
        try {
            localHash = await calculateSHA256(await this.app.vault.readBinary(activeFile));
        } catch {
            localHash = null;
        }
        if (seq !== this.renderSeq) return;

        let remoteManifest: SyncManifest | null = null;
        let remoteMetadata: RemoteMetadata | null = null;
        let remoteError = '';
        if (configured) {
            try {
                const client = await this.plugin.getClient();
                const remoteFolder = await resolveRemoteSyncFolder(syncFolder, client);
                const cacheKey = `${nasUrl}|${sid}|${remoteFolder}`;
                const now = Date.now();
                if (this.manifestCache && this.manifestCache.key === cacheKey && now - this.manifestCache.fetchedAt < this.manifestCacheTtlMs) {
                    remoteManifest = this.manifestCache.manifest;
                } else {
                    const manager = new ManifestManager(client, remoteFolder);
                    remoteManifest = await manager.downloadManifest();
                    this.manifestCache = { key: cacheKey, fetchedAt: now, manifest: remoteManifest };
                }

                const targetPath = remoteFilePath(remoteFolder, activeFile.path);
                // getMetadata 返回 null 表示远端文件不存在（1003），不应误判为查询异常
                remoteMetadata = (await client.getMetadata(targetPath)) as RemoteMetadata | null;
            } catch (e) {
                remoteError = formatApiError(e);
                console.error('Failed to fetch remote metadata', e);
            }
        }
        if (seq !== this.renderSeq) return;

        loadingEl.remove();

        const dataObj = remoteMetadata?.data;
        const modifiedTime = dataObj?.modified_time ?? dataObj?.mtime;
        const remoteMtime = modifiedTime ? modifiedTime * 1000 : null;
        const remoteSize = dataObj?.size;
        const remoteEntry = remoteManifest?.files[activeFile.path];
        const status = resolveFileStatus(configured, remoteError, localHash, localMtime, localEntry, remoteEntry);

        const indicatorEl = contentEl.createDiv({ cls: 'sync-status-indicator' });
        indicatorEl.createEl('strong', { text: `${t('ui.statusView.statusLabel')}: ` });

        const valEl = indicatorEl.createSpan({ cls: 'sync-status-value' });
        const iconEl = valEl.createSpan({ cls: 'sync-status-icon' });
        setIcon(iconEl, status.icon);
        valEl.createSpan({ text: ` ${status.text}` });

        // Local Info
        contentEl.createDiv({ text: t('ui.statusView.localSection'), cls: 'sync-status-section-header' });
        const localInfoEl = contentEl.createEl('ul');
        localInfoEl.createEl('li', { text: `${t('ui.statusView.localMtime')}: ${new Date(localMtime).toLocaleString()}` });
        localInfoEl.createEl('li', { text: `${t('ui.statusView.localSize')}: ${this.formatBytes(localSize)}` });

        // Remote Info
        contentEl.createDiv({ text: t('ui.statusView.remoteSection'), cls: 'sync-status-section-header' });
        if (!configured) {
            contentEl.createDiv({ text: t('notice.nasParamsMissing'), cls: 'sync-status-not-found' });
        } else if (remoteError) {
            contentEl.createDiv({ text: t('ui.statusView.remoteQueryError', { error: remoteError }), cls: 'sync-status-not-found' });
        } else if (dataObj) {
            const remoteInfoEl = contentEl.createEl('ul');
            if (remoteMtime) {
                remoteInfoEl.createEl('li', { text: `${t('ui.statusView.remoteMtime')}: ${new Date(remoteMtime).toLocaleString()}` });
            }
            if (remoteSize !== undefined) {
                remoteInfoEl.createEl('li', { text: `${t('ui.statusView.remoteSize')}: ${this.formatBytes(remoteSize)}` });
            }
            if (dataObj.file_id) {
                remoteInfoEl.createEl('li', { text: `${t('ui.statusView.remoteFileId')}: ${dataObj.file_id}` });
            }
            if (dataObj.version_id ?? dataObj.revision_id) {
                remoteInfoEl.createEl('li', { text: `${t('ui.statusView.remoteRevId')}: ${dataObj.version_id ?? dataObj.revision_id}` });
            }
        } else {
            contentEl.createDiv({ text: t('ui.statusView.remoteNotFound'), cls: 'sync-status-not-found' });
        }

        // Actions
        const actionsEl = contentEl.createDiv({ cls: 'sync-status-actions' });
        const btnUpload = actionsEl.createEl('button', { text: t('ui.statusView.btnUpload') });
        btnUpload.onclick = async () => {
            if (this.plugin.uploadActiveFile) {
                await this.plugin.uploadActiveFile();
                this.manifestCache = null;
                void this.render();
            }
        };

        const btnDownload = actionsEl.createEl('button', { text: t('ui.statusView.btnDownload') });
        btnDownload.onclick = async () => {
            if (this.plugin.downloadActiveFile) {
                await this.plugin.downloadActiveFile();
                this.manifestCache = null;
                void this.render();
            }
        };
    }

    private formatBytes(bytes: number, decimals = 2) {
        if (!+bytes) return '0 Bytes';
        const k = 1024;
        const dm = decimals < 0 ? 0 : decimals;
        const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
    }
}
