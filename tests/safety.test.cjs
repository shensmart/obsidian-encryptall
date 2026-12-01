'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { webcrypto, randomBytes } = require('node:crypto');
const esbuild = require('esbuild');
const golden = require('./fixtures/legacy.json');
globalThis.crypto ||= webcrypto;

class TFile {
    constructor(filePath) {
        this.path = filePath;
        this.name = path.posix.basename(filePath);
        this.extension = path.posix.extname(filePath).slice(1);
        this.basename = path.posix.parse(filePath).name;
        this.stat = { mtime: 1, size: 0 };
    }
}
class Element {
    constructor(tag = 'div', options = {}) { this.tag = tag; this.children = []; this.value = ''; this.text = options.text || ''; this.events = {}; }
    createEl(tag, options) { const child = new Element(tag, options); this.children.push(child); return child; }
    createDiv() { return this.createEl('div'); }
    createSpan(options) { return this.createEl('span', options); }
    setText(text) { this.text = text; }
    addClass() {}
    focus() {}
    addEventListener(name, callback) { this.events[name] = callback; }
    empty() { this.children = []; }
    click() { this.onclick?.({target:this}); }
    remove() {}
}
class Modal {
    constructor(app) { this.app = app; this.contentEl = new Element(); this.modalEl = new Element(); this.closed = false; }
    open() { this.onOpen(); }
    close() { this.closed = true; this.onClose(); }
}
const notices = [];
const obsidian = { TFile, Modal, Notice: class { constructor(text) { notices.push(text); } }, normalizePath: p => p, parseLinktext: p => ({ path: p.split('#')[0] }) };
const built = esbuild.buildSync({
    stdin: { contents: "export * from './src/utils/encrypt'; export * from './src/utils/file'; export * from './src/ui/unlocked';", resolveDir: path.resolve(__dirname, '..') },
    bundle: true, platform: 'node', format: 'cjs', write: false, external: ['obsidian']
}).outputFiles[0].text;
const compiled = new Module(path.join(__dirname, 'safety-bundle.cjs'), module);
compiled.paths = module.paths;
compiled.require = name => name === 'obsidian' ? obsidian : module.require(name);
compiled._compile(built, path.join(__dirname, 'safety-bundle.cjs'));
const api = compiled.exports;
const password = 'test-only-long-password';
const buffer = bytes => Uint8Array.from(bytes).buffer;

