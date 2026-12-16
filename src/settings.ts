import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import { ConfirmModal } from './ui/confirm-modal';
import SynologySyncPlugin from './main';
import { SynologyClient } from './api/client';
import { t } from './locales';
import {
	DEFAULT_EXTERNAL_DELETE_POLICY,
	DEFAULT_MAX_FILE_SIZE_MB,
	DEFAULT_PATH_COLLISION_POLICY,
	ExternalDeletePolicy,
	MAX_MAX_FILE_SIZE_MB,
	MIN_MAX_FILE_SIZE_MB,
	normalizeExternalDeletePolicy,
	normalizeMaxFileSizeMB,
	normalizePathCollisionPolicy,
	PathCollisionPolicy,
} from './sync/validation';

export interface SynologySyncSettings {
	nasUrl: string;
	username: string;
	password: string;
	otpCode: string;
	sid: string;
	syncFolder: string;
	lastSyncTime?: number;
	debugMode?: boolean;
	maxFileSizeMB?: number;
	externalDeletePolicy?: ExternalDeletePolicy;
	pathCollisionPolicy?: PathCollisionPolicy;
}

export const DEFAULT_SETTINGS: SynologySyncSettings = {
	nasUrl: '',
	username: '',
	password: '',
	otpCode: '',
	sid: '',
	syncFolder: '/ObsidianSync',
	debugMode: false,
	maxFileSizeMB: DEFAULT_MAX_FILE_SIZE_MB,
	externalDeletePolicy: DEFAULT_EXTERNAL_DELETE_POLICY,
	pathCollisionPolicy: DEFAULT_PATH_COLLISION_POLICY,
};

// @ts-expect-error TS2515: Obsidian 1.13 uses getSettingDefinitions; installed typings still require display.
export class SynologySyncSettingTab extends PluginSettingTab {
	plugin: SynologySyncPlugin;

