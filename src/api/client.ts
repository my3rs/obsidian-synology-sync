import { requestUrl, RequestUrlParam, RequestUrlResponse } from 'obsidian';

import { t } from '../locales';
import { ApiResponse, checkResponseError, isAuthError, requireApiSuccess, SynologyApiError } from './response';
import { pageRequest, readAllPages } from './pagination';
import { assertActive } from '../sync/cancellation';

/** 默认单次网络请求超时时间（毫秒） */
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

/** 修补群晖返回的 64 位整数 ID 并解析 JSON，仅用于文本/JSON 响应。 */
function parsePatchedJson(text: string): unknown {
	if (!text || typeof text !== 'string') return null;
	try {
		const patchedText = text
			.replace(/"file_id"\s*:\s*(\d+)/g, '"file_id":"$1"')
			.replace(/"id"\s*:\s*(\d+)/g, '"id":"$1"')
			.replace(/"revision_id"\s*:\s*(\d+)/g, '"revision_id":"$1"');
		return JSON.parse(patchedText);
	} catch {
		return null;
	}
}

function hasContentDisposition(headers: Record<string, string> | undefined): boolean {
	if (!headers) return false;
	return Object.keys(headers).some(name => name.toLowerCase() === 'content-disposition');
}

export class SynologyClient {
	private baseUrl: string;
	private username: string;
	private password?: string;
	private otpCode?: string; // 2FA 双重验证码
	private sid?: string; // Session ID
	private _debugMode: boolean = false;
	signal?: AbortSignal;
	requestTimeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS;

	constructor(baseUrl: string, username: string, password?: string, otpCode?: string) {
		// 确保不以斜杠结尾
		this.baseUrl = baseUrl.replace(/\/+$/, '');
		this.username = username;
		this.password = password;
		this.otpCode = otpCode;
	}

	set debugMode(value: boolean) {
		this._debugMode = value;
	}

	private debugLog(...args: unknown[]) {
		if (this._debugMode) {
			console.debug('[SynologySync:DEBUG]', ...args);
		}
	}

