/** @fileoverview Zero-dependency backend ownership, VM boundary and migration checks. */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { stripModuleSyntax } from './build-bundle.mjs';

const PANEL_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const slash = value => value.replace(/\\/g, '/');
const read = file => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
const entries = ['main.mjs', 'mcp-entry.mjs', 'bridge-daemon.mjs', 'standalone.mjs', 'cli-statusline.mjs', 'cli-usage.mjs', 'cli-usage-hook.mjs'];
const workerScope = file => /(?:^|\/)(?:sidecar-worker|account-switch-posix-worker|session-page-worker)\.mjs$/.test(file);
const domainOf = file => file.startsWith('shared/') ? 'shared' : file.startsWith('backend/') ? file.split('/')[1] : 'entry';

export function scanBackendModule(source) {
  const imports = [], exports = new Set(), tokens = [], special = [];
  const code = stripModuleSyntax(source, (specifier, clause) => imports.push({ specifier, clause, dynamic: false }),
    name => exports.add(name), { onToken: token => tokens.push(token), onModuleSyntax: item => special.push(item) });
  const unknownDynamic = [];
  for (const item of special.filter(item => item.kind === 'dynamic-import')) {
    const literal = /^import\s*\(\s*(['"])([^'"]+)\1\s*\)/.exec(source.slice(item.offset));
    if (literal) imports.push({ specifier: literal[2], clause: '', dynamic: true });
    else unknownDynamic.push(item.offset);
  }
  return { source, imports, exports, tokens, special, unknownDynamic, code };
}

export function readHarnessModuleFiles(source) {
  const list = /(?:export\s+)?const BACKEND_MODULE_FILES = \[([\s\S]*?)\n\];/.exec(source);
  if (!list) throw new Error('BACKEND_MODULE_FILES must remain an explicit literal list');
  const files = [...list[1].matchAll(/'\.\.\/([^']+)'/g)].map(match => match[1]);
  if (list[1].replace(/'\.\.\/[^']+'/g, '').replace(/[\s,]/g, '')) throw new Error('Nonliteral harness module entry');
  return files;
}

function harnessContextKeys(source) {
  const { tokens } = scanBackendModule(source);
  const start = tokens.findIndex(token => token.text === 'ctx' && /^\s*=\s*\{/.test(source.slice(token.end)));
  if (start < 0) throw new Error('Harness ctx literal missing');
  const keys = new Set();
  let depth = 0, inside = false;
  for (const token of tokens.slice(start + 1)) {
    if (token.text === '{') { depth++; inside = true; }
    else if (token.text === '}') { if (--depth === 0 && inside) break; }
    else if (inside && depth === 1 && token.kind === 'identifier' && /^\s*:/.test(source.slice(token.end))) keys.add(token.text);
  }
  return [...keys].sort();
}

function topLevelDeclarations(module) {
  const declarations = [];
  let braces = 0, parentheses = 0;
  for (let i = 0; i < module.tokens.length; i++) {
    const token = module.tokens[i];
    if (token.kind !== 'identifier' && token.kind !== 'punct') continue;
    if (token.text === '{') braces++;
    else if (token.text === '}') braces--;
    else if (token.text === '(') parentheses++;
    else if (token.text === ')') parentheses--;
    else if (!braces && !parentheses && /^(?:const|let|var|function|class)$/.test(token.text)) {
      const name = module.tokens[i + 1];
      if (name?.kind === 'identifier') declarations.push({ name: name.text, offset: name.start });
    }
  }
  return declarations;
}

export function checkBackend(panelDir = PANEL_DIR) {
  const layout = JSON.parse(read(join(panelDir, 'scripts/backend-layout.json')));
  const errors = [], modules = new Map();
  const fail = (file, rule, message) => errors.push(`${file}: [${rule}] ${message}`);
  const legacy = new Map(layout.remainingLegacyFiles.map(item => [item.file, item]));
  const expectedEdges = new Map(layout.expectedLegacyImports.map(item => [`${item.from} -> ${item.to}`, item]));
  const usedEdges = new Set(), graph = new Map(), staticGraph = new Map();
  const runtimeFiles = [...walk(join(panelDir, 'backend')), ...walk(join(panelDir, 'shared'))]
    .map(file => slash(relative(panelDir, file))).sort();
  const files = [...runtimeFiles.filter(file => file.endsWith('.mjs')), ...entries];
  if (existsSync(join(panelDir, 'trajectory-metrics.mjs'))) {
    if (layout.wave >= 1) fail('trajectory-metrics.mjs', 'LAYOUT', 'top-level metrics must be removed after Wave 0');
    else files.push('trajectory-metrics.mjs');
  }
  const equalSet = (actual, expected, file, rule) => {
    if (new Set(actual).size !== actual.length || [...actual].sort().join('\n') !== [...expected].sort().join('\n')) {
      fail(file, rule, 'exact file/binding set differs');
    }
  };
  equalSet(runtimeFiles.filter(file => file.startsWith('shared/')), layout.sharedFiles, 'shared', 'RESOURCE');
  if (!Number.isInteger(layout.wave) || layout.wave < 0 || layout.wave > 13) fail('backend-layout.json', 'WAVE', 'invalid wave');
  equalSet(layout.remainingLegacyFiles.map(item => item.file), [...legacy.keys()], 'backend-layout.json', 'LEGACY');
  equalSet(layout.expectedLegacyImports.map(item => `${item.from} -> ${item.to}`), [...expectedEdges.keys()], 'backend-layout.json', 'LEGACY');
  if (Object.keys(layout.targets).length !== 145) fail('backend-layout.json', 'LAYOUT', 'v3 must register 145 targets');
  if (Object.values(layout.targets).filter(item => item.loader === 'vm').length !== 106) fail('backend-layout.json', 'VM', 'final backend VM set must contain 106 files');
  if (Object.values(layout.targets).filter(item => item.loader === 'native').length !== 37) fail('backend-layout.json', 'VM', 'final native set must contain 37 files');
  for (const item of layout.remainingLegacyFiles) {
    if (item.expiresWave <= layout.wave || !Number.isInteger(item.expiresWave) || !existsSync(join(panelDir, item.file))) {
      fail(item.file, 'LEGACY', 'missing/expired legacy implementation');
    }
  }
  for (const [file, target] of Object.entries(layout.targets)) {
    if (target.wave <= layout.wave && !existsSync(join(panelDir, file))) fail(file, 'LAYOUT', 'required target missing');
  }
  for (const file of runtimeFiles) {
    if (file.startsWith('shared/')) continue;
    if (!/\.(?:mjs|ps1|sh|json)$/.test(file)) { fail(file, 'RESOURCE', 'unregistered runtime extension'); continue; }
    const target = layout.targets[file];
    if (!legacy.has(file) && !target) fail(file, 'LAYOUT', 'unregistered backend file');
    if (!legacy.has(file) && target?.wave > layout.wave) fail(file, 'WAVE', 'future wave implementation');
    if (file.split('/').length === 2 && !legacy.has(file) && file !== layout.rootCompatibility.file) fail(file, 'ROOT', 'loose root file');
  }
  for (const file of files) {
    if (!existsSync(join(panelDir, file))) { fail(file, 'PATH', 'entry missing'); continue; }
    const module = scanBackendModule(read(join(panelDir, file)));
    modules.set(file, module);
    const lines = module.source.split('\n').length;
    if (legacy.has(file)) {
      if (lines > legacy.get(file).maxLines) fail(file, 'SIZE', 'legacy implementation grew beyond reviewed ceiling');
    } else if (file.startsWith('backend/') && lines >= 1200) fail(file, 'SIZE', 'unexplained composite module >=1200 lines');
    if (file.startsWith('backend/') && file !== layout.rootCompatibility.file && !module.code.trim()) fail(file, 'SHELL', 'empty/re-export shell');
    if (module.unknownDynamic.length) fail(file, 'DYNAMIC', 'unregistered nonliteral capability import');
    const metaCount = module.special.filter(item => item.kind === 'import-meta').length;
    if (metaCount !== (layout.importMetaCounts[file] || 0)) fail(file, 'PATH', 'new/missing import.meta resource anchor');
    if (file.startsWith('backend/metrics/') && module.imports.some(item => item.specifier.startsWith('node:'))) fail(file, 'PURE', 'metrics must not import Node capabilities');
    try {
      new Script(`"use strict"; (async () => { {\n${module.code.replace(/^#![^\n]*/, '').replaceAll('import.meta.url', JSON.stringify('file:///check/sidecars/panel/main.mjs'))}\n} });`, { filename: file });
    } catch (error) { fail(file, 'SYNTAX', error.message); }
  }
  const harnessSource = read(join(panelDir, 'test/backend-harness.mjs'));
  const vmFiles = readHarnessModuleFiles(harnessSource), vmSet = new Set(vmFiles);
  equalSet(vmFiles, layout.vmFiles, 'backend-harness.mjs', 'VM');
  equalSet(harnessContextKeys(harnessSource), layout.harnessContextKeys, 'backend-harness.mjs', 'CTX');
  equalSet(runtimeFiles.filter(file => file.endsWith('.mjs') && !vmSet.has(file)), layout.nativeOnly, 'backend-layout.json', 'NATIVE');
  for (const file of vmFiles) {
    if (!modules.has(file)) fail(file, 'VM', 'harness file not registered');
    if (layout.targets[file]?.loader === 'native' || workerScope(file)) fail(file, 'VM', 'native module must not enter harness');
    const module = modules.get(file);
    if (module?.special.some(item => item.kind === 'star-export') || module?.tokens.some(token =>
      token.kind === 'identifier' && token.text === 'export' && /^export\s*\{[^}]*\bas\b/.test(module.source.slice(token.start)))) {
      fail(file, 'VM_SYNTAX', 'star/alias export cannot be concatenated');
    }
  }
  const dynamicNodes = new Set(layout.dynamicImports.map(item => `${item.file}|${item.specifier}`));
  const usedDynamicNodes = new Set();
  for (const [from, module] of modules) {
    const edges = new Set(), staticEdges = new Set();
    for (const item of module.imports) {
      if (!item.specifier.startsWith('.')) {
        if (!item.specifier.startsWith('node:') && !(from === 'main.mjs' && item.specifier === 'sidecar_sdk')) fail(from, 'DEPENDENCY', `external dependency ${item.specifier}`);
        if (item.dynamic) {
          const key = `${from}|${item.specifier}`; usedDynamicNodes.add(key);
          if (!dynamicNodes.has(key)) fail(from, 'DYNAMIC', `unregistered Node capability ${item.specifier}`);
        }
        continue;
      }
      const to = slash(relative(panelDir, resolve(panelDir, dirname(from), item.specifier)));
      if (to === layout.rootCompatibility.file) fail(from, 'COMPAT', 'repository modules must import the real runtime Worker, never the transition entry');
      edges.add(to); if (!item.dynamic) staticEdges.add(to);
      if (!modules.has(to)) { fail(from, 'PATH', `missing project module ${to}`); continue; }
      if (vmSet.has(from) && /\*|\bas\b/.test(item.clause)) fail(from, 'VM_SYNTAX', `namespace/alias project binding: ${item.specifier}`);
      if (!item.dynamic && item.clause.startsWith('{')) {
        for (const name of item.clause.slice(1, item.clause.lastIndexOf('}')).split(',').map(value => value.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
          if (!modules.get(to).exports.has(name)) fail(from, 'EXPORT', `${name} absent from ${to}`);
        }
      }
      const key = `${from} -> ${to}`;
      if (from === 'backend/settings/schema.mjs' && !to.startsWith('shared/')) fail(from, 'PURE', 'schema may only depend on shared');
      if (legacy.has(from) || legacy.has(to)) {
        const expected = expectedEdges.get(key); usedEdges.add(key);
        if (!expected || expected.expiresWave <= layout.wave) fail(from, 'LEGACY', `unregistered/expired edge ${key}`);
      } else if (from !== layout.rootCompatibility.file) {
        const sourceDomain = domainOf(from), targetDomain = domainOf(to);
        if (sourceDomain === 'shared' && targetDomain !== 'shared') fail(from, 'LAYER', 'shared cannot depend on backend');
        else if (sourceDomain !== 'entry' && sourceDomain !== targetDomain && !layout.domainDependencies[sourceDomain]?.includes(targetDomain)) {
          fail(from, 'LAYER', `${sourceDomain} -> ${targetDomain}`);
        }
      }
      if (!item.dynamic && vmSet.has(from) && vmSet.has(to) && vmFiles.indexOf(to) > vmFiles.indexOf(from)) fail(from, 'VM_ORDER', `dependency ${to} must precede consumer`);
    }
    graph.set(from, edges); staticGraph.set(from, staticEdges);
  }
  for (const key of expectedEdges.keys()) if (!usedEdges.has(key)) fail('backend-layout.json', 'LEGACY', `stale edge ${key}`);
  for (const key of dynamicNodes) if (!usedDynamicNodes.has(key)) fail('backend-layout.json', 'DYNAMIC', `stale capability ${key}`);
  const visited = new Set(), active = new Set();
  function visit(file, path = []) {
    if (active.has(file)) { fail(file, 'CYCLE', [...path, file].join(' -> ')); return; }
    if (visited.has(file)) return;
    visited.add(file); active.add(file);
    for (const dependency of graph.get(file) || []) visit(dependency, [...path, file]);
    active.delete(file);
  }
  for (const file of graph.keys()) visit(file);
  const lightFiles = new Set(['main.mjs', 'backend/core/paths.mjs', 'backend/core/http-helpers.mjs', ...runtimeFiles.filter(file => file.startsWith('shared/'))]);
  const lightVisited = new Set();
  function checkLight(file) {
    if (lightVisited.has(file)) return;
    lightVisited.add(file);
    if (!lightFiles.has(file)) fail(file, 'LIGHT', 'main static closure loaded a stateful subsystem');
    for (const dependency of staticGraph.get(file) || []) checkLight(dependency);
  }
  checkLight('main.mjs');
  const declarations = new Map();
  for (const [file, module] of modules) {
    if (!file.startsWith('backend/') || workerScope(file)) continue;
    for (const declaration of topLevelDeclarations(module)) {
      const previous = declarations.get(declaration.name);
      if (previous && previous !== file) fail(file, 'DUPLICATE', `${declaration.name} also declared in ${previous}`);
      declarations.set(declaration.name, file);
    }
  }
  for (const [label, scope] of [
    ['VM', vmFiles.map(file => modules.get(file)?.code || '')],
    ['ALL_BACKEND', [...modules].filter(([file]) => file.startsWith('backend/') && !workerScope(file)).map(([, module]) => module.code)],
  ]) {
    try { new Script(`"use strict"; {\n${scope.join('\n').replaceAll('import.meta.url', JSON.stringify('file:///check/main.mjs'))}\n}`, { filename: label }); }
    catch (error) { fail(label, 'DUPLICATE', error.message); }
  }
  const compatibility = layout.rootCompatibility;
  if (compatibility.file !== 'backend/sidecar-worker.mjs' || compatibility.content !== "import './runtime/sidecar-worker.mjs';\n" ||
      compatibility.remove !== 'Remove in v1.6.1 after v1.5.9 parent main.mjs lifecycle ends' || read(join(panelDir, compatibility.file)) !== compatibility.content) {
    fail(compatibility.file, 'COMPAT', 'only the exact v1.6.0 single-line entry is permitted');
  }
  for (const resource of layout.resources) {
    if (!existsSync(join(panelDir, resource.to))) fail(resource.from, 'RESOURCE', `missing ${resource.to}`);
    const source = modules.get(resource.from)?.source || '';
    if (resource.expression && !source.includes(resource.expression)) fail(resource.from, 'RESOURCE', 'worker URL changed');
    if (resource.binding) {
      const count = (source.match(new RegExp(`\\b${resource.binding}\\b`, 'g')) || []).length;
      if (count !== resource.uses + 1) fail(resource.from, 'RESOURCE', `binding ${resource.binding} changed`);
      const expression = `export const ${resource.binding} = join(HERE, ${resource.to.split('/').map(part => `'${part}'`).join(', ')});`;
      if (!modules.get('backend/core/paths.mjs')?.source.includes(expression)) fail('backend/core/paths.mjs', 'RESOURCE', `${resource.binding} points to wrong file`);
      if (resource.to.endsWith('.ps1') && !harnessSource.includes(`new URL('../${resource.to}', import.meta.url)`)) fail('backend-harness.mjs', 'RESOURCE', 'missing exact PS1 mapping');
    }
  }
  const packageJson = JSON.parse(read(join(panelDir, 'package.json')));
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    if (Object.keys(packageJson[key] || {}).length) fail('package.json', 'DEPENDENCY', `unexpected ${key}`);
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return { wave: layout.wave, modules: modules.size, vmModules: vmFiles.length, nativeModules: layout.nativeOnly.length,
    remainingLegacyFiles: legacy.size, expectedLegacyImports: expectedEdges.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(`Backend checks passed: ${JSON.stringify(checkBackend())}`);
}
