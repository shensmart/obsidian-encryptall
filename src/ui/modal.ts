import { App, Modal, Setting } from 'obsidian';
import { LegacyHash } from '../utils/encrypt';

export interface PasswordResult { password: string; hash: LegacyHash; }

export function askPassword(app: App, title: string, confirmation = false, legacy = false): Promise<PasswordResult | null> {
    return new Promise(resolve => {
        let result: PasswordResult | null = null;
        let hash: LegacyHash = 'SHA256';
        const modal = new Modal(app);
        modal.onOpen = () => {
            modal.contentEl.createEl('h2', { text: title });
            if (legacy) modal.contentEl.createEl('p', { text: '旧格式没有完整性认证。只读取并另存恢复副本，原密文会保留；恢复出的附件需人工核对。' });
            const first = modal.contentEl.createEl('input', { type: 'password', placeholder: '密码', attr: { 'aria-label': '密码', autocomplete: confirmation ? 'new-password' : 'current-password' } });
            const second = confirmation ? modal.contentEl.createEl('input', { type: 'password', placeholder: '再次输入密码', attr: { 'aria-label': '再次输入密码', autocomplete: 'new-password' } }) : null;
            if (legacy) new Setting(modal.contentEl).setName('旧版附件兼容选项').setDesc('通常使用 SHA-256；仅早期 CryptoJS 4.1 文件需要 SHA-1。').addDropdown(dropdown => dropdown.addOption('SHA256', 'SHA-256').addOption('SHA1', 'SHA-1（早期版本）').onChange(value => { hash = value as LegacyHash; }));
            const error = modal.contentEl.createEl('p', { attr: { role: 'alert' } });
            const submit = () => {
                if (!first.value) { error.setText('请输入密码'); return; }
                if (confirmation && first.value.length < 12) { error.setText('请使用至少 12 个字符的密码或口令'); return; }
                if (second && first.value !== second.value) { error.setText('两次密码不一致'); return; }
                result = { password: first.value, hash };
                first.value = '';
                if (second) second.value = '';
                modal.close();
            };
            for (const input of [first, second]) input?.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } });
            modal.contentEl.createEl('button', { text: '确定', cls: 'mod-cta' }).onclick = submit;
            modal.contentEl.createEl('button', { text: '取消' }).onclick = () => modal.close();
            first.focus();
        };
        modal.onClose = () => { modal.contentEl.empty(); resolve(result); };
        modal.open();
    });
}

export function confirmPlaintext(app: App): Promise<boolean> {
    return new Promise(resolve => {
        let accepted = false;
        const modal = new Modal(app);
        modal.onOpen = () => {
            modal.contentEl.createEl('h2', { text: '完全解密并写入明文' });
            modal.contentEl.createEl('p', { text: '正文和附件将以明文写入库中，可能被同步、备份和索引。系统会保留加密恢复副本，遇到同名不同内容的文件会停止。' });
            modal.contentEl.createEl('button', { text: '写入明文', cls: 'mod-warning' }).onclick = () => { accepted = true; modal.close(); };
            modal.contentEl.createEl('button', { text: '取消' }).onclick = () => modal.close();
        };
        modal.onClose = () => { modal.contentEl.empty(); resolve(accepted); };
        modal.open();
    });
}
