// Interleaved A/B (compare two project directories, e.g. the original vs this one): node tests/bench-ab.js ROUNDS 'PLAN' label=dir label=dir ...   -> median table per label (cancels sandbox drift)
const { spawnSync } = require('child_process'); const fs = require('fs'); const path = require('path');
const [rounds, plan, ...targets] = process.argv.slice(2);
const res = {}; // key `${count}x${mb}` -> label -> rows
for (let r = 0; r < +rounds; r++) for (const t of targets) {
  const [label, dir] = t.split('='); const out = path.join(require('os').tmpdir(), `lintair-ab-${label}.json`);
  spawnSync('node', [path.join(__dirname, 'bench.js'), dir], { env: { ...process.env, PLAN: plan, LABEL: label, OUT_JSON: out }, stdio: 'ignore' });
  if (!fs.existsSync(out)) continue; for (const row of JSON.parse(fs.readFileSync(out))) { const k = `${row.count} × ${row.mb} MB`; ((res[k] ||= {})[label] ||= []).push(row); } fs.unlinkSync(out);
}
const med = a => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const labels = targets.map(t => t.split('=')[0]);
console.log('| files | build | n | time s (median) | MB/s (median) | recv CPU s | send CPU s | peak RSS Δ MB | integrity |\n|---|---|---|---|---|---|---|---|---|');
for (const k of Object.keys(res)) for (const l of labels) { const rows = res[k][l] || []; if (!rows.length) continue; console.log(`| ${k} | ${l} | ${rows.length} | ${med(rows.map(x => x.secs)).toFixed(1)} | **${med(rows.map(x => x.mbs)).toFixed(1)}** (min ${Math.min(...rows.map(x => x.mbs)).toFixed(1)} / max ${Math.max(...rows.map(x => x.mbs)).toFixed(1)}) | ${med(rows.map(x => x.cpuR)).toFixed(2)} | ${med(rows.map(x => x.cpuS)).toFixed(2)} | ${med(rows.map(x => x.rss)).toFixed(0)} | ${[...new Set(rows.map(x => x.ok))].join(',')} |`); }
