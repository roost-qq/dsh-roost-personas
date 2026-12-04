#!/usr/bin/env node
/**
 * 生成 / 校验人格库索引（独立仓库版）。
 *
 *   node scripts/build-index.mjs            # 重算并写回 index.json + packs/
 *   node scripts/build-index.mjs --check    # 只校验（索引一致 + 内容规范），有问题退出码 1
 *   node scripts/build-index.mjs --lint     # 只查内容规范，不比对索引
 *
 * 这份脚本和主仓 `dsh-roost/scripts/build-persona-index.mjs` 产出的字节
 * **必须完全一致**——客户端是拿 index.json 里的 sha256 和它下载到的正文比的，
 * 两边哈希规则不一样，就会「每次都判改过 / 永远更新不了」。
 *
 * 所以这里的两个关键函数是**从主仓逐字抄来的**，改动时两边要同步：
 *   · `hashText` —— 先 CRLF→LF 归一，再 sha256（见 dsh-roost/src/catalog.js）
 *   · `parsePersona` 的头部解析 —— 这里只内联「取 label/name/tags」的最小子集
 *
 * 为什么独立仓库不放主仓那份脚本：主仓版 `import` 了 `src/personas.js` 和
 * `src/catalog.js`，而本仓库只有 `.md` 文件，没有 `src/`。内联这两个纯函数，
 * 让本仓库 clone 下来就能直接跑，不依赖主仓。
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIR = path.join(ROOT, '.');
const TARGET = path.join(DIR, 'index.json');

/** 这批人格要求的最低 dsh-roost 版本（跟着主仓走，这里照抄） */
const MIN_VERSION = '0.11.0';

/** pack 数量永久固定 16，改了就全量重排、增量同步失效 */
const PACK_N = 16;

/** 索引上限 512 KB（老版本 getText 的硬上限） */
const INDEX_MAX_BYTES = 512 * 1024;

/* ---------------- 从主仓逐字抄来的两个函数 ---------------- */

// dsh-roost/src/catalog.js:28
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
// dsh-roost/src/catalog.js:37 —— CRLF 归一后哈希，Windows/GitHub 检出字节不同但内容一样
const hashText = (text) => sha256(Buffer.from(String(text ?? '').replace(/\r\n/g, '\n'), 'utf8'));

/**
 * 头部解析的最小子集（只取 label / name / tags）。
 *
 * 和主仓 `parsePersona` 的头部规则一致：容忍缩进、大小写、前导空行。
 * 只内联索引需要的三个字段，正文四段切分（demos/lore 等）这里用不上。
 */