function fixture(initial, links = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'encryptall-safety-'));
    const files = new Map(Object.entries(initial).map(([p, data]) => [p, { file: new TFile(p), data: Buffer.from(data) }]));
    const folders = new Set(['']);
    const caches = new Map();
    for (const [source, refs] of Object.entries(links)) {
        const text = files.get(source).data.toString();
        caches.set(source, { links: refs.filter(r => !r.embed).map(ref), embeds: refs.filter(r => r.embed).map(ref) });
        function ref(r) {
            const start = text.indexOf(r.original);
            assert(start >= 0, 'test reference must exist in its source');
            return { link: r.link, original: r.original, position: { start: { offset: start }, end: { offset: start + r.original.length } } };
        }
    }
    for (const item of files.values()) { item.file.stat.size = item.data.length; if (item.file.extension === 'md' && !caches.has(item.file.path)) caches.set(item.file.path, { links: [], embeds: [] }); }
    const state = { failProcess: false, failCreate: false, failDelete: false, beforeProcess: null, deleted: [], created: [] };
    const app = {
        vault: {
            configDir: '.obsidian', adapter: { getBasePath: () => directory, exists: async p => folders.has(p) || files.has(p) },
            getMarkdownFiles: () => [...files.values()].filter(x => x.file.extension === 'md').map(x => x.file),
            getFiles: () => [...files.values()].map(x => x.file),
            getAbstractFileByPath: p => files.get(p)?.file || null,
            read: async f => { if (!files.has(f.path)) throw Error('missing note'); return files.get(f.path).data.toString(); },
            readBinary: async f => buffer(files.get(f.path).data),
            process: async (f, update) => {
                if (state.beforeProcess) await state.beforeProcess(f);
                if (state.failProcess) throw Error('injected note commit failure');
                const next = update(files.get(f.path).data.toString());
                files.get(f.path).data = Buffer.from(next);
                f.stat.mtime++;
                return next;
            },
            createBinary: async (p, bytes) => {
                if (state.failCreate) throw Error('injected attachment write failure');
                if (files.has(p)) throw Error('existing file');
                const file = new TFile(p);
                files.set(p, { file, data: Buffer.from(bytes) }); state.created.push(p); return file;
            },
            create: async (p, text) => app.vault.createBinary(p, Buffer.from(text)),
            createFolder: async p => { folders.add(p); },
            rename: async (f, destination) => {
                if (state.failDelete) throw Error('injected delete failure');
                if (state.beforeRename) state.beforeRename(f);
                const original=f.path;
                const target=path.join(directory,destination);
                fs.writeFileSync(target,files.get(original).data);
                files.delete(original);
                f.path=destination;
                state.deleted.push(original);
                if (state.afterRename) state.afterRename(f);
            },
            delete: async f => { if (state.failDelete) throw Error('injected delete failure'); state.deleted.push(f.path); files.delete(f.path); }
        },
        metadataCache: {
            getFileCache: f => caches.get(f.path) || null,
            getFirstLinkpathDest: (link, source) => {
                for (const p of [link, path.posix.join(path.posix.dirname(source), link)]) if (files.has(p)) return files.get(p).file;
                return [...files.values()].find(x => x.file.name === link)?.file || null;
            }
        }
    };
    const manager = new api.FileManager(app, '.obsidian/plugins/encryptall');
    return { app, manager, files, caches, state, note: files.get('note.md')?.file, directory, close() { fs.rmSync(directory, { recursive: true, force: true }); } };
}
function attachmentFixture(text = '![[assets/photo.bin|300]]', bytes = Buffer.from([1, 2, 0, 0])) {
    return fixture({ 'note.md': text, 'assets/photo.bin': bytes }, { 'note.md': [{ link: 'assets/photo.bin', original: text, embed: true }] });
}

test('AES-GCM preserves exact bytes, empty files, zeros and large attachments', async () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from([0]), Buffer.from([1,2,0,0]), Buffer.alloc(16, 65), randomBytes(65537)]) {
        const ciphertext = await api.encryptBinary(buffer(bytes), password);
        assert.deepEqual(Buffer.from(await api.decryptBinary(ciphertext, password)), bytes);
    }
});

test('wrong password, changed ciphertext/header, truncation and excessive KDF cost are rejected', async () => {
    const encrypted = await api.encrypt('private note', password);
    await assert.rejects(api.decrypt(encrypted, 'wrong-password'));
    const value = JSON.parse(encrypted.slice(api.V2_PREFIX.length));
    const changed = Buffer.from(value.ciphertext, 'base64'); changed[0] ^= 1;
    await assert.rejects(api.decrypt(api.V2_PREFIX + JSON.stringify({ ...value, ciphertext: changed.toString('base64') }), password));
    await assert.rejects(api.decrypt(api.V2_PREFIX + JSON.stringify({ ...value, iterations: value.iterations + 1 }), password));
    await assert.rejects(api.decrypt(api.V2_PREFIX + JSON.stringify({ ...value, iterations: 2000001 }), password));
    await assert.rejects(api.decrypt(encrypted.slice(0, -4), password));
    await assert.rejects(api.decrypt('ENCRYPTED:3:anything', password));
});

test('large incompressible Unicode text avoids argument-spread and Base64 regex stack failures', async () => {
    const text = '中文🙂\u0000\n' + randomBytes(350000).toString('base64') + '\n';
    assert.equal(await api.decrypt(await api.encrypt(text, password), password), text);
});

