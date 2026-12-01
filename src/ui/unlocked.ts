import { App, Modal, Notice, TFile } from 'obsidian';
import { exactBuffer, fromBase64 } from '../utils/encrypt';
import { DraftSavedError, FileManager, OpenDocument } from '../utils/file';

export class UnlockedModal extends Modal {
    private editor: HTMLTextAreaElement;
    private status: HTMLElement;
    private idle: ReturnType<typeof setTimeout> | null = null;
    private autosave: ReturnType<typeof setTimeout> | null = null;
    private saving: Promise<void> | null = null;
    private closing = false;
    private urls: string[] = [];

    constructor(app: App, readonly file: TFile, private manager: FileManager,
        private opened: OpenDocument, private password: string, private timeout: number,
        private finished: () => void) { super(app); }

    onOpen(): void {
        this.modalEl.addClass('encryptall-unlocked');
        this.contentEl.createEl('h2', { text: this.file.basename });
        this.contentEl.createEl('p', { text: this.opened.legacy ? '旧格式恢复预览（只读）。原文件保持不变，使用“完全解密 / 另存旧版恢复副本”导出。' : '此窗口在内存中解锁，库内始终保存密文。正文修改会自动加密保存；更改附件链接请先完全解密。' });
        for (const warning of this.opened.warnings) this.contentEl.createEl('p', { text: warning, cls: 'encryptall-warning' });
        this.editor = this.contentEl.createEl('textarea', { cls: 'encryptall-editor', attr: { 'aria-label': '解锁后的正文', spellcheck: 'false' } });
        this.editor.value = this.opened.document.text;
        this.editor.readOnly = this.opened.legacy;
        this.status = this.contentEl.createEl('p', { text: '已解锁，磁盘正文保持加密', attr: { role: 'status' } });
        this.editor.addEventListener('input', () => {
            this.status.setText('有未保存的修改');
            this.resetTimeout();
            if (this.autosave) clearTimeout(this.autosave);
            this.autosave = setTimeout(() => { this.autosave = null; void this.flush().catch(error => this.status.setText('保存失败，内容仍在窗口中：' + error.message)); }, 1000);
        });
        this.editor.addEventListener('keydown', () => this.resetTimeout());
        this.contentEl.addEventListener('pointerdown', () => this.resetTimeout());
        if (!this.opened.legacy) this.contentEl.createEl('button', { text: '加密保存', cls: 'mod-cta' }).onclick = () => { void this.flush().catch(error => new Notice(error.message)); };
        this.contentEl.createEl('button', { text: '锁定并关闭' }).onclick = () => this.close();
        const attachments = this.contentEl.createDiv();
        for (const attachment of this.opened.document.attachments) {
            const row = attachments.createDiv();
            row.createSpan({ text: attachment.path + ' ' });
            row.createEl('button', { text: '导出明文附件' }).onclick = () => {
                const bytes = exactBuffer(fromBase64(attachment.data));
                const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
                this.urls.push(url);
                const link = row.createEl('a', { attr: { href: url, download: attachment.path.split('/').pop() || 'attachment' } });
                link.click();
                link.remove();
            };
            const extension = attachment.path.split('.').pop()?.toLowerCase();
            if (extension && ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(extension)) {
                row.createEl('button', { text: '内存预览' }).onclick = event => {
                    const url = URL.createObjectURL(new Blob([exactBuffer(fromBase64(attachment.data))], { type: 'image/' + (extension === 'jpg' ? 'jpeg' : extension) }));
                    this.urls.push(url);
                    row.createEl('img', { cls: 'encryptall-preview', attr: { src: url, alt: attachment.path } });
                    (event.target as HTMLButtonElement).disabled = true;
                };
            }
        }
        this.resetTimeout();
        this.editor.focus();
    }

    resetTimeout(seconds = this.timeout): void {
        this.timeout = seconds;
        if (this.idle) clearTimeout(this.idle);
        this.idle = setTimeout(() => { this.idle = null; this.close(); }, seconds * 1000);
    }

    async flush(): Promise<void> {
        if (this.saving) await this.saving;
        if (this.opened.legacy || !this.editor || this.editor.value === this.opened.document.text) return;
        const text = this.editor.value;
        this.status.setText('正在加密保存…');
        this.saving = (async () => {
            const ciphertext = await this.manager.save(this.file, this.opened, text, this.password);
            this.opened = { ...this.opened, document: { ...this.opened.document, text }, ciphertext };
            this.status.setText(this.editor.value === text ? '已加密保存' : '有未保存的修改');
        })();
        try { await this.saving; } finally { this.saving = null; }
    }

    close(): void {
        if (this.closing) return;
        this.closing = true;
        if (this.autosave) { clearTimeout(this.autosave); this.autosave = null; }
        if (this.editor) this.editor.readOnly = true;
        void (async () => {
            for (;;) {
                try { await this.flush(); } catch (error) {
                    if (!(error instanceof DraftSavedError)) throw error;
                    if (this.editor.value !== error.draftText) continue;
                    new Notice(error.message + '。使用“从加密恢复副本另存笔记”找回草稿。', 15000);
                    break;
                }
                if (this.opened.legacy || !this.editor || this.editor.value === this.opened.document.text) break;
            }
            Modal.prototype.close.call(this);
        })().catch(error => {
            this.closing = false;
            if (this.editor) this.editor.readOnly = this.opened.legacy;
            new Notice('未关闭窗口，避免丢失修改：' + error.message, 15000);
        });
    }

    onClose(): void {
        if (this.idle) clearTimeout(this.idle);
        if (this.autosave) clearTimeout(this.autosave);
        for (const url of this.urls) URL.revokeObjectURL(url);
        this.urls = [];
        this.password = '';
        if (this.editor) this.editor.value = '';
        this.opened.document.text = '';
        this.opened.document.attachments = [];
        this.contentEl.empty();
        this.finished();
    }
}