	/** 支持 AbortSignal 立即中断的退避等待。 */
	private async sleepWithAbort(ms: number): Promise<void> {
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

	/** 单次请求附带超时保护与 AbortSignal 取消支持。 */
	private async requestWithTimeout(req: RequestUrlParam): Promise<RequestUrlResponse> {
		assertActive(this.signal);
		const timeoutMs = this.requestTimeoutMs;
		const clear = window.clearTimeout ?? clearTimeout;
		let timer: number | undefined;
		let onAbort: (() => void) | undefined;
		const guard = new Promise<never>((_, reject) => {
			if (timeoutMs > 0) {
				timer = window.setTimeout(() => {
					reject(new Error(t('api.requestTimeout', { seconds: String(Math.max(1, Math.ceil(timeoutMs / 1000))) })));
				}, timeoutMs);
			}
			if (this.signal) {
				onAbort = () => {
					try { assertActive(this.signal); } catch (err) { reject(err instanceof Error ? err : new Error(String(err))); }
				};
				this.signal.addEventListener('abort', onAbort, { once: true });
			}
		});
		try {
			const res = await Promise.race([requestUrl(req), guard]);
			assertActive(this.signal);
			return res;
		} finally {
			if (timer !== undefined) clear(timer);
			if (onAbort && this.signal) this.signal.removeEventListener('abort', onAbort);
		}
	}

	/**
	 * 安全请求包装，支持超时、取消信号、64 位整数修补及 1~3 次重试。
	 * 当 parseJson 为 false 且响应为二进制附件（status < 400 且含 Content-Disposition）时跳过全文解码与正则解析。
	 */
	private async safeRequestUrl(
		req: RequestUrlParam,
		retries = 3,
		options: { parseJson?: boolean } = {}
	): Promise<{ status: number, text: string, json: unknown, headers: Record<string, string>, arrayBuffer: ArrayBuffer }> {
		let res: RequestUrlResponse | null = null;
		let lastErr: unknown;

		for (let i = 0; i < retries; i++) {
			try {
				res = await this.requestWithTimeout(req);
				// 如果遭遇速率限制或服务端错误 (5xx)，稍作等待后重试
				if (res.status === 429 || res.status >= 500) {
					lastErr = new Error(`HTTP ${res.status}: ${res.text}`);
					if (i + 1 < retries) await this.sleepWithAbort(1000 * (i + 1));
					continue;
				}
				break; // 常见 200 或者不可恢复的 400 会跳出，由调用方继续处理
			} catch (e: unknown) {
				if (this.signal?.aborted) throw e;
				lastErr = e;
				if (i + 1 < retries) await this.sleepWithAbort(1000 * (i + 1));
			}
		}

		if (!res || (res.status === 429 || res.status >= 500)) {
			const errToThrow = lastErr instanceof Error ? lastErr : new Error(String(lastErr) || "Request failed after retries");
			throw errToThrow;
		}

		// 二进制附件成功下载时不访问 res.text，避免大文件 UTF-8 解码与全文正则扫描
		const skipTextDecode = options.parseJson === false && res.status < 400 && hasContentDisposition(res.headers);
		const text = skipTextDecode ? '' : res.text;
		const parsedJson = skipTextDecode ? null : parsePatchedJson(text);
		return {
			status: res.status,
			text,
			json: parsedJson,
			headers: res.headers,
			arrayBuffer: res.arrayBuffer
		};
	}

	/**
	 * 通用的请求封装
	 */
	private async request(
		endpoint: string,
		params: unknown,
		method: 'GET' | 'POST' = 'GET',
		contentType: string = 'application/json'
	): Promise<{ status: number, text: string, json: unknown, headers: Record<string, string>, arrayBuffer: ArrayBuffer }> {
		const url = new URL(this.baseUrl + endpoint);
		
		let req: RequestUrlParam = {
			url: url.toString(),
			method,
			headers: {
				'Accept': 'application/json',
			},
			throw: false // 不要让 Obsidian 在 4xx 报错时阻断我们读取 body
		};

		// 既加 Cookie，也加 URL 参数，双保险，防止部分客户端屏蔽 Cookie Header
		if (this.sid) {
			req.headers!['Cookie'] = `id=${this.sid};`;
			url.searchParams.append('_sid', this.sid);
		}

		if (method === 'GET') {
			Object.entries(params as Record<string, unknown>).forEach(([key, value]) => {
				url.searchParams.append(key, value as string);
			});
			req.url = url.toString();
		} else {
			req.url = url.toString(); // 保存可能追加了 _sid 的 URL
			req.headers!['Content-Type'] = contentType;
			if (contentType === 'application/json') {
				req.body = JSON.stringify(params);
			} else if (contentType === 'application/x-www-form-urlencoded') {
				const formParams = new URLSearchParams();
				Object.entries(params as Record<string, unknown>).forEach(([key, value]) => {
					formParams.append(key, value as string);
				});
				req.body = formParams.toString();
			}
		}

		const res = await this.safeRequestUrl(req);
		requireApiSuccess(res);

		return res;
	}

	/**
	 * 获取鉴权 (Sign in)
	 */
	async login(): Promise<string> {
		if (!this.baseUrl || !this.username || !this.password) {
			throw new Error("请先填写完整 NAS 地址、用户名和密码");
		}

		const endpoint = '/api/SynologyDrive/default/v2/login';
		const payload: Record<string, string> = {
			format: 'sid',
			account: this.username,
			passwd: this.password
		};

		if (this.otpCode) {
			payload.otp_code = this.otpCode;
		}

		try {
			const res = await this.request(endpoint, payload, 'POST', 'application/json');
			const result = res.json as { success?: boolean; data?: { sid?: string }; error?: { code?: string | number } };

			if (result?.success === true && typeof result.data?.sid === 'string' && result.data.sid.length > 0) {
				this.sid = result.data?.sid;
				return this.sid;
			} else {
				throw new Error(result?.error?.code ? `Error Code: ${result.error.code}` : "登录失败，请检查账号密码");
			}
		} catch (error: unknown) {
			const errorMsg = error instanceof Error ? error.message : String(error);
			throw new Error(errorMsg || "请求异常，请检查 NAS 地址是否可达");
		}
	}

	/**
	 * 登出指定会话 (Sign out)，尽力清理 NAS 侧残留会话，失败不阻塞后续流程
	 */
	async logout(sid?: string): Promise<void> {
		const targetSid = sid ?? this.sid;
		if (!this.baseUrl || !targetSid) return;

		try {
			const url = new URL(this.baseUrl + '/api/SynologyDrive/default/v2/logout');
			await this.safeRequestUrl({
				url: url.toString(),
				method: 'POST',
				headers: {
					'Accept': 'application/json',
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ _sid: targetSid }),
				throw: false,
			}, 1);
		} catch (e: unknown) {
			this.debugLog('logout ignored error', e);
		} finally {
			if (this.sid === targetSid) this.sid = undefined;
		}
	}

	/**
	 * 测试连接 (使用 login 接口验证)
	 */
	async testConnection(): Promise<boolean> {
		const sid = await this.login();
		return !!sid;
	}

	/**
	 * 获取文件或目录的元数据
	 */
	async getMetadata(path: string): Promise<unknown> {
		const endpoint = '/api/SynologyDrive/default/v2/files';
		const params = { path };
		try {
			const res = await this.request(endpoint, params, 'GET');
			return res.json;
		} catch (e: unknown) {
			if (e instanceof SynologyApiError && String(e.code) === '1003') return null;
			throw e;
		}
	}

