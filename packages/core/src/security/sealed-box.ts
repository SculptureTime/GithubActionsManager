import sodium from 'libsodium-wrappers'

// 匹配常见的 GitHub Token、Bearer 凭证、URL 临时签名参数与敏感键值对
const TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,255}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,512}\b/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{12,512}\b/gi,
  /([?&](?:sig|se|sp|sv|sr|st|skoid|sktid|skt|ske|skv|X-Amz-Signature|X-Amz-Credential|access_token|token)=)[^&\s"'<>]+/gi,
  /((?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?)[^\s"'`,;]{6,}/gi,
]

const SENSITIVE_KEY_NAME = /(?:secret|token|password|passwd|private[_-]?key|api[_-]?key|credential)/i

/**
 * 使用 GitHub 仓库公钥执行 LibSodium Sealed Box 加密并返回 Base64 密文。
 */
export async function encryptGitHubSecret(publicKeyBase64: string, secretValue: string): Promise<string> {
  if (!publicKeyBase64 || publicKeyBase64.trim().length === 0) {
    throw new Error('GitHub public key must not be empty')
  }
  if (secretValue.length === 0) {
    throw new Error('Secret value must not be empty')
  }
  await sodium.ready
  const keyBytes = sodium.from_base64(publicKeyBase64.trim(), sodium.base64_variants.ORIGINAL)
  const messageBytes = sodium.from_string(secretValue)
  const encryptedBytes = sodium.crypto_box_seal(messageBytes, keyBytes)
  return sodium.to_base64(encryptedBytes, sodium.base64_variants.ORIGINAL)
}

/**
 * 对日志、错误堆栈与重定向地址执行敏感凭证脱敏。
 */
export function redactSensitiveText(input: string): string {
  if (!input) {
    return input
  }
  let sanitized = input
  for (const pattern of TOKEN_PATTERNS) {
    sanitized = sanitized.replace(pattern, (_match, prefix?: string) => {
      if (typeof prefix === 'string' && prefix.length > 0) {
        return `${prefix}[REDACTED]`
      }
      return '[REDACTED]'
    })
  }
  return sanitized
}

/**
 * 判断运行模板或普通配置字段名称是否疑似敏感密钥名称。
 */
export function isSensitiveFieldName(fieldName: string): boolean {
  return SENSITIVE_KEY_NAME.test(fieldName.trim())
}
