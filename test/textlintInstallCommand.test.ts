import { describe, expect, it } from 'vitest';
import { buildTextlintInstallCommand } from '../src/core/textlintInstallCommand';

describe('buildTextlintInstallCommand', () => {
  it('lists the rule and filter packages named in a JSON config', () => {
    const config = JSON.stringify({
      rules: {
        'preset-ja-technical-writing': true,
        'textlint-rule-no-doubled-joshi': true,
        '@textlint-rule/no-unmatched-pair': true,
        '@scope/textlint-rule-foo': true,
      },
      filters: { comments: true },
    });
    expect(buildTextlintInstallCommand(config)).toBe(
      'npm install -g textlint textlint-rule-preset-ja-technical-writing'
        + ' textlint-rule-no-doubled-joshi @textlint-rule/textlint-rule-no-unmatched-pair'
        + ' @scope/textlint-rule-foo textlint-filter-rule-comments',
    );
  });

  it('reads a YAML config', () => {
    expect(buildTextlintInstallCommand('rules:\n  preset-ja-spacing: true\n')).toBe(
      'npm install -g textlint textlint-rule-preset-ja-spacing',
    );
  });

  it('falls back to textlint alone when the config cannot be read', () => {
    expect(buildTextlintInstallCommand(null)).toBe('npm install -g textlint');
    expect(buildTextlintInstallCommand('module.exports = { rules: {} };')).toBe('npm install -g textlint');
  });
});
