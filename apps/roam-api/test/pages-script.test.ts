/**
 * 页面脚本的静态检查。
 *
 * 这一轮的教训：项目页被我改坏了三次，每次都是"整页白屏、控制台无报错"——
 * 一次是脚本语法错（少个右括号），一次是绑定了不存在的元素（漏了 dialog）。
 * 浏览器不会在截图里告诉你原因，人也不会逐个点。所以把它变成自动检查。
 *
 * 两条断言：
 *   1. 内联脚本能被 V8 解析（语法错立刻发现）；
 *   2. `el("x")` / `bind("x")` 引用的每个 id，都真的在 HTML 里存在。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { PROJECTS_HTML } from '../src/projects-page.ts';
import { BOARD_HTML } from '../src/board-page.ts';

const PAGES: Array<[string, string]> = [
  ['projects-ui', PROJECTS_HTML],
  ['board', BOARD_HTML],
];

function scriptOf(html: string): string {
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, '页面里应当有内联脚本');
  return match[1];
}

for (const [name, html] of PAGES) {
  test(`${name}：内联脚本语法可通过 V8 解析`, () => {
    const code = scriptOf(html);
    // 只做解析，不执行（执行需要 DOM）
    assert.doesNotThrow(() => new vm.Script(code, { filename: `${name}.inline.js` }), `${name} 的内联脚本有语法错误`);
  });

  test(`${name}：脚本引用的元素 id 都真实存在`, () => {
    const code = scriptOf(html);
    const ids = new Set<string>();
    // 两种写法都要抓：项目页用 el()/bind()，看板页直接用 document.getElementById()
    for (const match of code.matchAll(/\b(?:el|bind)\("([a-zA-Z0-9_-]+)"\)/g)) ids.add(match[1]);
    for (const match of code.matchAll(/getElementById\('([a-zA-Z0-9_-]+)'\)/g)) ids.add(match[1]);
    const missing = [...ids].filter((id) => !html.includes(`id="${id}"`));
    assert.deepEqual(missing, [], `${name} 里这些 id 被脚本引用但 HTML 中没有：${missing.join(', ')}`);
    assert.ok(ids.size > 5, `应当抓到不止几个 id（实际 ${ids.size}）`);
  });
}

test('项目页：配置与 preset 相关元素齐全', () => {
  for (const id of ['btn-config', 'btn-preset', 'dlg-config', 'cfg-instruction', 'cfg-skills', 'cfg-save', 'cfg-cancel']) {
    assert.ok(PROJECTS_HTML.includes(`id="${id}"`), `缺少 ${id}`);
  }
});
