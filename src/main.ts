import { FuzzySuggestModal, Notice, Plugin, TFile } from 'obsidian';
import { EncryptAllSettings, DEFAULT_SETTINGS, EncryptAllSettingTab } from './settings';
import { FileManager } from './utils/file';
import { PREFIX, V2_PREFIX } from './utils/encrypt';
import { askPassword, confirmPlaintext } from './ui/modal';
import { UnlockedModal } from './ui/unlocked';

export default class EncryptAllPlugin extends Plugin {
    settings: EncryptAllSettings;
    fileManager: FileManager;
    private session: UnlockedModal | null = null;
    private status: HTMLElement;
    private prompting = false;
    private active = false;

    async onload(): Promise<void> {
        this.active = true;
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
        if (!Number.isInteger(this.settings.autoEncryptTimeout) || this.settings.autoEncryptTimeout < 10 || this.settings.autoEncryptTimeout > 86400) {
            this.settings.autoEncryptTimeout = DEFAULT_SETTINGS.autoEncryptTimeout;
        }
        this.fileManager = new FileManager(this.app, this.manifest.dir || this.app.vault.configDir + '/plugins/' + this.manifest.id);
        this.registerEvent(this.app.metadataCache.on('changed', (file, data, cache) => this.fileManager.captureMetadata(file, data, cache)));
        this.app.workspace.onLayoutReady(() => this.fileManager.captureInitialMetadata());
        this.addSettingTab(new EncryptAllSettingTab(this.app, this));
        this.status = this.addStatusBarItem();
        this.updateStatus();
        const active = (action: (file: TFile) => Promise<void>) => async () => {
            const file = this.app.workspace.getActiveFile();
            if (file?.extension === 'md') await action(file);
        };
        this.addCommand({ id: 'encrypt-file', name: '加密正文和附件', callback: active(file => this.encryptFile(file)) });
        this.addCommand({ id: 'decrypt-file-temporarily', name: '在内存中解锁', callback: active(file => this.decryptFile(file)) });
        this.addCommand({ id: 'decrypt-file-permanently', name: '完全解密 / 另存旧版恢复副本', callback: active(file => this.decryptFilePermanently(file)) });
        this.addCommand({ id: 'recover-encrypted-backup', name: '从加密恢复副本另存笔记', callback: () => this.chooseRecovery() });
        this.addCommand({ id: 'cleanup-plaintext-attachments', name: '检查并清理已封装的明文附件', callback: active(file => this.cleanupPlaintext(file)) });
        this.addCommand({ id: 'recover-pending-attachment', name: '恢复中断时隔离的明文附件', callback: () => this.choosePending() });
        if (this.fileManager.listPending().length) new Notice('检测到中断时保留的明文附件，请执行“恢复中断时隔离的明文附件”。', 20000);
        this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
            if (!(file instanceof TFile) || file.extension !== 'md') return;
            menu.addItem(item => item.setTitle('加密正文和附件').setIcon('lock').onClick(() => this.encryptFile(file)));
            menu.addItem(item => item.setTitle('在内存中解锁').setIcon('unlock').onClick(() => this.decryptFile(file)));
            menu.addItem(item => item.setTitle('完全解密 / 另存旧版恢复副本').setIcon('key').onClick(() => this.decryptFilePermanently(file)));
        }));
        this.registerDomEvent(document, 'dblclick', event => {
            const target = event.target instanceof Element ? event.target.closest('.nav-file-title') : null;
            const filePath = target?.getAttribute('data-path');
            const file = filePath ? this.app.vault.getAbstractFileByPath(filePath) : null;
            if (file instanceof TFile && file.extension === 'md') {
                void this.app.vault.read(file).then(content => { if (content.startsWith(PREFIX)) return this.decryptFile(file); }).catch(error => new Notice(error.message));
            }
        });
    }

    onunload(): void { this.active = false; this.session?.close(); }

    private updateStatus(): void { this.status?.setText(this.session ? 'EncryptAll · 内存已解锁' : 'EncryptAll · 已锁定'); }

    async saveSettings(): Promise<void> {
        await this.saveData(this.settings);
        this.session?.resetTimeout(this.settings.autoEncryptTimeout);
    }

    private async action(work: () => Promise<void>): Promise<void> {
        if (!this.active) return;
        if (this.prompting) { new Notice('请先完成或关闭当前操作'); return; }
        this.prompting = true;
        try { await work(); } catch (error) {
            console.error('[EncryptAll]', error);
            new Notice(error instanceof Error ? error.message : String(error), 10000);
        } finally { this.prompting = false; }
    }

    async encryptFile(file: TFile): Promise<void> {
        await this.action(async () => {
            if ((await this.app.vault.read(file)).startsWith(PREFIX)) throw new Error('此文件已经加密');
            const result = await askPassword(this.app, '设置加密密码（至少 12 个字符）', true);
            if (!result || !this.active) return;
            new Notice('正在加密并验证，请稍候…');
            const count = await this.fileManager.encryptFile(file, result.password);
            new Notice(`加密完成，已封装 ${count} 个附件。完整密文另有恢复副本。`, 8000);
        });
    }

    async decryptFile(file: TFile): Promise<void> {
        await this.action(async () => {
            if (this.session) throw new Error('请先锁定当前解锁窗口');
            const content = await this.app.vault.read(file);
            if (!content.startsWith(PREFIX)) throw new Error('此文件未加密');
            const result = await askPassword(this.app, '解锁密码', false, !content.startsWith(V2_PREFIX));
            if (!result || !this.active) return;
            const opened = await this.fileManager.exclusive(file, () => this.fileManager.open(file, result.password, result.hash));
            if (!this.active) return;
            this.session = new UnlockedModal(this.app, file, this.fileManager, opened, result.password, this.settings.autoEncryptTimeout, () => { this.session = null; this.updateStatus(); });
            this.session.open();
            this.updateStatus();
        });
    }

    async decryptFilePermanently(file: TFile): Promise<void> {
        await this.action(async () => {
            if (this.session) throw new Error('请先加密保存并锁定当前解锁窗口');
            const content = await this.app.vault.read(file);
            if (!content.startsWith(PREFIX)) throw new Error('此文件未加密');
            const result = await askPassword(this.app, '解密密码', false, !content.startsWith(V2_PREFIX));
            if (!result || !this.active) return;
            const opened = await this.fileManager.exclusive(file, () => this.fileManager.open(file, result.password, result.hash));
            if (!this.active || !await confirmPlaintext(this.app) || !this.active) return;
            const destination = await this.fileManager.permanentlyDecrypt(file, opened);
            if (opened.warnings.length) new Notice(opened.warnings.join('\n'), 20000);
            new Notice('已写入明文：' + destination, 10000);
        });
    }

    private async cleanupPlaintext(file: TFile): Promise<void> {
        await this.action(async () => {
            if (this.session) throw new Error('请先锁定当前解锁窗口');
            const result = await askPassword(this.app, '验证密码并清理中断后留下的明文附件');
            if (!result || !this.active) return;
            const opened = await this.fileManager.exclusive(file, () => this.fileManager.open(file, result.password));
            if (!this.active) return;
            await this.fileManager.cleanupPlaintext(file, opened);
            new Notice('检查完成，已清理内容一致且未共享的明文附件；加密恢复副本已保留。', 10000);
        });
    }

    private choosePending(): void {
        const manager = this.fileManager;
        const items = manager.listPending();
        if (!items.length) { new Notice('暂无隔离附件'); return; }
        const modal = new class extends FuzzySuggestModal<string> {
            getItems(): string[] { return items; }
            getItemText(item: string): string { return item; }
            onChooseItem(item: string): void {
                void manager.recoverPending(item).then(destination => new Notice('已另存明文附件：' + destination, 10000)).catch(error => new Notice(error.message));
            }
        }(this.app);
        modal.setPlaceholder('恢复隔离区明文附件，始终另存，不覆盖原路径');
        modal.open();
    }

    private chooseRecovery(): void {
        const manager = this.fileManager;
        const items = manager.listRecovery();
        if (!items.length) { new Notice('暂无加密恢复副本'); return; }
        const modal = new class extends FuzzySuggestModal<string> {
            getItems(): string[] { return items; }
            getItemText(item: string): string { return manager.recoveryLabel(item); }
            onChooseItem(item: string): void {
                void manager.restoreRecovery(item).then(file => new Notice('已另存加密笔记：' + file.path, 10000)).catch(error => new Notice(error.message));
            }
        }(this.app);
        modal.setPlaceholder('选择加密恢复副本（最新在前，始终另存，不覆盖原笔记）');
        modal.open();
    }
}
