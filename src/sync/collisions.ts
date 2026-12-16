import { App } from 'obsidian';
import { SynologyClient } from '../api/client';
import { LocalFS } from '../fs/local';
import { t } from '../locales';
import { assertActive } from './cancellation';
import { LocalFileInfo, SyncPlan } from './differ';
import { SyncManifest } from './manifest';
import { LocalFileEntry } from './state';
import { calculateSHA256 } from './utils';
import { normalizeMaxFileSizeMB, PathCollisionPolicy } from './validation';

/** 判断两个不同路径在大小写不敏感磁盘上是否同名或构成文件/目录前缀碰撞。 */
export function pathsCollideOnDisk(a: string, b: string): boolean {
    const la = a.toLowerCase();
    const lb = b.toLowerCase();
    return la === lb || la.startsWith(lb + '/') || lb.startsWith(la + '/');
}

/** 检测存活路径集合中的大小写碰撞与文件/目录前缀碰撞，按字典序返回确定性碰撞对。 */
export function detectLivePathCollisions(survivingPaths: Iterable<string>): Array<[string, string]> {
    const sorted = [...new Set(survivingPaths)].sort();
    const byLower = new Map<string, string[]>();
    for (const path of sorted) {
        const key = path.toLowerCase();
        const bucket = byLower.get(key) ?? [];
        bucket.push(path);
        byLower.set(key, bucket);
    }

    const collisions: Array<[string, string]> = [];
    const seenPairs = new Set<string>();
    const addPair = (first: string, second: string) => {
        const pairKey = first < second ? `${first}\0${second}` : `${second}\0${first}`;
        if (seenPairs.has(pairKey)) return;
        seenPairs.add(pairKey);
        collisions.push(first < second ? [first, second] : [second, first]);
    };

    for (const bucket of byLower.values()) {
        for (let i = 1; i < bucket.length; i++) addPair(bucket[0]!, bucket[i]!);
    }
    for (const path of sorted) {
        let slash = path.indexOf('/');
        while (slash !== -1) {
            const prefix = path.slice(0, slash).toLowerCase();
            const blockingFiles = byLower.get(prefix);
            if (blockingFiles) {
                for (const filePath of blockingFiles) addPair(filePath, path);
            }
            slash = path.indexOf('/', slash + 1);
        }
    }
    return collisions;
}

/** 构造与现有所有存活路径（含大小写折叠）均不冲突的改名路径。 */
function buildCollisionPath(originalPath: string, contentHash: string, occupiedLower: Set<string>): string {
    const slash = originalPath.lastIndexOf('/');
    const dot = originalPath.lastIndexOf('.');
    const split = dot > slash ? dot : originalPath.length;
    const shortHash = contentHash.slice(0, 8);
    for (let index = 0; ; index++) {
        const suffix = index === 0 ? shortHash : `${shortHash}-${index}`;
        const candidate = `${originalPath.slice(0, split)} (Collision ${suffix})${originalPath.slice(split)}`;
        if (!occupiedLower.has(candidate.toLowerCase())) {
            occupiedLower.add(candidate.toLowerCase());
            return candidate;
        }
    }
}

/** 收集本轮计划执行完毕后预期同时存活的全部路径，用于提前识别双存活碰撞。 */
function collectSurvivingPaths(
    plan: SyncPlan,
    local: Map<string, LocalFileInfo>,
    snapshots: Map<string, LocalFileEntry>,
    manifest: SyncManifest,
    onlyPath?: string
): Set<string> {
    const surviving = new Set<string>();
    for (const path of local.keys()) {
        if (plan.deletionsLocal.has(path)) continue;
        // 无快照但远端已标墓碑的本地冲突文件会被转为 (Conflict ...) 并移除原路径
        if (plan.conflicts.has(path) && manifest.files[path]?.deleted && !snapshots.has(path)) continue;
        surviving.add(path);
    }
    for (const path of plan.uploads) surviving.add(path);
    for (const path of plan.downloads) surviving.add(path);
    if (!onlyPath) {
        for (const [path, entry] of Object.entries(manifest.files)) {
            if (!entry.deleted && !plan.deletionsRemote.has(path)) surviving.add(path);
        }
    }
    return surviving;
}

