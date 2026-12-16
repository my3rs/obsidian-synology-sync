import type { Plugin } from 'obsidian';
import type { SyncController } from './controller';

/** Use the owning window/document so plugin unload removes every listener. */
export function registerSyncTriggers(plugin: Plugin, controller: SyncController): void {
    const doc = document;
    const win = window;
    let coalescing = false;
    const resume = () => {
        if (doc.hidden || coalescing) return;
        // 合并同一事件循环内 visibilitychange 与 focus 连发的前台唤醒，避免重复触发冗余同步
        coalescing = true;
        queueMicrotask(() => { coalescing = false; });
        controller.resume(win.navigator.onLine);
    };
    plugin.registerDomEvent(doc, 'visibilitychange', resume);
    plugin.registerDomEvent(win, 'focus', resume);
    plugin.registerDomEvent(win, 'online', () => controller.resume(true));
    plugin.registerDomEvent(win, 'offline', () => controller.networkOffline());
    if (win.navigator.onLine === false) controller.networkOffline();
}