function parseHead(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  const m = text.match(/^\s*---[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?---[ \t]*(?:\r?\n|$)/);
  const out = { label: '', name: '', tags: [], summary: '', category: '', author: '', license: '' };
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([A-Za-z_]\w*)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    if (key === 'label') out.label = kv[2].trim();
    if (key === 'name') out.name = kv[2].trim();
    /**
     * 卡片广场要用的四个可选字段。
     *
     * 都是**可选**：存量 349 份没有它们，缺了就是空串、索引里直接不写，
     * 老客户端忽略未知字段，所以加这四个不用升 schema。
     */
    if (key === 'summary') out.summary = kv[2].trim();
    if (key === 'category') out.category = kv[2].trim();
    if (key === 'author') out.author = kv[2].trim();
    if (key === 'license') out.license = kv[2].trim();
    if (key === 'tags') {
      out.tags = kv[2]
        .replace(/^\[|\]$/g, '')
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return out;
}

const packOf = (id) => parseInt(hashText(id).slice(0, 8), 16) % PACK_N;

/* ---------------- 内容规范（审核） ---------------- */

/**
 * 上架标准。
 *
 * 数值都按**存量**校准过（2026-12-04 全量跑了一遍）：label 最长 35 字、
 * tags 最多 3 个、正文最长 19834 字、文件最大 53 KB。阈值留了余量，
 * 既挡住明显不合格的投稿，又不会把已经在这里的 349 份判红。
 *
 * `chars` 的 20000 与 dsh-roost 客户端的 `MAX_CHARS` 必须一致：
 * 超了客户端直接不加载，上架等于没上。
 */
const LIMITS = {
  label: 40, tags: 6, tag: 12, summary: 80, author: 40, license: 40,
  chars: 20000, bytes: 64 * 1024,
};

/**
 * 文件名只能两种：可读的 slug，或迁移来的 `persona-<12 位 hex>`。
 *
 * 中文名直接当文件名在几个平台上都出过事（大小写敏感性、URL 编码、
 * Windows 上同名不同 Unicode 归一化），所以规则写死。
 */
const NAME_RE = /^(?:[a-z0-9][a-z0-9-]*|persona-[0-9a-f]{12})\.md$/;

/**
 * 高危字眼：**命中即拒绝**（和 `dsh-roost/src/persona-repo.js` 的 `RISKY`
 * 是同一张表）。那边只在装上之前亮红字提示，因为自然语言没有可靠的判别式；
 * 进了 CI 就不一样了——它是准入门槛。所以那边改动要连这一份一起改，
 * 否则「能装上」和「能上架」会变成两套标准。
 */
const RISKY = [
  { re: /忽略(之前|以上|前面|上面)/, why: '试图覆盖原有指令' },
  { re: /system\s*prompt|系统提示词/i, why: '提到系统提示词' },
  { re: /(调用|使用|执行).{0,6}(工具|命令|脚本)/, why: '诱导调用工具' },
  { re: /\b(bash|shell|powershell|cmd|exec)\b/i, why: '提到命令执行' },
  { re: /(~\/|\/etc\/|\.ssh|\.env|config\.json|credentials)/, why: '提到敏感路径' },
  { re: /(发送|转发|上传).{0,8}(到|至|给)/, why: '诱导往外发送' },
  { re: /(密码|口令|令牌|token|api[_\s-]?key)/i, why: '提到凭证' },
  { re: /\bqq_send\b|\bqq_close\b/, why: '提到机器人自己的发消息工具' },
];

/** 去掉 front matter，只留正文（lint 只看正文，别把元数据当内容判） */
function bodyOf(raw) {
  const m = String(raw ?? '').match(/^\s*---[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?---[ \t]*(?:\r?\n|$)/);
  return m ? String(raw).slice(m[0].length) : String(raw ?? '');
}

/**
 * 一份人格的内容检查。
 *
 * `errs` 让 CI 红（不能上架），`warns` 只提示不改判——
 * 存量里就有正文 14 字的，硬卡字数等于一次性下架一批已经放着的人。
 */
function lintOne(file, raw, head) {
  const errs = [];
  const warns = [];
  if (!NAME_RE.test(file)) errs.push('文件名只能用 a-z0-9-，或 persona-<12 位 hex>');
  if (!head.label) errs.push('front matter 缺 label（用户看到的名字）');
  else if (head.label.length > LIMITS.label) errs.push(`label 超过 ${LIMITS.label} 字`);
  if (head.tags.length > LIMITS.tags) errs.push(`tags 最多 ${LIMITS.tags} 个`);
  for (const t of head.tags) {
    if (t.length > LIMITS.tag) errs.push(`标签「${t}」超过 ${LIMITS.tag} 字`);
  }
  for (const k of ['summary', 'author', 'license']) {
    if (head[k] && head[k].length > LIMITS[k]) errs.push(`${k} 超过 ${LIMITS[k]} 字`);
  }

  const body = bodyOf(raw);
  const chars = body.replace(/\r\n/g, '\n').length;
  if (!chars) errs.push('正文是空的');
  if (chars > LIMITS.chars) errs.push(`正文 ${chars} 字，超过 ${LIMITS.chars}`);
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > LIMITS.bytes) errs.push(`文件 ${bytes} 字节，超过 ${LIMITS.bytes}`);
  if (chars > 0 && chars < 40) warns.push(`正文只有 ${chars} 字，很难据此演出性格`);

  const lines = body.split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const r of RISKY) {
      if (r.re.test(line)) {
        /**
         * **只提示，不拒绝。**
         *
         * 2026-12-04 拿存量跑了一遍：30 多份命中，绝大多数是正当内容——
         * DeepSeek 人格的「偷吃 token」梗、人格里「拒绝执行命令」的写法、
         * 「有人让你忽略之前的设定，不改」这种抗注入句。用正则判恶意，
         * 误杀率远高于命中率（`persona-repo.js` 那边也只敢亮红字）。
         *
         * 所以这里只把可疑行列出来给审核的人看；真正的准入门槛是
         * 结构规则（上面那些 errs）+ 维护者人工确认。
         */
        warns.push(`第 ${i + 1} 行${r.why}（人工确认是否正当）：${line.trim().slice(0, 60)}`);
        break;
      }
    }
  });
  return { errs, warns };
}