test('original v1 golden fixtures decrypt exactly, including both PBKDF2 hash defaults and trailing zeros', async () => {
    assert.equal(await api.decrypt(golden.ciphertext, golden.password), golden.text);
    for (const [field, hash] of [['sha256','SHA256'], ['sha1','SHA1']]) {
        assert.equal(Buffer.from(await api.decryptBinary(buffer(Buffer.from(golden[field], 'base64')), golden.password, hash)).toString('base64'), golden.originalBase64);
    }
    await assert.rejects(api.decrypt(golden.ciphertext, 'wrong-password'));
    await assert.rejects(api.decryptBinary(buffer(Buffer.from(golden.sha256, 'base64').subarray(1)), golden.password));
});

test('dimensions, duplicate references and a four-byte attachment survive real archive writes and permanent recovery', async () => {
    const text = '![[assets/photo.bin|300]]\n![[assets/photo.bin|300]]\n';
    const f = fixture({ 'note.md': text, 'assets/photo.bin': Buffer.from([1,2,0,0]) }, { 'note.md': [
        {link:'assets/photo.bin',original:'![[assets/photo.bin|300]]',embed:true},
        {link:'assets/photo.bin',original:'![[assets/photo.bin|300]]',embed:true}
    ] });
    try {
        assert.equal(await f.manager.encryptFile(f.note, password), 1);
        assert(!f.files.has('assets/photo.bin'));
        assert.deepEqual(f.state.deleted, ['assets/photo.bin']);
        const opened = await f.manager.open(f.note, password);
        assert.equal(opened.document.text, text);
        assert.equal(opened.document.attachments.length, 1);
        assert.deepEqual(fs.readdirSync(f.directory), ['.obsidian']);
        await f.manager.permanentlyDecrypt(f.note, opened);
        assert.equal(f.files.get('note.md').data.toString(), text);
        assert.deepEqual(f.files.get('assets/photo.bin').data, Buffer.from([1,2,0,0]));
    } finally { f.close(); }
});

test('ordinary links, encoded paths, same basenames and nested source directories use native link identities', async () => {
    const text = '[a](../a/photo%20one.bin) ![[b/photo one.bin|alias]]';
    const f = fixture({ 'nested/note.md': text, 'a/photo one.bin':'first', 'b/photo one.bin':'second' }, { 'nested/note.md': [
        {link:'../a/photo%20one.bin',original:'[a](../a/photo%20one.bin)',embed:false},
        {link:'b/photo one.bin',original:'![[b/photo one.bin|alias]]',embed:true}
    ] });
    try {
        const note=f.files.get('nested/note.md').file;
        assert.equal(await f.manager.encryptFile(note,password),2);
        const opened=await f.manager.open(note,password);
        assert.equal(opened.document.text,text);
        await f.manager.permanentlyDecrypt(note,opened);
        assert.equal(f.files.get('a/photo one.bin').data.toString(),'first');
        assert.equal(f.files.get('b/photo one.bin').data.toString(),'second');
    } finally { f.close(); }
});

test('shared attachments, missing local attachments and embedded notes stop before writes', async () => {
    const cases = [
        fixture({'note.md':'![[shared.bin]]','other.md':'[shared](shared.bin)','shared.bin':'secret'}, {
            'note.md':[{link:'shared.bin',original:'![[shared.bin]]',embed:true}],
            'other.md':[{link:'shared.bin',original:'[shared](shared.bin)',embed:false}]
        }),
        fixture({'note.md':'![[missing.bin]]'}, {'note.md':[{link:'missing.bin',original:'![[missing.bin]]',embed:true}]}),
        fixture({'note.md':'![[other]]','other.md':'other note'}, {'note.md':[{link:'other.md',original:'![[other]]',embed:true}]})
    ];
    for (const f of cases) try {
        const before=f.files.get('note.md').data.toString();
        await assert.rejects(f.manager.encryptFile(f.note,password));
        assert.equal(f.files.get('note.md').data.toString(),before);
        assert.equal(f.state.deleted.length,0);
        assert.equal(f.manager.listRecovery().length,0);
    } finally { f.close(); }
});

