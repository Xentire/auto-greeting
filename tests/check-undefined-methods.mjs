// 静态检查：对象字面量里的方法被当成普通函数“裸调用”（漏写 this.），运行时才会抛
// "xxx is not defined"。node --check 只查语法、浏览器用例覆盖不到自动化主流程，
// 这类错误能一路溜到线上（v0.4.0 的 waitForListOnlyOutcome 就是这样漏出去的）。
//
// 判定方式：先收集「缩进 4 空格的方法定义」，再逐行找前面不是 . 或标识符字符的同名调用；
// 任何位置出现过 function/const/let/var 声明的名字视为本地变量，不报。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// 默认查主脚本；传参可以指向任意文件（用于自测这个检查本身）
const scriptPath = process.argv[2] ? path.resolve(process.argv[2]) : path.join(here, '..', 'zhipin-auto-greeting.user.js');
const source = fs.readFileSync(scriptPath, 'utf8');
const lines = source.split('\n');

// 顶层对象（缩进 4）里的方法名 -> 定义行号
const memberNames = new Map();
lines.forEach((line, index) => {
  const match = /^ {4}(?:async\s+|get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(line);
  if (match) memberNames.set(match[1], index + 1);
});

// 任意作用域里被声明过的名字（函数、变量、形参）
const declared = new Set();
for (const match of source.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)) declared.add(match[1]);
for (const match of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) declared.add(match[1]);
for (const match of source.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)/g)) declared.add(match[1]);
// 形参：function(a, b) 和 (a, b) => 两种写法
for (const match of source.matchAll(/(?:function\s*[\w$]*|\))\s*\(([^()]*)\)\s*(?:=>|\{)/g)) {
  for (const part of match[1].split(',')) {
    const name = part.trim().split(/[=:]/)[0].trim();
    if (/^[A-Za-z_$][\w$]*$/.test(name)) declared.add(name);
  }
}

// 语言关键字和全局对象不作为方法名检查
const reserved = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'function', 'do', 'else',
  'new', 'await', 'delete', 'void', 'in', 'of', 'yield',
  'String', 'Number', 'Boolean', 'Object', 'Array', 'JSON', 'Math', 'Promise', 'Date',
  'Set', 'Map', 'WeakMap', 'Error', 'RegExp', 'Symbol', 'BigInt', 'Intl', 'Number',
  // 全局函数：缩进 4 的 setTimeout(...) 会被误当成对象方法定义
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'requestAnimationFrame',
  'cancelAnimationFrame', 'queueMicrotask', 'fetch', 'alert', 'confirm', 'prompt',
]);

const issues = [];
lines.forEach((line, index) => {
  if (/^\s*\/\//.test(line)) return;
  const trimmed = line.trim();
  // 方法定义本身：以 ') {' 结尾（缩进不定，对象可能嵌套在函数里）
  const isDefinition = /^\s*(?:async\s+|get\s+|set\s+)?[A-Za-z_$][\w$]*\s*\([^()]*\)\s*\{\s*$/.test(line);
  if (isDefinition) return;

  // CSS 里的伪类（label:has(...)）不算函数调用
  for (const match of line.matchAll(/(?<![.\w$:])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = match[1];
    if (reserved.has(name) || declared.has(name) || !memberNames.has(name)) continue;
    issues.push({
      line: index + 1,
      name,
      definedAt: memberNames.get(name),
      text: trimmed.slice(0, 100),
    });
  }
});

if (!issues.length) {
  console.log(`[PASS] 没有把对象方法当函数裸调用（检查了 ${memberNames.size} 个方法名）`);
  process.exit(0);
}

console.log('[FAIL] 以下位置漏了 this.（或所属对象名），运行时会抛 "is not defined"：');
issues.forEach((issue) => {
  console.log(`  line ${issue.line}: ${issue.name}(...)  <- 定义在 line ${issue.definedAt}`);
  console.log(`    ${issue.text}`);
});
process.exit(1);
