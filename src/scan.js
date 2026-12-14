'use strict';

// 把用户给的“范围”展开成文件列表：
//   - 目录（默认递归子目录）
//   - 单个音频文件
//   - .txt / .m3u / .m3u8 列表（每行一个路径，# 开头为注释，相对路径按列表文件所在目录解析）
// 自动去重、跳过隐藏/系统目录。

const fs = require('node:fs');
const path = require('node:path');
const { AUDIO_EXTS, extOf } = require('./tags');

const LIST_EXTS = new Set(['.txt', '.m3u', '.m3u8', '.lst', '.list']);
const IGNORED_DIRS = new Set([
  '$recycle.bin', 'system volume information', '.git', '.svn', 'node_modules',
  'data', '.cache', '__pycache__'
]);

function shouldSkipDir(name) {
  const lower = name.toLowerCase();
  return IGNORED_DIRS.has(lower) || name.startsWith('.');
}

function walkDirectory(dir, out, options) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!options.recursive) continue;
      if (shouldSkipDir(entry.name)) continue;
      walkDirectory(full, out, options);
    } else if (entry.isFile()) {
      if (AUDIO_EXTS.has(extOf(full))) out.push(full);
    }
  }
}

function parseListFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  const baseDir = path.dirname(path.resolve(file));
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^"|"$/g, '');
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    // m3u 的扩展信息行（#EXTINF）已被上面过滤。
    out.push(path.isAbsolute(line) ? line : path.resolve(baseDir, line));
  }
  return out;
}

/**
 * @param {string[]} inputs 目录 / 文件 / 列表文件
 * @param {{recursive?: boolean, limit?: number, include?: RegExp|null, exclude?: RegExp|null}} options
 * @returns {{files: string[], warnings: string[]}}
 */
function expandInputs(inputs, options = {}) {
  const settings = {
    recursive: options.recursive !== false,
    include: options.include || null,
    exclude: options.exclude || null
  };
  const warnings = [];
  const collected = [];

  const queue = [...inputs];
  const visitedLists = new Set();
  while (queue.length) {
    const input = queue.shift();
    if (!input) continue;
    const resolved = path.resolve(String(input).trim());
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch {
      warnings.push(`路径不存在：${resolved}`);
      continue;
    }
    if (stat.isDirectory()) {
      walkDirectory(resolved, collected, settings);
    } else if (stat.isFile()) {
      const ext = extOf(resolved);
      if (LIST_EXTS.has(ext)) {
        if (!visitedLists.has(resolved.toLowerCase())) {
          visitedLists.add(resolved.toLowerCase());
          try {
            queue.push(...parseListFile(resolved));
          } catch (error) {
            warnings.push(`读取列表失败：${resolved}（${error.message}）`);
          }
        }
      } else if (AUDIO_EXTS.has(ext)) {
        collected.push(resolved);
      } else {
        warnings.push(`不是音频/列表文件：${resolved}`);
      }
    }
  }

  const seen = new Set();
  let files = [];
  for (const file of collected) {
    const key = file.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (settings.include && !settings.include.test(file)) continue;
    if (settings.exclude && settings.exclude.test(file)) continue;
    files.push(file);
  }
  files.sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'));
  if (options.limit && files.length > options.limit) {
    warnings.push(`已按 --limit 截断到前 ${options.limit} 首（共 ${files.length} 首）`);
    files = files.slice(0, options.limit);
  }
  return { files, warnings };
}

module.exports = { expandInputs, parseListFile };