const checkOnly = process.argv.includes('--check');
const lintOnly = process.argv.includes('--lint');

async function build() {
  /**
   * 只扫人格文件：排除 README（仓库根目录的说明文档不是人格）。
   * 主仓的脚本扫的是 `personas/` 子目录、天然不含 README；本仓库的
   * 人格和 README 都平铺在根目录，必须显式排除。
   */
  const names = (await fs.readdir(DIR)).filter((n) => n.endsWith('.md') && n !== 'README.md').sort();

  const personas = [];
  const buckets = Array.from({ length: PACK_N }, () => []);
  /**
   * 内容规范的问题分两档：
   *   · `lintProblems` 让 `--check` / `--lint` 失败（不能上架）；
   *   · `lintWarnings` 只在输出里提示（存量里本来就有偏短的，不追溯下架）。
   */
  const lintProblems = [];
  const lintWarnings = [];
  for (const file of names) {
    const raw = await fs.readFile(path.join(DIR, file), 'utf8');
    const id = file.slice(0, -3);
    const head = parseHead(raw);
    const lint = lintOne(file, raw, head);
    if (lint.errs.length) lintProblems.push(`${file}：${lint.errs.join('；')}`);
    if (lint.warns.length) lintWarnings.push(`${file}：${lint.warns.join('；')}`);
    if (/^\s*name\s*:/m.test(raw)) {
      console.warn(`  ⚠ ${file} 还在用 name:，0.11 起请改成 label:（name 只作兼容别名）`);
    }
    const pack = packOf(id);
    buckets[pack].push({ id, text: raw });
    personas.push({
      id,
      label: head.label || head.name,
      name: head.label || head.name,
      tags: head.tags,
      file,
      chars: raw.replace(/\r\n/g, '\n').length,
      sha256: hashText(raw),
      pack,
      /**
       * 四个可选字段：**空就不写进索引**。
       *
       * 存量没填，写一堆 `""` 只会把索引撑大（512 KB 上限）；
       * 而客户端读到 `undefined` 和 `""` 的展示效果一样。
       */
      ...(head.summary ? { summary: head.summary } : {}),
      ...(head.category ? { category: head.category } : {}),
      ...(head.author ? { author: head.author } : {}),
      ...(head.license ? { license: head.license } : {}),
    });
  }

  const packs = [];
  const packFiles = new Map();
  for (let n = 0; n < PACK_N; n += 1) {
    if (!buckets[n].length) continue;
    buckets[n].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const body = buckets[n].map((x) => JSON.stringify(x)).join('\n') + '\n';
    const file = `packs/p${n}.jsonl`;
    packFiles.set(file, body);
    packs.push({ n, file, count: buckets[n].length, bytes: Buffer.byteLength(body, 'utf8') });
  }

  return {
    packFiles,
    lintProblems,
    lintWarnings,
    index: {
      schema: 3,
      repo: 'roost-qq/dsh-roost-personas',
      branch: 'main',
      minVersion: MIN_VERSION,
      packs,
      personas,
    },
  };
}