test('Canvas file references prevent removing attachments used by a board', async () => {
    const f=attachmentFixture();
    try {
        f.files.set('board.canvas',{file:new TFile('board.canvas'),data:Buffer.from(JSON.stringify({nodes:[{type:'file',file:'assets/photo.bin'}]}))});
        await assert.rejects(f.manager.encryptFile(f.note,password),/Canvas/);
        assert(f.files.has('assets/photo.bin'));
        assert.equal(f.state.deleted.length,0);
    } finally { f.close(); }
});

test('stale metadata is refused even when an added link does not shift existing cached offsets', async () => {
    const f = attachmentFixture();
    try {
        f.files.get('note.md').data=Buffer.from('![[assets/photo.bin|300]]\n![[new.bin]]');
        f.note.stat.mtime++;
        await assert.rejects(f.manager.encryptFile(f.note,password), /索引/);
        assert(f.files.has('assets/photo.bin'));
    } finally { f.close(); }
});

test('failed note commit preserves plaintext originals and leaves a complete restart-readable encrypted recovery copy', async () => {
    const f = attachmentFixture();
    try {
        f.state.failProcess=true;
        await assert.rejects(f.manager.encryptFile(f.note,password), /commit failure/);
        assert.equal(f.files.get('note.md').data.toString(),'![[assets/photo.bin|300]]');
        assert.deepEqual(f.files.get('assets/photo.bin').data,Buffer.from([1,2,0,0]));
        const restarted=new api.FileManager(f.app,'.obsidian/plugins/encryptall');
        const backups=restarted.listRecovery();assert.equal(backups.length,1);
        const restored=await restarted.restoreRecovery(backups[0]);
        const opened=await restarted.open(restored,password);
        assert.deepEqual(Buffer.from(opened.document.attachments[0].data,'base64'),Buffer.from([1,2,0,0]));
        assert.equal(fs.statSync(path.join(restarted.recoveryDir,backups[0])).mode & 0o777,0o600);
    } finally { f.close(); }
});

test('attachment deletion failure leaves complete authenticated data and does not report a plaintext original as deleted', async () => {
    const f = attachmentFixture();
    try {
        f.state.failDelete=true;
        await assert.rejects(f.manager.encryptFile(f.note,password), /delete failure/);
        assert(f.files.has('assets/photo.bin'));
        const opened=await f.manager.open(f.note,password);
        assert.equal(opened.document.attachments.length,1);
        assert(opened.warnings.length);
        f.state.failDelete=false;
        await f.manager.cleanupPlaintext(f.note,opened);
        assert(!f.files.has('assets/photo.bin'));
    } finally { f.close(); }
});

test('changed attachments are never deleted after the note commit', async () => {
    const f = attachmentFixture();
    try {
        f.state.beforeProcess=async()=>{f.files.get('assets/photo.bin').data=Buffer.from('new external data');};
        await assert.rejects(f.manager.encryptFile(f.note,password), /附件已修改/);
        assert.equal(f.files.get('assets/photo.bin').data.toString(),'new external data');
        const opened=await f.manager.open(f.note,password);
        assert.deepEqual(Buffer.from(opened.document.attachments[0].data,'base64'),Buffer.from([1,2,0,0]));
    } finally { f.close(); }
});

test('restore write failures retain ciphertext and can be retried without losing any attachment', async () => {
    const f = attachmentFixture();
    try {
        await f.manager.encryptFile(f.note,password);
        const opened=await f.manager.open(f.note,password);
        f.state.failCreate=true;
        await assert.rejects(f.manager.permanentlyDecrypt(f.note,opened), /write failure/);
        assert.equal(f.files.get('note.md').data.toString(),opened.ciphertext);
        f.state.failCreate=false;
        f.state.failProcess=true;
        await assert.rejects(f.manager.permanentlyDecrypt(f.note,opened), /commit failure/);
        assert.equal(f.files.get('note.md').data.toString(),opened.ciphertext);
        assert.deepEqual(f.files.get('assets/photo.bin').data,Buffer.from([1,2,0,0]));
        f.state.failProcess=false;
        await f.manager.permanentlyDecrypt(f.note,opened);
        assert.equal(f.files.get('note.md').data.toString(),opened.document.text);
    } finally { f.close(); }
});

