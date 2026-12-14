import { parse } from 'yaml';

const BASE_COMMAND = 'npm install -g textlint';

// textlint の短縮名をパッケージ名に戻す。
// 例: preset-ja-technical-writing -> textlint-rule-preset-ja-technical-writing、
//     @scope/foo -> @scope/textlint-rule-foo
function toPackageName(name: string, prefix: string): string {
  if (name.startsWith('@')) {
    const [scope, rest] = name.split('/', 2);
    if (!rest) return `${scope}/${prefix.slice(0, -1)}`;
    return rest.startsWith(prefix) ? name : `${scope}/${prefix}${rest}`;
  }
  return name.startsWith(prefix) ? name : `${prefix}${name}`;
}

function keysOf(value: unknown): string[] {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
}

/**
 * .textlintrc の内容から、textlint とそのルールをまとめて入れる npm コマンドを作る。
 * 読めない設定（.textlintrc.js など）では textlint 本体だけのコマンドを返す。
 */
export function buildTextlintInstallCommand(configText: string | null): string {
  if (configText === null) return BASE_COMMAND;
  let config: unknown;
  try {
    config = parse(configText);
  } catch {
    return BASE_COMMAND;
  }
  if (!config || typeof config !== 'object') return BASE_COMMAND;
  const { rules, filters } = config as { rules?: unknown; filters?: unknown };
  const packages = [
    ...keysOf(rules).map((name) => toPackageName(name, 'textlint-rule-')),
    ...keysOf(filters).map((name) => toPackageName(name, 'textlint-filter-rule-')),
  ];
  return [BASE_COMMAND, ...packages].join(' ');
}
