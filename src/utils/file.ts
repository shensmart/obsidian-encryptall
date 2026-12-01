import { App, CachedMetadata, FileSystemAdapter, TFile, normalizePath, parseLinktext } from 'obsidian';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { Buffer } from 'buffer';
import { decrypt, decryptBinary, encrypt, exactBuffer, fromBase64, LegacyHash, MAX_BYTES, PREFIX, sha256, toBase64, V2_PREFIX } from './encrypt';

export interface Attachment { path: string; data: string; sha256: string; }
export interface DocumentData {
    format: 'encryptall';
    version: 2;
    text: string;
    attachments: Attachment[];
    draft?: boolean;
}
export interface OpenDocument {
    document: DocumentData;
    ciphertext: string;
    legacy: boolean;
    warnings: string[];
}
interface Recovery { version: 1; notePath: string; createdAt: string; encryptedContent: string; }

export class DraftSavedError extends Error {
    constructor(message: string, readonly draftText: string) { super(message); }
}

function decodePath(value: string): string {
    try { return decodeURIComponent(value); } catch { return value; }
}

function syncDirectory(directory: string): void {
    // Windows does not support opening directories for fsync; file data is still synced.
    if (process.platform === 'win32') return;
    const fd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function safePath(value: string): string {
    if (typeof value !== 'string' || !value || value.includes('\\') || /[\x00-\x1f:]/.test(value) ||
        value.startsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new Error('Invalid vault-relative path');
    }
    return normalizePath(value);
}

// ponytail: keep native Obsidian parsing; link changes in the memory editor require permanent recovery first.
export function referenceSyntax(text: string): string {
    const result: string[] = [];
    const starts = /`+|~{3,}|%%|<!--|-->|<[^>\n]*>|\\+|^---[ \t]*$|^[ \t]+|^>+[ \t]*|!?\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\(|^[ \t]*\[[^\]\n]+\]:[^\n]*|!?\[[^\]\n]*\]/gm;
    let match: RegExpExecArray | null;
    while ((match = starts.exec(text))) {
        let end = starts.lastIndex;
        if (match[0].endsWith('(')) {
            let depth = 1;
            while (end < text.length && text[end] !== '\n' && depth) {
                const char = text[end++];
                if (char === '\\') end++;
                else if (char === '(') depth++;
                else if (char === ')') depth--;
            }
            starts.lastIndex = end;
        }
        result.push(text.slice(match.index, end));
    }
    // Preserve token order: moving a link out of code while moving another into code
    // must not compare equal. This deliberately rejects some harmless context edits.
    return result.join('\n');
}

export class FileManager {
    private busy = new Set<string>();
    private metadata = new Map<string, { cache: CachedMetadata; mtime: number; text?: string }>();
    readonly recoveryDir: string;
    readonly pendingDir: string;

    constructor(private app: App, pluginDir: string) {
        const adapter = app.vault.adapter as FileSystemAdapter;
        if (typeof adapter.getBasePath !== 'function') throw new Error('EncryptAll requires a desktop filesystem vault');
        this.recoveryDir = path.join(adapter.getBasePath(), safePath(pluginDir), 'recovery');
        this.pendingDir = path.join(adapter.getBasePath(), safePath(pluginDir), 'pending');
        this.captureInitialMetadata();
    }

    captureInitialMetadata(): void {
        for (const file of this.app.vault.getMarkdownFiles()) {
            const cache = this.app.metadataCache.getFileCache(file);
            if (cache && !this.metadata.has(file.path)) this.metadata.set(file.path, { cache, mtime: file.stat.mtime });
        }
    }

    captureMetadata(file: TFile, text: string, cache: CachedMetadata): void {
        this.metadata.set(file.path, { cache, mtime: file.stat.mtime, text });
    }

    async exclusive<T>(file: TFile, work: () => Promise<T>): Promise<T> {
        const key = file.path;
        if (this.busy.has(key)) throw new Error('此文件正在处理，请稍后重试');
        this.busy.add(key);
        try { return await work(); } finally { this.busy.delete(key); }
    }

    private attachmentPath(value: string, notePath: string): string {
        const result = safePath(value);
        if (result === notePath || /\.(?:md|canvas|base)$/i.test(result) || result.split('/').some(p => p.startsWith('.'))) {
            throw new Error('不支持把笔记、隐藏文件或配置目录当作附件: ' + result);
        }
        return result;
    }

    private references(file: TFile, text: string) {
        const indexed = this.metadata.get(file.path);
        if (!indexed || (indexed.text !== undefined ? indexed.text !== text : indexed.mtime !== file.stat.mtime)) {
            throw new Error('笔记索引尚未就绪，请等待 Obsidian 索引完成后重试: ' + file.path);
        }
        const cache = indexed.cache;
        const references = [...(cache.links || []), ...(cache.embeds || [])];
        for (const ref of references) {
            if (text.slice(ref.position.start.offset, ref.position.end.offset) !== ref.original) {
                throw new Error('笔记索引尚未更新，请稍后重试: ' + file.path);
            }
        }
        return [
            ...references.map(ref => ({ target: ref.link, embed: ref.original.startsWith('!') })),
            ...(cache.frontmatterLinks || []).map(ref => ({ target: ref.link, embed: false }))
        ];
    }

    private resolve(target: string, sourcePath: string): TFile | null {
        const raw = target.split('|')[0];
        if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) return null;
        const link = decodePath(parseLinktext(raw).path);
        if (!link) return null;
        return this.app.metadataCache.getFirstLinkpathDest(link, sourcePath);
    }

    private async assertUnshared(paths: Set<string>, note: TFile): Promise<void> {
        if (!paths.size) return;
        for (const canvas of this.app.vault.getFiles().filter(file => file.extension === 'canvas')) {
            const value = JSON.parse(await this.app.vault.read(canvas));
            if (!Array.isArray(value.nodes)) throw new Error('无法检查 Canvas 文件的共享引用: ' + canvas.path);
            for (const node of value.nodes) {
                if (node.type === 'file' && typeof node.file === 'string') {
                    const target = this.resolve(node.file, canvas.path);
                    if (target && paths.has(target.path)) throw new Error('附件还被 Canvas 引用，未继续移除: ' + canvas.path);
                }
            }
        }
        for (const other of this.app.vault.getMarkdownFiles()) {
            if (other.path === note.path) continue;
            const content = await this.app.vault.read(other);
            if (content.startsWith(PREFIX)) continue;
            for (const ref of this.references(other, content)) {
                const target = this.resolve(ref.target, other.path);
                if (target && paths.has(target.path)) {
                    throw new Error(`附件还被 ${other.path} 引用，已停止加密以保护共享文件: ${target.path}`);
                }
            }
        }
    }

    private async collect(file: TFile, text: string): Promise<Attachment[]> {
        const files = new Map<string, TFile>();
        for (const ref of this.references(file, text)) {
            const attachment = this.resolve(ref.target, file.path);
            if (!attachment) {
                if (!/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref.target) &&
                    (ref.embed || /\.[a-z0-9]+(?:[|#]|$)/i.test(ref.target))) {
                    throw new Error('找不到本地附件，未执行加密: ' + ref.target);
                }
                continue;
            }
            if (attachment.extension === 'md') {
                if (ref.embed) throw new Error('不支持加密嵌入的笔记，请先移除嵌入: ' + attachment.path);
                continue;
            }
            this.attachmentPath(attachment.path, file.path);
            files.set(attachment.path, attachment);
        }
        await this.assertUnshared(new Set(files.keys()), file);
        const result: Attachment[] = [];
        let size = 0;
        for (const attachment of files.values()) {
            const data = await this.app.vault.readBinary(attachment);
            size += data.byteLength;
            if (size > 64 * 1024 * 1024) throw new Error('单篇笔记的附件总量不能超过 64 MiB');
            result.push({ path: attachment.path, data: toBase64(new Uint8Array(data)), sha256: await sha256(data) });
        }
        return result;
    }

    private async validate(document: DocumentData, notePath: string): Promise<DocumentData> {
        if (!document || document.format !== 'encryptall' || document.version !== 2 ||
            typeof document.text !== 'string' || !Array.isArray(document.attachments)) throw new Error('Invalid encrypted document');
        const seen = new Set<string>();
        let size = 0;
        for (const attachment of document.attachments) {
            const p = this.attachmentPath(attachment.path, notePath);
            if (seen.has(p)) throw new Error('Duplicate attachment path');
            seen.add(p);
            const bytes = fromBase64(attachment.data);
            size += bytes.length;
            if (size > 64 * 1024 * 1024 || await sha256(exactBuffer(bytes)) !== attachment.sha256) {
                throw new Error('Attachment integrity check failed');
            }
        }
        return document;
    }

    // Immutable encrypted recovery copies are synced before any destructive Vault operation.
    saveRecovery(notePath: string, encryptedContent: string): string {
        safePath(notePath);
        if (!encryptedContent.startsWith(V2_PREFIX)) throw new Error('Recovery copy must be authenticated ciphertext');
        fs.mkdirSync(this.recoveryDir, { recursive: true, mode: 0o700 });
        const name = Date.now() + '-' + toBase64(crypto.getRandomValues(new Uint8Array(12))).replace(/[+/=]/g, '_') + '.json';
        const target = path.join(this.recoveryDir, name);
        const record: Recovery = { version: 1, notePath, createdAt: new Date().toISOString(), encryptedContent };
        const data = JSON.stringify(record);
        const fd = fs.openSync(target, 'wx', 0o600);
        try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        if (fs.readFileSync(target, 'utf8') !== data) throw new Error('Recovery copy verification failed');
        syncDirectory(this.recoveryDir);
        return name;
    }

    listRecovery(): string[] {
        return fs.existsSync(this.recoveryDir) ? fs.readdirSync(this.recoveryDir).filter(p => /^\d+-[A-Za-z0-9_]+\.json$/.test(p)).sort().reverse() : [];
    }

    recoveryLabel(name: string): string {
        try {
            if (!this.listRecovery().includes(name)) return name;
            const value: Recovery = JSON.parse(fs.readFileSync(path.join(this.recoveryDir, name), 'utf8'));
            return value.notePath + ' · ' + value.createdAt;
        } catch { return name + '（损坏的恢复副本）'; }
    }

    async restoreRecovery(name: string): Promise<TFile> {
        if (!this.listRecovery().includes(name)) throw new Error('Invalid recovery selection');
        const value: Recovery = JSON.parse(fs.readFileSync(path.join(this.recoveryDir, name), 'utf8'));
        if (value.version !== 1 || typeof value.encryptedContent !== 'string' || !value.encryptedContent.startsWith(V2_PREFIX)) throw new Error('Invalid recovery copy');
        const originalPath = safePath(value.notePath);
        const restored = originalPath.replace(/\.md$/i, '') + '.recovered-' + name.replace('.json', '') + '.md';
        await this.ensureFolders(restored);
        return this.app.vault.create(restored, value.encryptedContent);
    }

    private async replace(file: TFile, expected: string, next: string): Promise<void> {
        await this.app.vault.process(file, current => {
            if (current !== expected) throw new Error('笔记已被其他编辑或同步修改，已中止；恢复副本已保留');
            return next;
        });
        if (await this.app.vault.read(file) !== next) throw new Error('写入后校验失败，请通过加密恢复副本恢复');
    }

    async encryptFile(file: TFile, password: string): Promise<number> {
        return this.exclusive(file, async () => {
            if (file.extension !== 'md') throw new Error('Only Markdown notes are supported');
            const original = await this.app.vault.read(file);
            if (original.startsWith(PREFIX)) throw new Error('文件已经加密，未重复加密');
            const attachments = await this.collect(file, original);
            const document: DocumentData = { format: 'encryptall', version: 2, text: original, attachments };
            const ciphertext = await encrypt(JSON.stringify(document), password);
            await this.validate(JSON.parse(await decrypt(ciphertext, password)), file.path);
            this.saveRecovery(file.path, ciphertext);
            // Recheck all inputs before committing. A failure leaves originals in place.
            for (const attachment of attachments) await this.assertAttachmentUnchanged(attachment);
            await this.assertUnshared(new Set(attachments.map(a => a.path)), file);
            await this.replace(file, original, ciphertext);
            await this.cleanup(file, document, ciphertext);
            return attachments.length;
        });
    }

    private async cleanup(file: TFile, document: DocumentData, ciphertext: string): Promise<void> {
        const remaining = document.attachments.filter(a => this.app.vault.getAbstractFileByPath(a.path));
        for (const attachment of remaining) await this.assertAttachmentUnchanged(attachment);
        for (const attachment of remaining) {
            if (await this.app.vault.read(file) !== ciphertext) throw new Error('笔记已修改，未继续清理明文附件');
            await this.assertUnshared(new Set([attachment.path]), file);
            await this.assertAttachmentUnchanged(attachment);
            await this.stageAndRemove(attachment, file.path);
        }
    }

    private async stageAndRemove(attachment: Attachment, notePath: string): Promise<void> {
        fs.mkdirSync(this.pendingDir, { recursive: true, mode: 0o700 });
        const id = Date.now() + '-' + Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('hex');
        const staged = path.join(this.pendingDir, id + '.bin');
        const record = path.join(this.pendingDir, id + '.json');
        const fd = fs.openSync(record, 'wx', 0o600);
        try {
            fs.writeFileSync(fd, JSON.stringify({ originalPath: attachment.path, notePath }));
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        const adapter = this.app.vault.adapter as FileSystemAdapter;
        const relative = normalizePath(path.relative(adapter.getBasePath(), staged));
        const original = this.app.vault.getAbstractFileByPath(attachment.path);
        if (!(original instanceof TFile)) throw new Error('附件已移动，未继续移除');
        // Rename isolates the actual current file; later writes to the original path are preserved.
        await this.app.vault.rename(original, relative);
        syncDirectory(this.pendingDir);
        fs.chmodSync(staged, 0o600);
        const before = fs.statSync(staged);
        if (before.size > MAX_BYTES) throw new Error('隔离附件过大，原件已保留，请通过隔离恢复命令处理');
        const data = fs.readFileSync(staged);
        const after = fs.statSync(staged);
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
            createHash('sha256').update(data).digest('hex') !== attachment.sha256) {
            throw new Error('检测到附件并发修改，实际内容已保留在隔离区；请执行“恢复中断时隔离的明文附件”');
        }
        // No await between the isolated-file check and unlink. Never unlink the original path.
        fs.unlinkSync(staged);
        fs.unlinkSync(record);
        if (await this.app.vault.adapter.exists(attachment.path)) {
            throw new Error('原附件路径出现了新文件，已保留新文件；请检查后再清理');
        }
    }

    listPending(): string[] {
        if (!fs.existsSync(this.pendingDir)) return [];
        return fs.readdirSync(this.pendingDir).filter(name => /^\d+-[a-f0-9]+\.json$/.test(name) && fs.existsSync(path.join(this.pendingDir, name.replace('.json', '.bin'))));
    }

    async recoverPending(name: string): Promise<string> {
        if (!this.listPending().includes(name)) throw new Error('Invalid pending recovery');
        const record = JSON.parse(fs.readFileSync(path.join(this.pendingDir, name), 'utf8'));
        const originalPath = safePath(record.originalPath);
        const staged = path.join(this.pendingDir, name.replace('.json', '.bin'));
        const bytes = fs.readFileSync(staged);
        const extension = path.posix.extname(originalPath);
        const destination = originalPath.slice(0, originalPath.length - extension.length) + '.recovered-' + name.replace('.json', '') + extension;
        await this.ensureFolders(destination);
        const restored = await this.app.vault.createBinary(destination, exactBuffer(bytes));
        const expected = createHash('sha256').update(bytes).digest('hex');
        if (await sha256(await this.app.vault.readBinary(restored)) !== expected) throw new Error('恢复文件校验失败，隔离区原件已保留');
        if (createHash('sha256').update(fs.readFileSync(staged)).digest('hex') !== expected) throw new Error('隔离区内容发生变化，已保留两个版本');
        fs.unlinkSync(staged);
        fs.unlinkSync(path.join(this.pendingDir, name));
        return destination;
    }

    async cleanupPlaintext(file: TFile, opened: OpenDocument): Promise<void> {
        await this.exclusive(file, async () => {
            if (opened.legacy || await this.app.vault.read(file) !== opened.ciphertext) throw new Error('仅支持当前已验证的新格式文件');
            await this.validate(opened.document, file.path);
            this.saveRecovery(file.path, opened.ciphertext);
            await this.cleanup(file, opened.document, opened.ciphertext);
        });
    }

    private async assertAttachmentUnchanged(attachment: Attachment): Promise<void> {
        const existing = this.app.vault.getAbstractFileByPath(attachment.path);
        if (!(existing instanceof TFile) || await sha256(await this.app.vault.readBinary(existing)) !== attachment.sha256) {
            throw new Error('附件已修改或移动，已停止删除；加密恢复副本已保留: ' + attachment.path);
        }
    }

    async open(file: TFile, password: string, hash: LegacyHash = 'SHA256'): Promise<OpenDocument> {
        const ciphertext = await this.app.vault.read(file);
        const text = await decrypt(ciphertext, password);
        if (ciphertext.startsWith(V2_PREFIX)) {
            const document = await this.validate(JSON.parse(text), file.path);
            const remaining = document.attachments.filter(a => this.app.vault.getAbstractFileByPath(a.path));
            const warnings = remaining.length ? ['磁盘上仍有同路径文件，可能是中断后留下的明文附件。请使用“检查并清理已封装的明文附件”；不同内容和共享文件不会被删除。'] : [];
            if (document.draft) warnings.push('这是引用或上下文发生变化的恢复草稿，附件列表可能不完整。请先完全解密，确认附件链接后重新加密，不能视为完整附件备份。');
            return { document, ciphertext, legacy: false, warnings };
        }
        const warnings = ['旧格式没有认证校验，只允许另存恢复副本；原密文和附件不会被覆盖。'];
        const match = text.match(/^<!--ENCRYPT_MAP:([^\n]*?)-->\r?\n?/);
        const mappings = match ? JSON.parse(match[1]) : {};
        let originalText = match ? text.slice(match[0].length) : text;
        const attachments: Attachment[] = [];
        for (const [name, raw] of Object.entries(mappings)) {
            const mapping = raw as { originalPath: string; encryptedPath: string; originalName: string };
            const originalPath = this.attachmentPath(mapping.originalPath, file.path);
            const encryptedPath = safePath(mapping.encryptedPath);
            if (!name || name.includes('/') || !/^[^\x00-\x1f]+$/.test(name)) throw new Error('Invalid legacy mapping');
            // The old format replaced only the basename; restore it without changing aliases/size suffixes.
            const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            originalText = originalText.replace(new RegExp(escaped + '(?=[|#\\]\\)\\s])', 'g'), () => path.posix.basename(originalPath));
            try {
                const existing = this.app.vault.getAbstractFileByPath(encryptedPath);
                if (!(existing instanceof TFile)) throw new Error('附件密文不存在');
                const data = await decryptBinary(await this.app.vault.readBinary(existing), password, hash);
                attachments.push({ path: originalPath, data: toBase64(new Uint8Array(data)), sha256: await sha256(data) });
            } catch (error) {
                warnings.push(originalPath + ': ' + (error instanceof Error ? error.message : String(error)));
            }
        }
        return { document: { format: 'encryptall', version: 2, text: originalText, attachments }, ciphertext, legacy: true, warnings };
    }

    async save(file: TFile, opened: OpenDocument, text: string, password: string): Promise<string> {
        return this.exclusive(file, async () => {
            if (opened.legacy) throw new Error('旧格式仅允许另存恢复副本');
            const referencesChanged = referenceSyntax(text) !== referenceSyntax(opened.document.text);
            const next = { ...opened.document, text, ...(referencesChanged ? { draft: true } : {}) };
            const ciphertext = await encrypt(JSON.stringify(next), password);
            await this.validate(JSON.parse(await decrypt(ciphertext, password)), file.path);
            this.saveRecovery(file.path, ciphertext);
            try {
                if (referencesChanged) {
                    throw new Error('更改链接请先完全解密');
                }
                await this.replace(file, opened.ciphertext, ciphertext);
            } catch (error) {
                throw new DraftSavedError((error instanceof Error ? error.message : String(error)) + '；最新草稿已另存加密恢复副本', text);
            }
            return ciphertext;
        });
    }

    private async ensureFolders(filePath: string): Promise<void> {
        const parts = safePath(filePath).split('/');
        parts.pop();
        let parent = '';
        for (const part of parts) {
            parent = parent ? parent + '/' + part : part;
            if (!await this.app.vault.adapter.exists(parent)) await this.app.vault.createFolder(parent);
        }
    }

    async permanentlyDecrypt(file: TFile, opened: OpenDocument): Promise<string> {
        return this.exclusive(file, async () => {
            if (await this.app.vault.read(file) !== opened.ciphertext) throw new Error('笔记已修改，请重新解锁');
            if (opened.legacy) {
                // Preserve all unverified legacy ciphertext; recover into a separate directory.
                const root = 'EncryptAll-recovered-' + Date.now() + '-' + crypto.getRandomValues(new Uint32Array(1))[0].toString(16);
                for (const attachment of opened.document.attachments) {
                    const destination = root + '/' + safePath(attachment.path);
                    await this.ensureFolders(destination);
                    await this.app.vault.createBinary(destination, exactBuffer(fromBase64(attachment.data)));
                }
                const destination = root + '/' + safePath(file.path);
                await this.ensureFolders(destination);
                const restoredText = opened.document.text.replace(/(!?\[\[)([^\]\n]+)(\]\])|(!?\[[^\]\n]*\]\()([^\n]*?)(\))/g,
                    (whole, wikiStart, wikiTarget, wikiEnd, mdStart, mdTarget, mdEnd) => {
                        const raw = (wikiTarget || mdTarget) as string;
                        const target = decodePath(raw.split(/[|#]/)[0]);
                        const attachment = opened.document.attachments.find(a => a.path === target || a.path.endsWith('/' + target));
                        if (!attachment) return whole;
                        const suffix = raw.slice(raw.split(/[|#]/)[0].length);
                        return wikiStart ? wikiStart + root + '/' + attachment.path + suffix + wikiEnd : mdStart + '/' + root + '/' + encodeURI(attachment.path) + suffix + mdEnd;
                    });
                await this.app.vault.create(destination, restoredText);
                return destination;
            }
            await this.validate(opened.document, file.path);
            // Detect every conflict before creating anything; never remove existing files.
            for (const attachment of opened.document.attachments) {
                const existing = this.app.vault.getAbstractFileByPath(attachment.path);
                if (existing && (!(existing instanceof TFile) || await sha256(await this.app.vault.readBinary(existing)) !== attachment.sha256)) {
                    throw new Error('恢复路径已存在不同内容，未覆盖: ' + attachment.path);
                }
            }
            this.saveRecovery(file.path, opened.ciphertext);
            for (const attachment of opened.document.attachments) {
                if (!this.app.vault.getAbstractFileByPath(attachment.path)) {
                    await this.ensureFolders(attachment.path);
                    await this.app.vault.createBinary(attachment.path, exactBuffer(fromBase64(attachment.data)));
                }
                await this.assertAttachmentUnchanged(attachment);
            }
            // Ciphertext, including every attachment, survives any partial restore or failed commit.
            await this.replace(file, opened.ciphertext, opened.document.text);
            return file.path;
        });
    }
}
