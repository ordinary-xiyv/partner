type TokenIpWhitelistResult =
  | { valid: true; value: string }
  | { valid: false; line: number };

function isIPv4(value: string): boolean {
  const parts = value.split('.');
  return parts.length === 4 && parts.every((part) =>
    /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255,
  );
}

function ipBits(value: string): number {
  if (isIPv4(value)) return 32;
  if (!value.includes(':')) return 0;

  const halves = value.split('::');
  if (halves.length > 2) return 0;
  const groups = halves.flatMap((half) => half === '' ? [] : half.split(':'));
  let count = 0;
  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i];
    if (group.includes('.')) {
      // IPv6 可在地址末尾嵌入 IPv4，占两个 16 位段；不接受端口、方括号或 zone ID。
      if (i !== groups.length - 1 || !value.endsWith(group) || !isIPv4(group)) return 0;
      count += 2;
    } else {
      if (!/^[\da-fA-F]{1,4}$/.test(group)) return 0;
      count += 1;
    }
  }
  // 无压缩时必须有八段；:: 必须实际省略至少一段，且最多出现一次。
  return (halves.length === 2 ? count < 8 : count === 8) ? 128 : 0;
}

function isIPOrCIDR(value: string): boolean {
  const parts = value.split('/');
  if (parts.length > 2) return false;
  const bits = ipBits(parts[0]);
  if (!bits) return false;
  return parts.length === 1 || (/^\d+$/.test(parts[1]) && Number(parts[1]) <= bits);
}

/**
 * parseTokenIpWhitelist 按后端每行一条 IP/CIDR 的格式校验输入，并返回规范化文本或首个错误行号。
 * 编辑时传入 original；输入与历史值完全一致时原样保留，避免新校验阻止编辑其他字段或改变既有访问范围。
 * 新建或修改白名单时严格校验：移除空行和首尾空白，空值表示不限制来源，不转换逗号、注释或内部空格。
 */
export function parseTokenIpWhitelist(input?: string | null, original?: string | null): TokenIpWhitelistResult {
  if (typeof original === 'string' && input === original) {
    return { valid: true, value: original };
  }
  const lines = (input ?? '').split(/\r?\n/);
  const addresses: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const value = lines[i].trim();
    if (!value) continue;
    if (!isIPOrCIDR(value)) return { valid: false, line: i + 1 };
    addresses.push(value);
  }
  return { valid: true, value: addresses.join('\n') };
}
