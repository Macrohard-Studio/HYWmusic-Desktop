// 校验产物中的署名、版权与许可证信息
// 用法：node verify-credit.js <app.asar>
const asar = require('@electron/asar');

const p = process.argv[2];
if (!p) {
  console.error('用法：node verify-credit.js <app.asar 路径>');
  console.error('示例：node verify-credit.js dist/win-unpacked/resources/app.asar');
  process.exit(2);
}

let list;
try {
  list = asar.listPackage(p);
} catch (err) {
  console.error('无法读取 asar：' + (err && err.message ? err.message : err));
  process.exit(2);
}

const read = (suffix) => {
  const want = suffix.replace(/\\/g, '/');
  const hit = list.find((x) => x.replace(/\\/g, '/').endsWith(want));
  if (!hit) return '';
  return asar.extractFile(p, hit.replace(/^[\\/]/, '')).toString();
};

const app = read('src/js/app.js');
const lic = read('LICENSE');
const readme = read('README.md');
const pkg = read('package.json');

// 全量扫描：包里所有脚本 / 页面 / 样式 / 文档。原来只扫 6 个文件且不含 html/css，
// 往 index.html 注释或 engine/local.js 里塞旧署名也能「全部通过」。
// 注意：SOURCE.md 不在 build.files 白名单里，不会进 asar，因此不参与扫描。
// 注意：过滤时用规范化路径，但 extractFile 必须传 asar 里的原始条目
// （Windows 下 listPackage 给的是反斜杠，传正斜杠会「找不到文件」）
const textTargets = list.filter((x) => {
  const n = x.replace(/\\/g, '/');
  return /\.(js|mjs|cjs|html?|css|md|txt|json|ya?ml)$/i.test(n) || /LICENSE$/i.test(n);
});
const OLD = 'HYWmusic Team';
const legacyFree = textTargets.every((f) => {
  // 提取失败不能当成「通过」：那等于把未检查当成合格
  try { return !asar.extractFile(p, f.replace(/^[\\/]/, '')).toString().includes(OLD); } catch (_) { return false; }
});

const critical = [
  ['main.js', 'main.js'],
  ['preload.js', 'preload.js'],
  ['src/index.html', 'src/index.html'],
  ['src/js/app.js', 'src/js/app.js'],
  ['src/css/player.css', 'src/css/player.css'],
];
const checks = [
  ...critical.map(([label, f]) => ['关键文件存在：' + label, !!read(f)]),
  ['关于页署名「Create BY BennerRock」', app.includes('Create BY BennerRock')],
  ['LICENSE 头部版权', /HYWmusic Desktop\s*\nCopyright 2026 BennerRock/.test(lic)],
  ['LICENSE 附录版权', lic.includes('Copyright 2026 BennerRock')],
  ['LICENSE 为 Apache-2.0 正文', /Apache License/.test(lic) && /Version 2\.0/.test(lic)],
  ['README 版权', readme.includes('Copyright 2026 BennerRock')],
  ['package.json author', /"author":\s*"BennerRock"/.test(pkg)],
  ['package.json license = Apache-2.0', /"license":\s*"Apache-2\.0"/.test(pkg)],
  ['无旧署名残留（全包 js/md/txt/json/LICENSE 扫描）', legacyFree],
];

let bad = 0;
for (const [label, ok] of checks) {
  if (!ok) bad++;
  console.log((ok ? '  ✓ ' : '  ✗ ') + label);
}
console.log('\n结果：' + (bad ? `不通过（${bad} 项）` : '全部通过 ✓'));
process.exit(bad ? 1 : 0);
