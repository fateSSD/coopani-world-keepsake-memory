export interface PrivacyCheckResult {
  blocked: boolean;
  ruleId: string;
  ruleLabel: string;
  redactedPreview: string;
}

interface PrivacyRule {
  id: string;
  label: string;
  pattern: RegExp;
}

/**
 * 13 条隐私禁写红线：拦截密钥、私钥、口令、证件、验证码与凭证连接串，防止写入记忆库或反泄密至审核日志。
 */
export const PRIVACY_RULES: readonly PrivacyRule[] = [
  {
    id: 'P01_PEM_PRIVATE_KEY',
    label: 'PEM 私钥块',
    // 覆盖完整 PEM 块，以及含头信息（Proc-Type/DEK-Info）或任意截断长度的 PEM 正文
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*)/i,
  },
  { id: 'P02_OPENAI_SK_KEY', label: 'OpenAI / Anthropic 等 sk- API Key', pattern: /\bsk-(?:(?:proj|ant)-)?[A-Za-z0-9_-]{16,}/ },
  { id: 'P03_GOOGLE_AI_KEY', label: 'Google / Gemini API Key', pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { id: 'P04_GITHUB_TOKEN', label: 'GitHub PAT / OAuth 令牌', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { id: 'P05_NPM_TOKEN', label: 'npm 发布令牌', pattern: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { id: 'P06_AWS_ACCESS_KEY', label: 'AWS Access Key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'P07_JWT_OR_BEARER', label: 'Bearer 凭证或 JWT 令牌', pattern: /(?:Bearer\s+[A-Za-z0-9._-]{16,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b)/i },
  {
    id: 'P08_PASSWORD_ASSIGN',
    label: '明文密码或口令赋值',
    // 匹配至行尾/逗号/分号前（或闭合引号），防止带空格口令泄露后半段
    pattern: /(?:password|passwd|pwd|passphrase|secret_key|api_key|access_token)\s*[:=]\s*(?:'[^'\r\n]{4,}'|"[^"\r\n]{4,}"|[^\r\n,;]{6,})/i,
  },
  { id: 'P09_URI_CREDENTIALS', label: '带账号密码的数据库连接串或代理 URL', pattern: /[a-z][a-z0-9+.-]*:\/\/[^:\s/]+:[^@\s/]+@[^\s/]+/i },
  { id: 'P10_CN_ID_CARD', label: '18 位居民身份证号', pattern: /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/ },
  { id: 'P11_BANK_CARD', label: '带语境的银行卡号', pattern: /(?:银行卡|卡号|card\s*no|debit|credit)[^\d\n]{0,10}(?:\d[ -]?){15,19}\b/i },
  { id: 'P12_OTP_VERIFICATION', label: '一次性短信验证码 / 动态口令', pattern: /(?:验证码|校验码|动态码|otp|pin码)[^\d\n]{0,10}\d{4,8}\b/i },
  {
    id: 'P13_DOTENV_SECRET',
    label: '环境变量密钥配置段',
    pattern: /(?:OPENAI_API_KEY|GEMINI_API_KEY|NPM_TOKEN|GITHUB_TOKEN|DATABASE_URL|AUTH_SECRET)\s*=\s*(?:'[^'\r\n]{4,}'|"[^"\r\n]{4,}"|[^\r\n,;]{6,})/,
  },
];

export function redactSensitiveText(text: string): string {
  let out = String(text ?? '').replace(/\[(?:console|控制台)\|PIN:[^\]]*\]/gi, '[console]');
  for (const r of PRIVACY_RULES) {
    const flags = r.pattern.flags.includes('g') ? r.pattern.flags : `${r.pattern.flags}g`;
    const replacement = r.id === 'P01_PEM_PRIVATE_KEY' ? '[REDACTED_PEM_KEY]' : '[REDACTED]';
    out = out.replace(new RegExp(r.pattern.source, flags), replacement);
  }
  const clipped = out.slice(0, 140);
  // 二次安全校验：截断或脱敏后若仍残余任何隐私特征或疑似 Base64 密钥块，全量兜底脱敏
  for (const r of PRIVACY_RULES) {
    if (r.pattern.test(clipped)) {
      return '[REDACTED]';
    }
  }
  if (/(?:MII|MC4|MHc|LS0t)[A-Za-z0-9+/=]{20,}/.test(clipped)) {
    return '[REDACTED_PEM_KEY]';
  }
  return clipped;
}

export function checkPrivacyGuard(text: string): PrivacyCheckResult {
  const raw = String(text ?? '');
  for (const r of PRIVACY_RULES) {
    if (r.pattern.test(raw)) {
      return {
        blocked: true,
        ruleId: r.id,
        ruleLabel: r.label,
        redactedPreview: redactSensitiveText(raw),
      };
    }
  }
  return {
    blocked: false,
    ruleId: '',
    ruleLabel: '',
    redactedPreview: '',
  };
}