	/**
	 * 获取团队资料夹列表
	 */
	async getTeamFolders(): Promise<unknown> {
		this.debugLog('getTeamFolders');
		const endpoint = '/api/SynologyDrive/default/v2/team-folder';
		const res = await this.request(endpoint, { limit: 0 }, 'GET');
		return res.json;
	}

	/**
	 * 列出目录下的文件和文件夹
	 */
	async listFiles(path: string): Promise<unknown> {
		this.debugLog('listFiles', { path });
		return readAllPages(async (offset, limit) => {
			const endpoint = '/api/SynologyDrive/default/v2/files/list';
			// 列表分页显式按名称升序排序，避免跨页顺序漂移导致重复或漏项
			const page = pageRequest(offset, limit, { path, sort_by: 'name', sort_direction: 'asc' });
			const response = await this.request(`${endpoint}?${page.query}`, page.body, 'POST');
			return response.json;
		}, item => item.name);
	}

	/**
	 * 创建文件夹
	 */
	async createFolder(path: string, conflictAction: 'overwrite' | 'stop' = 'overwrite'): Promise<unknown> {
		const endpoint = '/api/SynologyDrive/default/v2/files';
		const url = new URL(this.baseUrl + endpoint);
		url.searchParams.append('type', 'folder');
		url.searchParams.append('path', path);
		url.searchParams.append('conflict_action', conflictAction);
		if (this.sid) url.searchParams.append('_sid', this.sid);

		let req: RequestUrlParam = {
			url: url.toString(),
			method: 'POST',
			headers: {
				'Accept': 'application/json',
				'Content-Type': 'application/json'
			},
			throw: false
		};
		if (this.sid) req.headers!['Cookie'] = `id=${this.sid};`;
		req.body = "{}"; // 创建文件夹不需要 body

		const res = await this.safeRequestUrl(req, conflictAction === 'stop' ? 1 : 3);
		requireApiSuccess(res);

		return res.json;
	}