/** 选择碰撞对中更适合改名的一方：文件/目录碰撞优先改名文件本身，大小写碰撞优先改名尚未同步的本地文件或远端待下载文件。 */
function pickCollisionVictim(
    first: string,
    second: string,
    local: Map<string, LocalFileInfo>,
    manifest: SyncManifest
): string {
    const firstLower = first.toLowerCase();
    const secondLower = second.toLowerCase();
    if (secondLower.startsWith(firstLower + '/')) return first;
    if (firstLower.startsWith(secondLower + '/')) return second;
    const firstLocalOnly = local.has(first) && (!manifest.files[first] || !!manifest.files[first]?.deleted);
    const secondLocalOnly = local.has(second) && (!manifest.files[second] || !!manifest.files[second]?.deleted);
    if (firstLocalOnly !== secondLocalOnly) return firstLocalOnly ? first : second;
    if (local.has(first) !== local.has(second)) return local.has(first) ? second : first;
    return second;
}

export interface CollisionResolutionContext {
    app: App;
    client: SynologyClient;
    remoteFolder: string;
    plan: SyncPlan;
    local: Map<string, LocalFileInfo>;
    snapshots: Map<string, LocalFileEntry>;
    manifest: SyncManifest;
    policy: PathCollisionPolicy;
    maxFileSizeMB: number;
    onlyPath?: string;
    signal?: AbortSignal;
}

/**
 * 在任何本地/远端写入开始前校验并处理双存活路径碰撞：
 * - block 模式（默认）：立即报错指明冲突路径，保护 Obsidian 双链与目录结构；
 * - rename 模式：将冲突一方安全迁移到不冲突的 (Collision <hash>) 路径并纳入标准上传/删除计划收敛。
 */
export async function resolvePathCollisions(ctx: CollisionResolutionContext): Promise<void> {
    const surviving = collectSurvivingPaths(ctx.plan, ctx.local, ctx.snapshots, ctx.manifest, ctx.onlyPath);
    const collisions = detectLivePathCollisions(surviving);
    if (collisions.length === 0) return;

    if (ctx.policy === 'block') {
        const [first, second] = collisions[0]!;
        throw new Error(t('safety.pathCollision', { first, second }));
    }

    const fs = new LocalFS(ctx.app, ctx.signal);
    const maxSizeMB = normalizeMaxFileSizeMB(ctx.maxFileSizeMB);
    const maxSizeBytes = maxSizeMB * 1024 * 1024;
    const occupiedLower = new Set([...surviving].map(path => path.toLowerCase()));
    const relocated = new Set<string>();

    for (const [first, second] of collisions) {
        if (relocated.has(first) || relocated.has(second)) continue;
        const victim = pickCollisionVictim(first, second, ctx.local, ctx.manifest);
        relocated.add(victim);

        if (ctx.local.has(victim)) {
            const info = ctx.local.get(victim)!;
            assertActive(ctx.signal);
            const buffer = await fs.read(victim);
            if (!buffer || await calculateSHA256(buffer) !== info.hash) {
                throw new Error(t('safety.localChanged', { path: victim }));
            }
            const newPath = buildCollisionPath(victim, info.hash, occupiedLower);
            await fs.writeChecked(newPath, buffer, null);
            await fs.delete(victim);
            ctx.local.delete(victim);
            ctx.local.set(newPath, { hash: info.hash, mtime: Date.now() });
            ctx.plan.uploads.delete(victim);
            ctx.plan.downloads.delete(victim);
            ctx.plan.conflicts.delete(victim);
            ctx.plan.snapshotUpdates.delete(victim);
            ctx.plan.uploads.add(newPath);
            if (ctx.manifest.files[victim] && !ctx.manifest.files[victim].deleted) {
                ctx.plan.deletionsRemote.add(victim);
            }
        } else {
            const entry = ctx.manifest.files[victim];
            if (!entry || entry.deleted) continue;
            if (entry.size > maxSizeBytes) {
                throw new Error(t('safety.largeFile', { path: victim, limit: String(maxSizeMB) }));
            }
            assertActive(ctx.signal);
            const buffer = await ctx.client.downloadFile(`${ctx.remoteFolder}/${victim}`);
            if (buffer.byteLength > maxSizeBytes) {
                throw new Error(t('safety.largeFile', { path: victim, limit: String(maxSizeMB) }));
            }
            const actualHash = await calculateSHA256(buffer);
            if (actualHash !== entry.hash) throw new Error(t('safety.hashMismatch'));
            const newPath = buildCollisionPath(victim, actualHash, occupiedLower);
            await fs.writeChecked(newPath, buffer, null);
            ctx.local.set(newPath, { hash: actualHash, mtime: Date.now() });
            ctx.plan.downloads.delete(victim);
            ctx.plan.conflicts.delete(victim);
            ctx.plan.uploads.add(newPath);
            ctx.plan.deletionsRemote.add(victim);
        }
    }
}
