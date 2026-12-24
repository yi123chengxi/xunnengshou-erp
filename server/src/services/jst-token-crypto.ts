import crypto from 'crypto';

const VERSION = 'v1';
const AAD = Buffer.from('factory-erp:jst-token:v1', 'utf8');
const IV_BYTES = 12;

function decodeKey(rawValue: string): Buffer {
  const raw = String(rawValue || '').trim();
  if (!raw) {
    throw Object.assign(
      new Error('未配置 JST_TOKEN_ENCRYPTION_KEY，拒绝保存或读取聚水潭授权令牌'),
      { status: 503 },
    );
  }

  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    key = Buffer.from(raw, 'hex');
  } else {
    key = Buffer.from(raw, 'base64');
  }

  if (key.length !== 32) {
    throw Object.assign(
      new Error('JST_TOKEN_ENCRYPTION_KEY 必须是 32 字节密钥（64 位十六进制或 Base64）'),
      { status: 503 },
    );
  }
  return key;
}

function encryptionKey(): Buffer {
  return decodeKey(String(process.env.JST_TOKEN_ENCRYPTION_KEY || ''));
}

export function isJstTokenEncryptionConfigured(): boolean {
  try {
    decodeKey(String(process.env.JST_TOKEN_ENCRYPTION_KEY || ''));
    return true;
  } catch {
    return false;
  }
}

/**
 * AES-256-GCM 加密。密文格式：v1.<iv>.<tag>.<ciphertext>（各段为 base64url）。
 * 令牌为空时仍生成密文，避免数据库中出现可被误判的明文空值。
 */
export function encryptJstSecret(plainText: string): string {
  const key = encryptionKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const encrypted = Buffer.concat([
    cipher.update(String(plainText == null ? '' : plainText), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.');
}

export function decryptJstSecret(cipherText: string): string {
  const raw = String(cipherText || '');
  const parts = raw.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw Object.assign(new Error('聚水潭授权令牌密文格式无效'), { status: 500 });
  }

  try {
    const key = encryptionKey();
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const encrypted = Buffer.from(parts[3], 'base64url');
    if (iv.length !== IV_BYTES || tag.length !== 16) throw new Error('invalid cipher metadata');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch (err: any) {
    if (err?.status) throw err;
    throw Object.assign(new Error('聚水潭授权令牌无法解密，请检查密钥或重新授权'), { status: 500 });
  }
}