	constructor(app: App, plugin: SynologySyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private refresh(): void {
		const update = (this as unknown as { update?: () => void }).update;
		if (typeof update === 'function') update.call(this);
	}

	getSettingDefinitions() {
		return [
			{
				type: "group",
				heading: t('settings.connection'),
				items: [
					{
						id: "nasUrl",
						name: t('settings.nasUrl.name'),
						description: t('settings.nasUrl.desc'),
						render: (setting: Setting) => {
							setting.addText((text) =>
								text
									.setPlaceholder('HTTPS://...')
									.setValue(this.plugin.settings.nasUrl)
									.onChange(async (value) => {
										this.plugin.settings.nasUrl = value;
										await this.plugin.saveSettings();
									})
							);
						}
					},
					{
						id: "username",
						name: t('settings.username.name'),
						description: t('settings.username.desc'),
						render: (setting: Setting) => {
							setting.addText((text) =>
								text
									.setPlaceholder('Admin')
									.setValue(this.plugin.settings.username)
									.onChange(async (value) => {
										this.plugin.settings.username = value;
										await this.plugin.saveSettings();
									})
							);
						}
					},
					{
						id: "password",
						name: t('settings.password.name'),
						description: t('settings.password.desc'),
						render: (setting: Setting) => {
							setting.addText((text) => {
								text.inputEl.type = 'password';
								text.setPlaceholder('Password')
									.setValue(this.plugin.settings.password)
									.onChange(async (value) => {
										this.plugin.settings.password = value;
										await this.plugin.saveSettings();
									});
							});
						}
					},
					{
						id: "otpCode",
						name: t('settings.otp.name'),
						description: t('settings.otp.desc'),
						render: (setting: Setting) => {
							setting.addText((text) =>
								text
									.setPlaceholder('(Optional)')
									.setValue(this.plugin.settings.otpCode)
									.onChange(async (value) => {
										this.plugin.settings.otpCode = value;
										await this.plugin.saveSettings();
									})
							);
						}
					},
					{
						id: "syncFolder",
						name: t('settings.syncFolder.name'),
						description: t('settings.syncFolder.desc'),
						render: (setting: Setting) => {
							setting.addText((text) => {
								text
									.setPlaceholder('/obsidiansync')
									.setValue(this.plugin.settings.syncFolder)
									.onChange(async (value) => {
										this.plugin.settings.syncFolder = value;
										await this.plugin.saveSettings();
									});
								
								setting.addButton((btn) => {
									btn.setButtonText((t('settings.syncFolder.browse')) || 'Browse')
									   .onClick(async () => {
										   if (!this.plugin.settings.sid) {
											   new Notice(t('notice.loginRequired'));
											   return;
										   }
										   try {
											   const client = await this.plugin.getClient();
											   const { RemoteFolderModal } = await import('./ui/remote-folder-modal');
											   new RemoteFolderModal(this.app, client, (selectedPath) => {
												   text.setValue(selectedPath);
												   this.plugin.settings.syncFolder = selectedPath;
												   void this.plugin.saveSettings();
											   }).open();
										   } catch (e) {
											   new Notice(String(e));
										   }
									   });
								});
							});
						}
					},
					{
						id: "testConn",
						name: t('settings.testConn.name'),
						description: this.plugin.settings.sid ? t('settings.testConn.desc.hasSid') : t('settings.testConn.desc.noSid'),
						render: (setting: Setting) => {
							setting.addButton((btn) => {
								btn
									.setButtonText(this.plugin.settings.sid ? t('settings.testConn.btn.relogin') : t('settings.testConn.btn.test'))
									.setCta()
									.onClick(async () => {
										const { nasUrl, username, password, otpCode, sid: previousSid } = this.plugin.settings;
										const client = new SynologyClient(nasUrl, username, password, otpCode);
										client.debugMode = this.plugin.settings.debugMode ?? false;
										
										try {
											btn.setDisabled(true);
											// 重新登录前尽力登出旧会话并清空本地失效 sid，防止后续失败或改表后残留无效会话
											if (previousSid) {
												await client.logout(previousSid);
												if (this.plugin.settings.sid === previousSid) {
													this.plugin.settings.sid = '';
													await this.plugin.saveSettings();
												}
											}
											const sid = await client.login();
											// 若等待 NAS 登录响应期间用户修改了连接表单，主动登出刚创建的新会话防止泄露
											const current = this.plugin.settings;
											if (current.nasUrl !== nasUrl || current.username !== username || current.password !== password || current.otpCode !== otpCode) {
												await client.logout(sid);
												return;
											}
											this.plugin.settings.sid = sid;
											this.plugin.settings.otpCode = ''; // 登录成功后清空一次性验证码
											await this.plugin.saveSettings();
											new Notice(t('notice.connSuccess'));
											
											this.refresh();
											void this.plugin.runEngineSync(true, true);
										} catch (err: unknown) {
											const errorMsg = err instanceof Error ? err.message : String(err);
											new Notice(t('notice.connFailed', { error: errorMsg }));
										} finally { btn.setDisabled(false); }
									});
							});
						}
					},
					{
						id: "maxFileSizeMB",
						name: t('settings.maxFileSize.name'),
						description: t('settings.maxFileSize.desc'),
						render: (setting: Setting) => {
							setting.addText((text) => {
								text.inputEl.type = 'number';
								text.inputEl.min = String(MIN_MAX_FILE_SIZE_MB);
								text.inputEl.max = String(MAX_MAX_FILE_SIZE_MB);
								text.inputEl.step = '1';
								text
									.setPlaceholder(String(DEFAULT_MAX_FILE_SIZE_MB))
									.setValue(String(normalizeMaxFileSizeMB(this.plugin.settings.maxFileSizeMB)))
									.onChange(async (value) => {
										const parsed = Number(value.trim());
										if (!Number.isFinite(parsed) || parsed < MIN_MAX_FILE_SIZE_MB || parsed > MAX_MAX_FILE_SIZE_MB) return;
										this.plugin.settings.maxFileSizeMB = Math.floor(parsed);
										await this.plugin.saveSettings();
									});
								// 失焦时将空值或越界输入规范化回显，避免界面与实际生效值不一致
								text.inputEl.addEventListener('blur', () => {
									const normalized = normalizeMaxFileSizeMB(text.getValue().trim());
									text.setValue(String(normalized));
									if (this.plugin.settings.maxFileSizeMB !== normalized) {
										this.plugin.settings.maxFileSizeMB = normalized;
										void this.plugin.saveSettings();
									}
								});
							});
						}
					},
					{
						id: "externalDeletePolicy",
						name: t('settings.externalDelete.name'),
						description: t('settings.externalDelete.desc'),
						render: (setting: Setting) => {
							setting.addDropdown((dropdown) =>
								dropdown
									.addOption('preserve-local', t('settings.externalDelete.preserveLocal'))
									.addOption('delete-local', t('settings.externalDelete.deleteLocal'))
									.setValue(normalizeExternalDeletePolicy(this.plugin.settings.externalDeletePolicy))
									.onChange(async (value) => {
										this.plugin.settings.externalDeletePolicy = normalizeExternalDeletePolicy(value);
										await this.plugin.saveSettings();
									})
							);
						}
					},
					{
						id: "pathCollisionPolicy",
						name: t('settings.pathCollision.name'),
						description: t('settings.pathCollision.desc'),
						render: (setting: Setting) => {
							setting.addDropdown((dropdown) =>
								dropdown
									.addOption('block', t('settings.pathCollision.block'))
									.addOption('rename', t('settings.pathCollision.rename'))
									.setValue(normalizePathCollisionPolicy(this.plugin.settings.pathCollisionPolicy))
									.onChange(async (value) => {
										this.plugin.settings.pathCollisionPolicy = normalizePathCollisionPolicy(value);
										await this.plugin.saveSettings();
									})
							);
						}
					},
					{
						id: "debugMode",
						name: t('settings.debugMode.name'),
						description: t('settings.debugMode.desc'),
						render: (setting: Setting) => {
							setting.addToggle((toggle) =>
								toggle
									.setValue(this.plugin.settings.debugMode ?? false)
									.onChange(async (value) => {
										this.plugin.settings.debugMode = value;
										await this.plugin.saveSettings();
									})
							);
						}
					}
				]
			},
			{
				type: "group",
				heading: t('settings.dangerZone'),
				items: [
					{
						id: "dangerZoneDesc",
						render: (setting: Setting) => {
							setting.setDesc(t('settings.dangerZone.desc'));
						}
					},
					{
						id: "forceUpload",
						name: t('settings.forceUpload.name'),
						description: t('settings.forceUpload.desc'),
						render: (setting: Setting) => {
							setting.addButton((btn) => {
								btn.setButtonText(t('settings.forceUpload.btn'))
								   .setWarning()
								   .onClick(() => {
									   new ConfirmModal(this.app, t('settings.forceUpload.confirm'), () => {
										   void this.plugin.doForceUpload();
									   }).open();
								   });
							});
						}
					},
					{
						id: "forceDownload",
						name: t('settings.forceDownload.name'),
						description: t('settings.forceDownload.desc'),
						render: (setting: Setting) => {
							setting.addButton((btn) => {
								btn.setButtonText(t('settings.forceDownload.btn'))
								   .setWarning()
								   .onClick(() => {
									   new ConfirmModal(this.app, t('settings.forceDownload.confirm'), () => {
										   void this.plugin.doForceDownload();
									   }).open();
								   });
							});
						}
					},
					{
						id: "recoverSyncLock",
						name: t('settings.recoverLock.name'),
						description: t('settings.recoverLock.desc'),
						render: (setting: Setting) => {
							setting.addButton(btn => btn.setButtonText(t('settings.recoverLock.btn')).setWarning().onClick(() => {
								new ConfirmModal(this.app, t('settings.recoverLock.confirm'), () => this.plugin.doRecoverSyncLock()).open();
							}));
						}
					},
					{
						id: "rebuild",
						name: t('settings.rebuild.name'),
						description: t('settings.rebuild.desc'),
						render: (setting: Setting) => {
							setting.addButton((btn) => {
								btn.setButtonText(t('settings.rebuild.btn'))
								   .onClick(() => {
									   new ConfirmModal(this.app, t('settings.rebuild.confirm'), () => {
										   void this.plugin.doRebuildSyncState();
									   }).open();
								   });
							});
						}
					}
				]
			}
		];
	}
}
