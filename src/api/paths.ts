import { t } from '../locales';

const DRIVE_ROOT = /^\/?(?:mydrive|team-folders|views|volumes)(?:\/|$)/;
const DSM_VOLUME = /^\/?(?:volume\d+|volumeUSB\d+|volumeSATA\d+)\/([^/]+)(\/.*)?$/;

export interface DsmVolumePath {
    share: string;
    rest: string;
}

function cleanedPath(value: string): string {
    return value.trim().replace(/\/+/g, '/').replace(/\/$/, '');
}

/**
 * DSM filesystem path such as /volume1/obsidian. Drive can list the share only after it is a Team Folder.
 * Volume prefixes are case-sensitive, matching DSM. Explicit Drive roots are not DSM paths.
 */
export function parseDsmVolumePath(value: string): DsmVolumePath | null {
    const path = cleanedPath(value);
    if (!path || /^(?:id:|link:)/.test(path) || DRIVE_ROOT.test(path)) return null;
    const match = DSM_VOLUME.exec(path);
    const share = match?.[1];
    if (!share) return null;
    return { share, rest: match?.[2] ?? '' };
}

/** Synology Drive v2 ID-system paths; never prepend /mydrive to an explicit root or a DSM volume path. */
export function normalizeRemoteFolder(value: string): string {
    const path = cleanedPath(value);
    if (!path) return '/mydrive';
    if (/^(?:id:|link:)/.test(path)) return path;

    // Allow omission of leading slash for built-in prefixes and DSM volume paths.
    if (DRIVE_ROOT.test(path) || parseDsmVolumePath(path)) {
        return path.startsWith('/') ? path : `/${path}`;
    }

    return `/mydrive${path.startsWith('/') ? '' : '/'}${path}`.replace(/\/$/, '');
}

export function remoteFilePath(folder: string, relative: string): string {
    const path = normalizeSyncFolder(folder);
    return `${path}/${relative}`;
}

function unresolvedDsmShare(share: string): Error {
    return new Error(t('safety.dsmTeamFolder', { share }));
}

function isTeamFolder(item: unknown): item is { name?: string } {
    return !!item && typeof item === 'object';
}

/** Accept either the team-folder items array or the Drive list response. success:false is an API failure. */
function teamFolderItems(payload: unknown): readonly { name?: string }[] {
    if (Array.isArray(payload)) return payload.filter(isTeamFolder);
    const response = payload as { success?: boolean; data?: { items?: unknown } } | null;
    if (response?.success === false) throw new Error(t('safety.invalidResponse'));
    const items = response?.success === true ? response.data?.items : undefined;
    return Array.isArray(items) ? items.filter(isTeamFolder) : [];
}

/**
 * Map a DSM volume path to /team-folders/<api name> plus the original tail.
 * The settings string is not rewritten; callers pass the result only for this request.
 */
export function resolveDsmTeamFolder(folder: string, teamFolders: readonly { name?: string }[]): string {
    const dsm = parseDsmVolumePath(folder);
    if (!dsm) return normalizeSyncFolder(folder);
    const name = teamFolders.find(item => item.name === dsm.share)?.name;
    if (!name) throw unresolvedDsmShare(dsm.share);
    return normalizeSyncFolder(`/team-folders/${name}${dsm.rest}`);
}

/** Resolve a DSM path once. Other paths keep normalizeRemoteFolder behavior and do not list team folders. */
export async function resolveRemoteSyncFolder(folder: string, client: { getTeamFolders(): Promise<unknown> }): Promise<string> {
    if (!parseDsmVolumePath(folder)) return normalizeRemoteFolder(folder);
    return resolveDsmTeamFolder(folder, teamFolderItems(await client.getTeamFolders()));
}

/** A sync root must support child paths; file references cannot be used as directories. */
export function normalizeSyncFolder(folder: string): string {
    const dsm = parseDsmVolumePath(folder);
    if (dsm) throw unresolvedDsmShare(dsm.share);
    const path = normalizeRemoteFolder(folder);
    // The documented link form is a single reference, not link:token/child.
    if (/^(?:id:|link:)/.test(path) || path.includes('\\') || [...path].some(char => char.charCodeAt(0) < 32)
        || path.split('/').some(part => part === '.' || part === '..')) throw new Error(t('safety.invalidResponse'));
    return path;
}