test('path conflicts are detected before any restore writes and never overwrite unrelated files', async () => {
    const f = attachmentFixture();
    try {
        await f.manager.encryptFile(f.note,password);
        const opened=await f.manager.open(f.note,password);
        f.files.set('assets/photo.bin',{file:new TFile('assets/photo.bin'),data:Buffer.from('unrelated')});
        const before=f.state.created.length;
        await assert.rejects(f.manager.permanentlyDecrypt(f.note,opened), /恢复路径已存在/);
        assert.equal(f.files.get('assets/photo.bin').data.toString(),'unrelated');
        assert.equal(f.files.get('note.md').data.toString(),opened.ciphertext);
        assert.equal(f.state.created.length,before);
    } finally { f.close(); }
});

test('one lock covers concurrent operations; encrypting ciphertext twice is refused', async () => {
    const f=attachmentFixture();
    try {
        const first=f.manager.encryptFile(f.note,password);
        await assert.rejects(f.manager.encryptFile(f.note,password),/正在处理/);
        await first;
        await assert.rejects(f.manager.encryptFile(f.note,password),/已经加密/);
    } finally { f.close(); }
});

test('editing or syncing during encryption is detected by the atomic note commit', async () => {
    const f=attachmentFixture();
    try {
        f.state.beforeProcess=async()=>{f.files.get('note.md').data=Buffer.from('latest user edit');};
        await assert.rejects(f.manager.encryptFile(f.note,password),/其他编辑或同步/);
        assert.equal(f.files.get('note.md').data.toString(),'latest user edit');
        assert(f.files.has('assets/photo.bin'));
    } finally { f.close(); }
});

test('in-memory saves remain encrypted and reject stale sessions without overwriting newer ciphertext', async () => {
    const f=fixture({'note.md':'old note'});
    try {
        await f.manager.encryptFile(f.note,password);
        const opened=await f.manager.open(f.note,password);
        const next=await f.manager.save(f.note,opened,'new text',password);
        assert(next.startsWith(api.V2_PREFIX));
        assert.equal((await f.manager.open(f.note,password)).document.text,'new text');
        await assert.rejects(f.manager.save(f.note,opened,'stale edit',password),/其他编辑或同步/);
        assert.equal(f.files.get('note.md').data.toString(),next);
        assert(f.manager.listRecovery().length>=3);
    } finally { f.close(); }
});

test('legacy recovery preserves the original ciphertext and restores all mappings independently of body link scanning', async () => {
    const encryptedPath='assets/'+golden.encryptedName;
    const f=fixture({'note.md':golden.ciphertext,[encryptedPath]:Buffer.from(golden.sha256,'base64')});
    try {
        const opened=await f.manager.open(f.note,golden.password);
        assert(opened.legacy);
        assert.equal(opened.document.attachments[0].data,golden.originalBase64);
        const destination=await f.manager.permanentlyDecrypt(f.note,opened);
        assert.notEqual(destination,'note.md');
        assert.equal(f.files.get('note.md').data.toString(),golden.ciphertext);
        assert(f.files.has(encryptedPath));
        const root=destination.slice(0,destination.indexOf('/'));
        assert.equal(f.files.get(root+'/assets/photo.bin').data.toString('base64'),golden.originalBase64);
        assert(f.files.get(destination).data.toString().includes(root+'/assets/photo.bin'));
    } finally { f.close(); }
});

test('legacy missing or damaged attachments are reported without sacrificing recoverable note text', async () => {
    const f=fixture({'note.md':golden.ciphertext});
    try {
        const opened=await f.manager.open(f.note,golden.password);
        assert.equal(opened.document.attachments.length,0);
        assert(opened.warnings.length>1);
        assert(opened.document.text.includes('hello legacy'));
        assert.equal(f.files.get('note.md').data.toString(),golden.ciphertext);
    } finally { f.close(); }
});