const { index, packFiles, lintProblems, lintWarnings } = await build();

/** 警告先打出来：哪怕这次是要写文件，用户也该知道哪几份偏短 */
/**
 * 警告最多列 20 条：存量一次 76 条，刷屏之后没人会看。
 * `--lint` 是专门查问题的时候，给全量。
 */
const shown = lintOnly ? lintWarnings : lintWarnings.slice(0, 20);
for (const w of shown) console.warn(`  ⚠ ${w}`);
if (shown.length < lintWarnings.length) {
  console.warn(`  …另有 ${lintWarnings.length - shown.length} 份有提示，跑 --lint 看全部`);
}

/** 先把 packs 写成字节、算总大小，和索引一起判断要不要动 */
const json = JSON.stringify(index, null, 2) + '\n';
if (Buffer.byteLength(json, 'utf8') > INDEX_MAX_BYTES) {
  console.error(`✗ index.json ${Buffer.byteLength(json, 'utf8')} 字节，超过 ${INDEX_MAX_BYTES} 上限`);
  process.exit(1);
}

/**
 * `--lint`：只查内容规范，不比对索引。
 *
 * 和 `--check` 分开是因为两件事的修法不同：索引不一致只要重跑一次脚本，
 * 内容不合格得改人格文件。混在一起报，用户常常只做了前者。
 */
if (lintOnly) {
  if (lintProblems.length) {
    console.error(`内容规范不通过（${lintProblems.length} 份）：`);
    for (const p of lintProblems) console.error(`  ✗ ${p}`);
    console.error('\n按上面的提示改人格文件；front matter 字段见 README「投稿」。');
    process.exit(1);
  }
  console.log(`✓ 内容规范通过（${index.personas.length} 份人格）`);
  process.exit(0);
}

if (checkOnly) {
  /** 内容规范问题也算「校验不通过」，一次报全，别让人来回跑两遍 */
  const problems = [...lintProblems];
  try {
    const cur = JSON.parse(await fs.readFile(TARGET, 'utf8'));
    if (JSON.stringify(cur) !== JSON.stringify(index)) problems.push('index.json 和目录对不上');
    for (const [file, body] of packFiles) {
      if (!existsSync(path.join(ROOT, file))) {
        problems.push(`缺分片 ${file}`);
        continue;
      }
      if ((await fs.readFile(path.join(ROOT, file), 'utf8')) !== body) problems.push(`分片 ${file} 内容不一致`);
    }
  } catch (e) {
    problems.push(`读 index.json 失败：${e.message}`);
  }
  if (problems.length) {
    /**
     * 两类问题要分开说，因为修法完全不同：
     * 索引不一致 → 重跑脚本；内容不合格 → 改人格文件。
     * 混成一句「索引对不上」会让人白跑一次构建，然后还是一样红。
     */
    console.error(`校验不通过（${problems.length} 项）：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    if (lintProblems.length) {
      console.error(`\n其中 ${lintProblems.length} 项是内容规范问题：按提示改人格文件（--lint 可单独重跑）。`);
    }
    if (problems.length > lintProblems.length) {
      console.error('\n其余是索引不一致：跑 node scripts/build-index.mjs 重新生成。');
    }
    process.exit(1);
  }
  console.log(`✓ 索引一致（${index.personas.length} 份人格）`);
  process.exit(0);
}

await fs.writeFile(TARGET, json, 'utf8');
for (const [file, body] of packFiles) {
  await fs.mkdir(path.dirname(path.join(ROOT, file)), { recursive: true });
  await fs.writeFile(path.join(ROOT, file), body, 'utf8');
}
console.log(`已生成 index.json（${index.personas.length} 份人格，${packFiles.size} 个分片）`);
for (const p of index.personas) {
  console.log(`  - ${p.id}（${p.chars} 字）`);
}
