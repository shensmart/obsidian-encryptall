import CryptoJS from 'crypto-js';
import { Buffer } from 'buffer';
import * as pako from 'pako';

export const PREFIX = 'ENCRYPTED:';
export const V2_PREFIX = 'ENCRYPTED:2:';
export const MAX_BYTES = 128 * 1024 * 1024;
const ITERATIONS = 600000;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export type LegacyHash = 'SHA256' | 'SHA1';

export function exactBuffer(bytes: Uint8Array): ArrayBuffer {
    return Uint8Array.from(bytes).buffer;
}

export function toBase64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

export function fromBase64(value: string): Uint8Array {
    if (typeof value !== 'string' || value.length > MAX_BYTES * 2 ||
        value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
        throw new Error('Invalid or oversized Base64 data');
    }
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw new Error('Invalid Base64 data');
    return Uint8Array.from(bytes);
}

function inflate(bytes: Uint8Array): Uint8Array {
    const inflater = new pako.Inflate();
    const chunks: Uint8Array[] = [];
    let size = 0;
    inflater.onData = (chunk: Uint8Array) => {
        size += chunk.length;
        if (size > MAX_BYTES) throw new Error('Decompressed data exceeds 128 MiB');
        chunks.push(chunk);
    };
    let status = -1;
    inflater.onEnd = code => { status = code; };
    inflater.push(bytes, true);
    if (status !== 0) throw new Error('Invalid compressed data');
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
    return result;
}

async function deriveKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
    if (!password) throw new Error('Password must not be empty');
    const material = await crypto.subtle.importKey('raw', exactBuffer(encoder.encode(password)), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
        { name: 'PBKDF2', hash: 'SHA-256', salt: exactBuffer(salt), iterations },
        material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
}

export async function encryptBinary(data: ArrayBuffer, password: string): Promise<ArrayBuffer> {
    if (data.byteLength > MAX_BYTES) throw new Error('Data exceeds 128 MiB');
    const header = {
        version: 2, kdf: 'PBKDF2-SHA256', iterations: ITERATIONS, codec: 'deflate',
        salt: toBase64(crypto.getRandomValues(new Uint8Array(16))),
        iv: toBase64(crypto.getRandomValues(new Uint8Array(12)))
    };
    const key = await deriveKey(password, fromBase64(header.salt), header.iterations);
    const ciphertext = await crypto.subtle.encrypt({
        name: 'AES-GCM', iv: exactBuffer(fromBase64(header.iv)), tagLength: 128,
        additionalData: exactBuffer(encoder.encode(JSON.stringify(header)))
    }, key, exactBuffer(pako.deflate(new Uint8Array(data))));
    return exactBuffer(encoder.encode(V2_PREFIX + JSON.stringify({ ...header, ciphertext: toBase64(new Uint8Array(ciphertext)) })));
}

async function decryptV2(content: string, password: string): Promise<ArrayBuffer> {
    if (content.length > MAX_BYTES * 2) throw new Error('Encrypted data is too large');
    const value = JSON.parse(content.slice(V2_PREFIX.length));
    if (!value || Object.keys(value).sort().join(',') !== 'ciphertext,codec,iterations,iv,kdf,salt,version' ||
        value.version !== 2 || value.kdf !== 'PBKDF2-SHA256' || value.codec !== 'deflate' ||
        !Number.isInteger(value.iterations) || value.iterations < ITERATIONS || value.iterations > 2000000) {
        throw new Error('Unsupported encryption format or parameters');
    }
    const salt = fromBase64(value.salt), iv = fromBase64(value.iv), ciphertext = fromBase64(value.ciphertext);
    if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 16) throw new Error('Invalid encryption header');
    const { version, kdf, iterations, codec } = value;
    const header = { version, kdf, iterations, codec, salt: value.salt, iv: value.iv };
    const key = await deriveKey(password, salt, iterations);
    let compressed: ArrayBuffer;
    try {
        compressed = await crypto.subtle.decrypt({
            name: 'AES-GCM', iv: exactBuffer(iv), tagLength: 128,
            additionalData: exactBuffer(encoder.encode(JSON.stringify(header)))
        }, key, exactBuffer(ciphertext));
    } catch {
        throw new Error('密码错误或密文已损坏，未写入任何解密数据');
    }
    return exactBuffer(inflate(new Uint8Array(compressed)));
}

// Old CBC files have no authentication. These readers are only used for recovery copies.
function wordBytes(value: CryptoJS.lib.WordArray): Uint8Array {
    const bytes = new Uint8Array(value.sigBytes);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (value.words[i >>> 2] >>> (24 - (i % 4) * 8)) & 255;
    return bytes;
}

export async function decryptBinary(data: ArrayBuffer, password: string, legacyHash: LegacyHash = 'SHA256'): Promise<ArrayBuffer> {
    const bytes = new Uint8Array(data);
    if (bytes.length > MAX_BYTES * 2) throw new Error('Encrypted data is too large');
    if (Buffer.from(bytes.subarray(0, V2_PREFIX.length)).toString() === V2_PREFIX) {
        return decryptV2(decoder.decode(bytes), password);
    }
    if (bytes.length < 48 || (bytes.length - 32) % 16 !== 0) throw new Error('Invalid legacy attachment length');
    const salt = CryptoJS.lib.WordArray.create(bytes.subarray(0, 16));
    const iv = CryptoJS.lib.WordArray.create(bytes.subarray(16, 32));
    const key = CryptoJS.PBKDF2(password, salt, {
        keySize: 8, iterations: 1000, hasher: legacyHash === 'SHA1' ? CryptoJS.algo.SHA1 : CryptoJS.algo.SHA256
    });
    const result = CryptoJS.AES.decrypt(CryptoJS.lib.CipherParams.create({
        ciphertext: CryptoJS.lib.WordArray.create(bytes.subarray(32))
    }), key, { iv, mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.NoPadding });
    const plain = wordBytes(result);
    const padding = plain[plain.length - 1];
    if (padding < 1 || padding > 16 || !plain.subarray(plain.length - padding).every(b => b === padding)) {
        throw new Error('旧附件密码、哈希选项错误或文件已损坏；原密文已保留');
    }
    return exactBuffer(plain.subarray(0, plain.length - padding));
}

export async function encrypt(content: string, password: string): Promise<string> {
    return decoder.decode(await encryptBinary(exactBuffer(encoder.encode(content)), password));
}

export async function decrypt(content: string, password: string): Promise<string> {
    if (!content.startsWith(PREFIX)) throw new Error('File is not encrypted');
    if (content.startsWith(V2_PREFIX)) return decoder.decode(await decryptV2(content, password));
    if (content.length > MAX_BYTES * 2) throw new Error('Encrypted data is too large');
    // Refuse unknown future formats instead of interpreting them as legacy Base64.
    const raw = content.slice(PREFIX.length).split(/\r?\n\r?\nATTACHMENTS: /)[0].trim();
    const encoded = fromBase64(raw);
    if (Buffer.from(encoded.subarray(0, 8)).toString() !== 'Salted__') throw new Error('Unsupported encrypted format');
    const result = CryptoJS.AES.decrypt(raw, password, { mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7 });
    if (result.sigBytes <= 0) throw new Error('密码错误或旧密文已损坏');
    try {
        return decoder.decode(inflate(fromBase64(result.toString(CryptoJS.enc.Latin1))));
    } catch {
        throw new Error('密码错误或旧密文已损坏');
    }
}

export async function sha256(data: ArrayBuffer): Promise<string> {
    return Buffer.from(await crypto.subtle.digest('SHA-256', data)).toString('hex');
}