test('untrusted archive paths and mismatched attachment hashes fail before writes', async () => {
    const f=fixture({'note.md':'placeholder'});
    try {
        for (const p of ['../escape.bin','/outside.bin','.obsidian/config','x/../y.bin','x\\y.bin','note.md','assets/hash-mismatch.bin']) {
            const document={format:'encryptall',version:2,text:'x',attachments:[{path:p,data:'AQ==',sha256:'bad'}]};
            f.files.get('note.md').data=Buffer.from(await api.encrypt(JSON.stringify(document),password));
            await assert.rejects(f.manager.open(f.note,password));
        }
        assert.equal(f.state.created.length,0); assert.equal(f.state.deleted.length,0);
    } finally { f.close(); }
});

test('editing text after a link is allowed; reference target changes are detected', () => {
    assert.equal(api.referenceSyntax('![[image.png|300]] old'),api.referenceSyntax('![[image.png|300]] new'));
    assert.equal(api.referenceSyntax('[a](folder/a(b).pdf) old'),api.referenceSyntax('[a](folder/a(b).pdf) new'));
    assert.notEqual(api.referenceSyntax('![[a.png]]'),api.referenceSyntax('![[b.png]]'));
    assert.notEqual(api.referenceSyntax('`![[secret.png]]` ![[archived.png]]'),api.referenceSyntax('![[secret.png]] `![[archived.png]]`'));
});


test('last-moment attachment changes are quarantined and recoverable after a restart', async () => {
    const f=attachmentFixture();
    try {
        f.state.beforeRename=()=>{f.files.get('assets/photo.bin').data=Buffer.from('latest sync data');};
        await assert.rejects(f.manager.encryptFile(f.note,password), /隔离区/);
        assert(!f.files.has('assets/photo.bin'));
        const restarted=new api.FileManager(f.app,'.obsidian/plugins/encryptall');
        assert.equal(restarted.listPending().length,1);
        const destination=await restarted.recoverPending(restarted.listPending()[0]);
        assert.equal(f.files.get(destination).data.toString(),'latest sync data');
        assert.equal(restarted.listPending().length,0);
        assert.equal((await restarted.open(f.note,password)).document.attachments[0].data,'AQIAAA==');
    } finally { f.close(); }
});

test('new data at the original path after isolation is never deleted', async () => {
    const f=attachmentFixture();
    try {
        f.state.afterRename=()=>{f.files.set('assets/photo.bin',{file:new TFile('assets/photo.bin'),data:Buffer.from('new inode')});};
        await assert.rejects(f.manager.encryptFile(f.note,password), /出现了新文件/);
        assert.equal(f.files.get('assets/photo.bin').data.toString(),'new inode');
        assert.equal(f.manager.listPending().length,0);
    } finally { f.close(); }
});

test('frontmatter-only attachments are archived and frontmatter-only shared references block removal', async () => {
    const text='---\nattachment: "[[assets/photo.bin]]"\n---\n';
    const f=fixture({'note.md':text,'assets/photo.bin':'property attachment'});
    f.manager.captureMetadata(f.note,text,{frontmatterLinks:[{link:'assets/photo.bin',original:'[[assets/photo.bin]]',key:'attachment'}]});
    try {
        assert.equal(await f.manager.encryptFile(f.note,password),1);
        assert.equal((await f.manager.open(f.note,password)).document.attachments[0].path,'assets/photo.bin');
    } finally { f.close(); }
    const shared=attachmentFixture();
    try {
        const other=new TFile('other.md');
        shared.files.set(other.path,{file:other,data:Buffer.from(text)});
        shared.manager.captureMetadata(other,text,{frontmatterLinks:[{link:'assets/photo.bin',original:'[[assets/photo.bin]]',key:'attachment'}]});
        await assert.rejects(shared.manager.encryptFile(shared.note,password),/引用/);
        assert(shared.files.has('assets/photo.bin'));
    } finally { shared.close(); }
});