	/**
	 * 递归确保远程目录存在（兼容 /volumes/ 下子目录的自底向上探测创建）
	 */
	async ensureRemoteFolder(path: string): Promise<void> {
		if (path === '/volumes' || path.startsWith('/volumes/')) {
			if (path === '/volumes') {
				await this.listFiles(path);
				return;
			}
			const missing: string[] = [];
			let candidate = path;
			let firstError: unknown;
			while (candidate.startsWith('/volumes/') && candidate !== '/volumes') {
				try {
					await this.listFiles(candidate);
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
				try {
					await this.createFolder(dir, 'stop');
				} catch (error) {
					if (isAuthError(error)) throw error;
					const response = await this.listFiles(dir.slice(0, slash)) as { data: { items: Array<{ name: string; type?: string; isdir?: boolean }> } };
					const entry = response.data.items.find(item => item.name === dir.slice(slash + 1));
					if (!entry || !(entry.type === 'dir' || entry.type === 'folder' || entry.isdir === true)) throw error;
				}
			}
			return;
		}
		const parts = path.split('/').filter(Boolean);
		let current = '';
		for (let i = 0; i < parts.length; i++) {
			const parent = current;
			current += '/' + parts[i];
			if (current === '/mydrive' || current === '/team-folders' || current === '/views'
				|| ((parts[0] === 'team-folders' || parts[0] === 'views') && i === 1)) continue;
			try {
				await this.createFolder(current, 'stop');
			} catch (error) {
				if (isAuthError(error)) throw error;
				// A conflict or lost reply can only be accepted after confirming the directory.
				const response = await this.listFiles(parent) as { data: { items: Array<{ name: string; type?: string; isdir?: boolean }> } };
				const entry = response.data.items.find(item => item.name === parts[i]);
				if (!entry || !(entry.type === 'dir' || entry.type === 'folder' || entry.isdir === true)) throw error;
			}
		}
	}

	/**
	 * 创建或覆盖文件 (通过 multipart/form-data 上传，支持大文件)
	 */
	async uploadFile(path: string, buffer: ArrayBuffer, isRetry: boolean = false): Promise<unknown> {
		this.debugLog('uploadFile', { path, size: buffer.byteLength, isRetry });
		const endpoint = '/api/SynologyDrive/default/v2/files/upload';
		const url = new URL(this.baseUrl + endpoint);
		
		if (this.sid) url.searchParams.append('_sid', this.sid);

		const boundary = '----WebKitFormBoundarySynoSync' + Math.random().toString(36).substring(2);
		const encoder = new TextEncoder();
		const parts: Uint8Array[] = [];

		const appendField = (name: string, value: string) => {
			parts.push(encoder.encode(`--${boundary}\r\n`));
			parts.push(encoder.encode(`Content-Disposition: form-data; name="${name}"\r\n\r\n`));
			parts.push(encoder.encode(`${value}\r\n`));
		};

		appendField('type', 'file');
		appendField('path', path);
		appendField('conflict_action', 'overwrite');

		parts.push(encoder.encode(`--${boundary}\r\n`));
		const filename = path.split('/').pop() || 'upload.bin';
		parts.push(encoder.encode(`Content-Disposition: form-data; name="file"; filename="${encodeURIComponent(filename)}"\r\n`));
		parts.push(encoder.encode(`Content-Type: application/octet-stream\r\n\r\n`));
		parts.push(new Uint8Array(buffer));
		parts.push(encoder.encode(`\r\n--${boundary}--\r\n`));

		const totalLength = parts.reduce((acc, part) => acc + part.length, 0);
		const body = new Uint8Array(totalLength);
		let offset = 0;
		for (const part of parts) {
			body.set(part, offset);
			offset += part.length;
		}

		let req: RequestUrlParam = {
			url: url.toString(),
			method: 'PUT',
			headers: {
				'Accept': 'application/json',
				'Content-Type': `multipart/form-data; boundary=${boundary}`
			},
			throw: false,
			body: body.buffer
		};
		if (this.sid) req.headers!['Cookie'] = `id=${this.sid};`;

		const res = await this.safeRequestUrl(req);
		this.debugLog('uploadFile response', { status: res.status, success: (res.json as ApiResponse | null)?.success, errorCode: (res.json as ApiResponse | null)?.error?.code });
		try {
			requireApiSuccess(res);
		} catch (error) {
			if (error instanceof SynologyApiError && String(error.code) === '1000' && !isRetry) {
				const parentPath = path.substring(0, path.lastIndexOf('/'));
				if (parentPath && parentPath !== '/mydrive') {
					await this.ensureRemoteFolder(parentPath);
					return this.uploadFile(path, buffer, true);
				}
			}
			throw error;
		}

		return res.json;
	}

	/**
	 * 下载文件
	 * 单个文件下载返回的应该是文件的 buffer (Content-Type 为对应的 mime)
	 */
	async downloadFile(path: string): Promise<ArrayBuffer> {
		this.debugLog('downloadFile', { path });
		const endpoint = '/api/SynologyDrive/default/v2/files/download';
		const url = new URL(this.baseUrl + endpoint);
		if (this.sid) {
			url.searchParams.append('_sid', this.sid);
		}

		let req: RequestUrlParam = {
			url: url.toString(),
			method: 'POST',
			headers: {
				'Content-Type': 'application/json'
			},
			throw: false,
			body: JSON.stringify({ files: [path], force_download: true })
		};
		if (this.sid) req.headers!['Cookie'] = `id=${this.sid};`;

		const res = await this.safeRequestUrl(req, 3, { parseJson: false });
		this.debugLog('downloadFile response', { status: res.status, hasDisposition: !!(res.headers?.['content-disposition']), bodyLen: res.arrayBuffer?.byteLength });
		// force_download distinguishes an actual JSON file from an API error envelope.
		const disposition = Object.entries(res.headers).find(([name]) => name.toLowerCase() === 'content-disposition')?.[1];
		if (res.status >= 400 || !disposition) checkResponseError(res);
		if (!disposition) throw new Error(t('safety.invalidResponse'));

		return res.arrayBuffer;
	}

	/**
	 * 删除文件或目录
	 */
	async deleteFile(path: string): Promise<unknown> {
		const endpoint = '/api/SynologyDrive/default/v2/files/delete';
		const res = await this.request(endpoint, { files: [path], permanent: false }, 'POST', 'application/json');
		return res.json;
	}

	/**
	 * 搜索自 start_date (Unix 时间戳，秒) 以来被修改过的文件或文件夹
	 */
	async search(location: string, fileType: 'file' | 'folder' | 'dir', startDateUnix?: number): Promise<unknown> {
		return readAllPages(async (offset, limit) => {
			const endpoint = '/api/SynologyDrive/default/v2/files/search';
			const fields: Record<string, unknown> = { location, file_type: fileType === 'dir' ? 'folder' : fileType };
			if (startDateUnix !== undefined) {
				fields.start_date = startDateUnix;
				fields.time = 'modified_time';
			}
			const page = pageRequest(offset, limit, {}, fields);
			const response = await this.request(`${endpoint}?${page.query}`, page.body, 'POST');
			return response.json;
		}, item => item.file_id ?? item.display_path ?? item.path);
	}
}
