#!/usr/bin/env node
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

const CONCURRENCY = 8;
const MIN_CALLS = 5;

async function getJsonlFiles(dir) {
  const files = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const tasks = [];
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) tasks.push(getJsonlFiles(full));
      else if (e.name.endsWith('.jsonl')) files.push(full);
    }
    const sub = await Promise.all(tasks);
    for (const s of sub) files.push(...s);
  } catch {}
  return files;
}

function classifyMode(counts, total) {
  const pct = (name) => (counts[name] || 0) / total;
  const webPct = pct('WebSearch') + pct('WebFetch');
  const codePct = pct('Edit') + pct('Write');
  const explorePct = pct('Glob') + pct('Grep');
  const planPresent = (counts['ExitPlanMode'] || 0) > 0;
  const planPct = (counts['ExitPlanMode'] || 0) + (counts['TaskCreate'] || 0) + (counts['TaskUpdate'] || 0);

  if (webPct > 0.30 && total > 15) return 'RESEARCH';
  if (planPresent && planPct / total > 0.15) return 'PLAN';
  if (codePct > 0.30) return 'CODE';
  if (explorePct > 0.30) return 'EXPLORE';
  if (pct('Bash') > 0.40) return 'EXECUTE';
  if (pct('Read') > 0.50) return 'READ';
  return 'MIXED';
}

async function analyzeFile(filePath) {
  let text;
  try { text = await readFile(filePath, 'utf8'); } catch { return null; }
  const counts = {};
  for (const line of text.split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    try {
      const obj = JSON.parse(line);
      const content = (obj.message || obj).content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (b.type === 'tool_use' && b.name) counts[b.name] = (counts[b.name] || 0) + 1;
      }
    } catch {}
  }
  const total = Object.values(counts).reduce((s, n) => s + n, 0);
  if (total < MIN_CALLS) return null;
  return { counts, total };
}

const MODES = ['EXECUTE', 'MIXED', 'READ', 'EXPLORE', 'CODE', 'RESEARCH', 'PLAN'];
const MODE_DESC = {
  EXECUTE: 'Bash > 40% — running commands, testing, building',
  MIXED:   'No single tool dominates — multi-step projects',
  READ:    'Read > 50% — code review, exploration, learning',
  EXPLORE: 'Glob + Grep > 30% — searching, discovering files',
  CODE:    'Edit + Write > 30% — active coding, refactoring',
  RESEARCH:'WebSearch + WebFetch > 30% — external research',
  PLAN:    'ExitPlanMode present — planning before coding',
};
const MODE_ICON = {
  EXECUTE:'⚡', MIXED:'🔀', READ:'📖', EXPLORE:'🔍', CODE:'💻', RESEARCH:'🌐', PLAN:'📋',
};

async function main() {
  const args = process.argv.slice(2);
  const jsonMode = args.includes('--json');

  const projectsDir = join(homedir(), '.claude', 'projects');
  const allFiles = await getJsonlFiles(projectsDir);

  const modeCounts = {};
  const modeLengths = {};
  let totalRead = 0, totalEdit = 0, totalBash = 0;
  let classified = 0;

  let idx = 0;
  async function worker() {
    while (idx < allFiles.length) {
      const file = allFiles[idx++];
      const result = await analyzeFile(file);
      if (!result) continue;
      const { counts, total } = result;
      classified++;
      const mode = classifyMode(counts, total);
      modeCounts[mode] = (modeCounts[mode] || 0) + 1;
      if (!modeLengths[mode]) modeLengths[mode] = [];
      modeLengths[mode].push(total);
      totalRead += counts['Read'] || 0;
      totalEdit += counts['Edit'] || 0;
      totalBash += counts['Bash'] || 0;
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const sortedModes = MODES.map(m => ({
    mode: m,
    count: modeCounts[m] || 0,
    lengths: modeLengths[m] || [],
  })).filter(m => m.count > 0).sort((a, b) => b.count - a.count);

  const median = (arr) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };

  if (jsonMode) {
    console.log(JSON.stringify({
      classified,
      modes: Object.fromEntries(sortedModes.map(m => [m.mode, {
        count: m.count,
        pct: +((m.count / classified) * 100).toFixed(1),
        medianCalls: median(m.lengths),
      }])),
      ratios: {
        readToEdit: totalEdit > 0 ? +(totalRead / totalEdit).toFixed(2) : null,
        readToBash: totalBash > 0 ? +(totalRead / totalBash).toFixed(2) : null,
      },
    }, null, 2));
    return;
  }

  const bar = (n, max, w = 20) => {
    const filled = Math.round((n / max) * w);
    return '█'.repeat(filled) + '░'.repeat(w - filled);
  };
  const maxCount = sortedModes[0]?.count || 1;

  console.log('cc-mode — Session Mode Classifier');
  console.log('===================================');
  console.log(`Sessions classified: ${classified.toLocaleString()} (≥${MIN_CALLS} tool calls)`);
  console.log();

  console.log('Session Mode Breakdown');
  console.log('----------------------');
  for (const { mode, count, lengths } of sortedModes) {
    const pct = ((count / classified) * 100).toFixed(1);
    const med = median(lengths);
    const b = bar(count, maxCount);
    console.log(`${MODE_ICON[mode]} ${mode.padEnd(9)} ${b} ${count.toLocaleString().padStart(5)}  ${pct}%  (median ${med} calls)`);
  }

  console.log();
  console.log('Mode Descriptions');
  console.log('-----------------');
  for (const { mode } of sortedModes) {
    console.log(`${MODE_ICON[mode]} ${mode.padEnd(9)} ${MODE_DESC[mode]}`);
  }

  console.log();
  console.log('Global Ratios');
  console.log('-------------');
  const r2e = totalEdit > 0 ? (totalRead / totalEdit).toFixed(2) : 'N/A';
  const r2b = totalBash > 0 ? (totalRead / totalBash).toFixed(2) : 'N/A';
  console.log(`Read : Edit = ${r2e}  (${r2e < 1.5 ? 'action-oriented' : 'read-heavy'})`);
  console.log(`Read : Bash = ${r2b}  (Bash runs ${(1 / parseFloat(r2b)).toFixed(1)}x more than Read)`);
  console.log();
  console.log('→ npx cc-mode --json  for raw data');
}

main().catch(e => { console.error(e.message); process.exit(1); });
