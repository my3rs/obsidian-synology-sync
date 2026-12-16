import { SynologyClient } from '../api/client';
import { isAuthError } from '../api/response';
import { listRemoteFiles } from './remote-access';
import { t } from '../locales';

/** 安全创建单层目录：始终使用 stop 冲突策略，冲突时列举父目录确认目标为目录而非同名文件。 */
async function createFolderSafely(client: SynologyClient, folderPath: string, parent: string, name: string): Promise<void> {
    try {
        const result = await client.createFolder(folderPath, 'stop') as { success?: boolean } | null;
        if (result?.success !== true) throw new Error(t('safety.invalidResponse'));
    } catch (error) {
        if (isAuthError(error)) throw error;
        const items = await listRemoteFiles(client, parent);
        const entry = items.find(item => item.name === name);
        if (!entry || !(entry.type === 'dir' || entry.type === 'folder' || entry.isdir === true)) throw error;
    }
}

/**
 * 兼容 /volumes/{absolute-path} 路径的子目录创建：
 * 先自底向上探测已存在的卷/共享祖先目录，再自顶向下创建缺失子目录，绝不尝试创建虚拟卷根。
 */
async function ensureVolumeSyncFolder(client: SynologyClient, path: string, ensured?: Set<string>): Promise<void> {
    if (path === '/volumes') {
        await listRemoteFiles(client, path);
        return;
    }
    const missing: string[] = [];
    let candidate = path;
    let firstError: unknown;
    while (candidate.startsWith('/volumes/') && candidate !== '/volumes') {
        if (ensured?.has(candidate)) break;
        try {
            await listRemoteFiles(client, candidate);
            ensured?.add(candidate);
            break;
        } catch (error) {
            if (isAuthError(error)) throw error;
            if (firstError === undefined) firstError = error;
            missing.push(candidate);
            candidate = candidate.slice(0, candidate.lastIndexOf('/'));
        }
    }
    if (candidate === '/volumes' || !candidate) {
        throw firstError instanceof Error ? firstError : new Error(String(firstError));
    }
    for (let i = missing.length - 1; i >= 0; i--) {
        const dir = missing[i]!;
        const slash = dir.lastIndexOf('/');
        await createFolderSafely(client, dir, dir.slice(0, slash), dir.slice(slash + 1));
        ensured?.add(dir);
    }
}

/** Never use overwrite to ensure a directory: it can contain another writer's lock and data. */
export async function ensureSyncFolder(client: SynologyClient, path: string, ensured?: Set<string>): Promise<void> {
    if (ensured?.has(path)) return;
    if (path === '/volumes' || path.startsWith('/volumes/')) {
        await ensureVolumeSyncFolder(client, path, ensured);
        return;
    }
    const parts = path.split('/').filter(Boolean);
    let current = '';
    for (let i = 0; i < parts.length; i++) {
        const parent = current;
        current += '/' + parts[i];
        if (current === '/mydrive' || current === '/team-folders' || current === '/views'
            || ((parts[0] === 'team-folders' || parts[0] === 'views') && i === 1)) continue;
        if (ensured?.has(current)) continue;
        await createFolderSafely(client, current, parent, parts[i]!);
        ensured?.add(current);
    }
}
