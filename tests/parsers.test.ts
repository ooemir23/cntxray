import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractH2Sections, parseFrontmatter, parseJsonc } from '../src/core/parsers.js';

describe('parsers', () => {
  it('parses JSONC with comments, URLs in strings, and trailing commas', () => {
    const raw = `{
      // line comment
      "name": "my-plugin",
      "homepage": "https://example.com/foo//bar", /* inline block */
      "disabled": false,
    }`;
    const parsed = parseJsonc<{ name: string; homepage: string; disabled: boolean }>(raw);
    assert.deepEqual(parsed, {
      name: 'my-plugin',
      homepage: 'https://example.com/foo//bar',
      disabled: false,
    });
  });

  it('parses YAML frontmatter with folded multiline description and booleans', () => {
    const md = `---
name: android-cli
description: >-
  Guides Android CLI workflows
  for building and testing apps.
alwaysApply: false
globs: "**/*.kt"
---

# Body Heading
Hello world.`;
    const res = parseFrontmatter(md);
    assert.equal(res.data.name, 'android-cli');
    assert.equal(
      res.data.description,
      'Guides Android CLI workflows for building and testing apps.',
    );
    assert.equal(res.data.alwaysApply, false);
    assert.equal(res.data.globs, '**/*.kt');
    assert.ok(res.body.includes('# Body Heading'));
  });

  it('extracts H2 sections while ignoring ## inside fenced code blocks', () => {
    const md = `# Title

Intro line.

## First Section
\`\`\`markdown
## Not A Heading
\`\`\`
Text here.

## Second Section
More text.`;

    const { preamble, sections } = extractH2Sections(md);
    assert.ok(preamble.includes('# Title'));
    assert.equal(sections.length, 2);
    assert.equal(sections[0].heading, 'First Section');
    assert.ok(sections[0].body.includes('## Not A Heading'));
    assert.equal(sections[1].heading, 'Second Section');
  });
});