test('context edits that activate link-shaped code are saved only as encrypted drafts', async () => {
    const f=fixture({'note.md':'`![[secret.png]]`','secret.png':'private image'});
    try {
        await f.manager.encryptFile(f.note,password);
        const opened=await f.manager.open(f.note,password);
        assert.equal(opened.document.attachments.length,0);
        await assert.rejects(f.manager.save(f.note,opened,'![[secret.png]]',password),api.DraftSavedError);
        assert.equal(f.files.get('note.md').data.toString(),opened.ciphertext);
        const recovered=await f.manager.restoreRecovery(f.manager.listRecovery()[0]);
        const draft=await f.manager.open(recovered,password);
        assert.equal(draft.document.text,'![[secret.png]]');
        assert(draft.document.draft);
        assert(draft.warnings.some(w=>w.includes('附件列表可能不完整')));
        assert(f.files.has('secret.png'));
    } finally { f.close(); }
    for (const [before,after] of [
        ['<!-- ![[x.png]] -->','![[x.png]]'],
        ['    ![[x.png]]','![[x.png]]'],
        ['%% ![[x.png]] %%','![[x.png]]'],
        ['\\![[x.png]]','![[x.png]]']
    ]) assert.notEqual(api.referenceSyntax(before),api.referenceSyntax(after));
});


const tick = () => new Promise(resolve => setImmediate(resolve));
function memoryModal(manager, text='old text') {
    const opened={document:{format:'encryptall',version:2,text,attachments:[]},ciphertext:'ENCRYPTED:2:old',legacy:false,warnings:[]};
    const modal=new api.UnlockedModal({},new TFile('note.md'),manager,opened,password,600,()=>{});
    modal.open();
    return modal;
}

test('memory editor saves before closing, blocks new input while closing and clears plaintext/password', async () => {
    let release;
    const gate=new Promise(resolve=>{release=resolve;});
    let snapshot;
    const modal=memoryModal({save:async(file,opened,text)=>{snapshot=text;await gate;return 'ENCRYPTED:2:new';}});
    modal.editor.value='new draft';
    modal.close();
    assert(!modal.closed);
    assert(modal.editor.readOnly);
    release();
    await tick();
    assert.equal(snapshot,'new draft');
    assert(modal.closed);
    assert.equal(modal.editor.value,'');
    assert.equal(modal.password,'');
    assert.equal(modal.opened.document.text,'');
});

test('memory editor refuses to close when neither note nor recovery draft could be saved', async () => {
    const modal=memoryModal({save:async()=>{throw Error('disk full');}});
    modal.editor.value='precious draft';
    modal.close();
    await tick();
    assert(!modal.closed);
    assert.equal(modal.editor.value,'precious draft');
    assert(!modal.editor.readOnly);
    assert(notices.some(text=>text.includes('disk full')));
    modal.manager={save:async()=> 'ENCRYPTED:2:new'};
    modal.close();
    await tick();
    assert(modal.closed);
});

test('memory editor can lock after a conflict only when that exact draft has a durable recovery copy', async () => {
    const modal=memoryModal({save:async(file,opened,text)=>{throw new api.DraftSavedError('conflict; durable draft saved',text);}});
    modal.editor.value='latest conflict draft';
    modal.close();
    await tick();
    assert(modal.closed);
    assert.equal(modal.editor.value,'');
    assert(notices.some(text=>text.includes('durable draft saved')));
});

test('close waits for an in-flight save and then saves the newer draft before clearing it', async () => {
    let release;
    const gate=new Promise(resolve=>{release=resolve;});
    const saves=[];
    const modal=memoryModal({save:async(file,opened,text)=>{saves.push(text);if(saves.length===1)await gate;return 'ENCRYPTED:2:'+saves.length;}});
    modal.editor.value='first edit';
    const first=modal.flush();
    modal.editor.value='second edit';
    modal.close();
    release();
    await first;
    await tick();
    assert.deepEqual(saves,['first edit','second edit']);
    assert(modal.closed);
});
