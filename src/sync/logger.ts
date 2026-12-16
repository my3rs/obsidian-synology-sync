import { App } from 'obsidian';

export interface LogEntry {
    time: number;
    action: 'Upload' | 'Download' | 'Delete Local' | 'Delete Remote' | 'Conflict' | 'Error';
    file: string;
    details?: string;
}

export class SyncLogger {
    private logPath: string;
    private maxLogs = 1000;
    private buffer: LogEntry[] = []; // 内存中做一点缓存，防止一次同步中频繁读写 IO
    private writeChain: Promise<void> = Promise.resolve(); // 串行化所有写盘/清空操作，防止并发覆写

    constructor(private app: App, pluginDir: string) {
        this.logPath = `${pluginDir}/sync_history.json`.replace(/\/\//g, '/');
    }

    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const next = this.writeChain.then(task, task);
        this.writeChain = next.then(() => undefined, () => undefined);
        return next;
    }

    async addLog(entry: Omit<LogEntry, 'time'>) {
        this.buffer.push({ ...entry, time: Date.now() });
        // logs are only saved to file
    }

    /**
     * 将 buffer 中的日志真正写入本地磁盘
     */
    async flush() {
        return this.enqueue(async () => {
            if (this.buffer.length === 0) return;

            // 仅截取当前批次并拷贝反转，不原地修改 this.buffer，防止写盘失败时顺序颠倒或丢失并发新增日志
            const count = this.buffer.length;
            const batch = this.buffer.slice(0, count).reverse();
            let logs = await this.getLogs();
            logs = [...batch, ...logs];
            if (logs.length > this.maxLogs) {
                logs = logs.slice(0, this.maxLogs);
            }
            await this.app.vault.adapter.write(this.logPath, JSON.stringify(logs, null, 2));
            this.buffer.splice(0, count);
        });
    }

    async getLogs(): Promise<LogEntry[]> {
        if (await this.app.vault.adapter.exists(this.logPath)) {
            try {
                const content = await this.app.vault.adapter.read(this.logPath);
                return (JSON.parse(content) as LogEntry[]) || [];
            } catch {
                return [];
            }
        }
        return [];
    }

    async getLogContentBuffer(): Promise<ArrayBuffer | null> {
        if (await this.app.vault.adapter.exists(this.logPath)) {
            return await this.app.vault.adapter.readBinary(this.logPath);
        }
        return null;
    }

    async clearAllLogs() {
        return this.enqueue(async () => {
            this.buffer = [];
            await this.app.vault.adapter.write(this.logPath, JSON.stringify([], null, 2));
        });
    }

    async clearLogsBefore(timestamp: number) {
        return this.enqueue(async () => {
            let logs = await this.getLogs();
            logs = logs.filter(log => log.time >= timestamp);
            await this.app.vault.adapter.write(this.logPath, JSON.stringify(logs, null, 2));
            this.buffer = this.buffer.filter(log => log.time >= timestamp);
        });
    }
}
