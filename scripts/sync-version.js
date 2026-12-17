#!/usr/bin/env node
/*
 * Synchronisiert die Versionsnummer in manifest.json, package.json und package-lock.json
 * mit dem Release-Tag (z. B. 1.2.3 oder v1.2.3).
 *
 * Modi:
 *   --set <version>  Setzt nur die lokalen Dateien auf <version> (X.Y.Z).
 *   --prepare        Holt den aktuellen Remote-Stand, prüft ob der Release-Lauf auf dem Standard-Branch
 *                    arbeitet, und aktualisiert die Versionsdateien vor `npm test` / `npm run build`.
 *   --publish        Committet geänderte Versionsdateien auf den Standard-Branch und legt den Tag an
 *                    bzw. verschiebt ihn auf den neuen Versions-Commit.
 *
 * Nur node:-Module (Node >= 20). Nutzt versionFromTag und ReleaseError aus ./release.js.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { versionFromTag, ReleaseError } = require('./release.js');

const ROOT = path.resolve(__dirname, '..');
const VERSION_FILES = ['manifest.json', 'package.json', 'package-lock.json'];
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';
const DEFAULT_BRANCH = 'main';

function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

function updateJsonFile(filePath, mutator) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const data = JSON.parse(raw);
  mutator(data);
  const trailing = raw.endsWith('\n') ? '\n' : '';
  const next = `${JSON.stringify(data, null, 2)}${trailing}`;
  if (next === raw) return false;
  fs.writeFileSync(filePath, next, 'utf8');
  return true;
}

/** Aktualisiert manifest.json, package.json und (falls vorhanden) package-lock.json auf `version`. */
function syncVersionFiles(root, version) {
  if (!/^\d+\.\d+\.\d+$/.test(String(version || ''))) {
    throw new ReleaseError(`Ungültige Version „${version}“: erwartet wird z. B. 1.2.3.`);
  }
  const changed = [];

  for (const rel of ['manifest.json', 'package.json']) {
    const abs = path.join(root, rel);
    if (updateJsonFile(abs, (data) => { data.version = version; })) {
      changed.push(rel);
    }
  }

  const lockPath = path.join(root, 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const modified = updateJsonFile(lockPath, (data) => {
      data.version = version;
      if (data.packages && Object.prototype.hasOwnProperty.call(data.packages, '')) {
        data.packages[''].version = version;
      }
    });
    if (modified) changed.push('package-lock.json');
  }

  return { version, changed };
}

function git(args, root, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  } catch (err) {
    if (allowFailure) return null;
    const stderr = (err.stderr || '').toString().trim();
    const stdout = (err.stdout || '').toString().trim();
    throw new ReleaseError(
      `git ${args.join(' ')} fehlgeschlagen: ${stderr || stdout || err.message}`,
    );
  }
}

function resolveGitState(root, tag, defaultBranch = DEFAULT_BRANCH) {
  const headSha = git(['rev-parse', 'HEAD'], root);
  const defaultBranchSha = git(
    ['rev-parse', `refs/remotes/origin/${defaultBranch}`],
    root,
    { allowFailure: true },
  );
  const tagSha = git(
    ['rev-parse', `refs/tags/${tag}^{commit}`],
    root,
    { allowFailure: true },
  );
  const tagObjectType = tagSha
    ? git(['for-each-ref', '--format=%(objecttype)', `refs/tags/${tag}`], root, { allowFailure: true }) || null
    : null;
  const tagAnnotation = tagObjectType === 'tag'
    ? git(['for-each-ref', '--format=%(contents)', `refs/tags/${tag}`], root, { allowFailure: true }) || ''
    : '';
  return { headSha, defaultBranchSha, tagSha, tagObjectType, tagAnnotation };
}

function prepare({
  root = ROOT,
  tag,
  eventName = '',
  defaultBranch = DEFAULT_BRANCH,
  fetchRemote = true,
  log = console.log,
} = {}) {
  const version = versionFromTag(tag);
  const branch = defaultBranch || DEFAULT_BRANCH;

  if (fetchRemote) {
    git(
      ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`, '--tags', '--force'],
      root,
      { allowFailure: true },
    );
  }

  let state = resolveGitState(root, tag, branch);

  // Zweiter Lauf (z. B. `release` nach `push`): Tag wurde evtl. bereits auf den neuen Commit verschoben.
  if ((eventName === 'push' || eventName === 'release') && state.tagSha && state.tagSha !== state.headSha) {
    const isAncestor = git(['merge-base', '--is-ancestor', state.headSha, state.tagSha], root, { allowFailure: true });
    if (isAncestor !== null) {
      log(`Tag ${tag} wurde bereits auf ${state.tagSha.slice(0, 7)} aktualisiert – wechsle auf diesen Stand.`);
      git(['checkout', '--detach', state.tagSha], root);
      state = resolveGitState(root, tag, branch);
    }
  }

  if (state.tagSha) {
    const onDefaultBranchTip = Boolean(
      state.defaultBranchSha && state.tagSha === state.defaultBranchSha && state.headSha === state.tagSha,
    );
    if (!onDefaultBranchTip) {
      log(
        `Tag ${tag} zeigt nicht auf die Spitze von ${branch} – Versionsdateien im Repository bleiben unverändert, nur das ZIP erhält Version ${version}.`,
      );
      return { version, updated: false, changed: [], reason: 'tag-not-on-default-branch' };
    }
  } else {
    if (!state.defaultBranchSha || state.headSha !== state.defaultBranchSha) {
      throw new ReleaseError(
        `Neuer Release-Tag ${tag} kann nur direkt von der Spitze von ${branch} erstellt werden.`,
      );
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    if (manifest.version && /^\d+\.\d+\.\d+$/.test(manifest.version) && compareVersions(version, manifest.version) < 0) {
      throw new ReleaseError(
        `Version ${version} liegt unter der aktuellen Version ${manifest.version} in manifest.json – automatisches Downgrade auf ${branch} abgebrochen.`,
      );
    }
  }

  const { changed } = syncVersionFiles(root, version);
  if (changed.length > 0) {
    log(`Versionsdateien auf ${version} aktualisiert: ${changed.join(', ')}`);
  } else {
    log(`Versionsdateien entsprechen bereits ${version}.`);
  }
  return {
    version,
    updated: changed.length > 0,
    changed,
    reason: changed.length > 0 ? 'updated' : 'already-current',
  };
}

function getDirtyVersionFiles(root) {
  const out = git(['status', '--porcelain', '--', ...VERSION_FILES], root);
  if (!out) return [];
  const files = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const file = line.slice(3).trim();
    if (VERSION_FILES.includes(file)) files.push(file);
  }
  return files;
}

function restoreLocalTag(root, tag, state) {
  if (state.tagObjectType === 'tag') {
    git(
      ['-c', `user.name=${BOT_NAME}`, '-c', `user.email=${BOT_EMAIL}`, 'tag', '-f', '-a', tag, '-m', state.tagAnnotation || tag, state.tagSha],
      root,
      { allowFailure: true },
    );
  } else {
    git(['tag', '-f', tag, state.tagSha], root, { allowFailure: true });
  }
}

function publish({
  root = ROOT,
  tag,
  defaultBranch = DEFAULT_BRANCH,
  log = console.log,
  stepSummaryPath,
} = {}) {
  const version = versionFromTag(tag);
  const branch = defaultBranch || DEFAULT_BRANCH;
  const dirtyFiles = getDirtyVersionFiles(root);
  const state = resolveGitState(root, tag, branch);
  const tagExists = Boolean(state.tagSha);

  if (dirtyFiles.length === 0 && tagExists && state.tagSha === state.headSha) {
    log(`Keine Versionsänderung zu committen; Tag ${tag} zeigt bereits auf ${state.headSha.slice(0, 7)}.`);
    return { version, committed: false, tagAction: 'none', sha: state.headSha };
  }

  if (!state.defaultBranchSha || state.headSha !== state.defaultBranchSha || (tagExists && state.tagSha !== state.headSha)) {
    log(`Publish übersprungen: Arbeitsstand passt nicht zu ${branch} bzw. Tag ${tag}.`);
    return { version, committed: false, tagAction: 'skipped', sha: state.headSha };
  }

  let committed = false;
  let currentSha = state.headSha;
  let tagAction = 'none';

  if (dirtyFiles.length > 0) {
    git(['add', '--', ...dirtyFiles], root);
    git(
      ['-c', `user.name=${BOT_NAME}`, '-c', `user.email=${BOT_EMAIL}`, 'commit', '-m', `chore: Version auf ${version} erhöhen`],
      root,
    );
    const newSha = git(['rev-parse', 'HEAD'], root);
    try {
      git(['push', 'origin', `HEAD:refs/heads/${branch}`], root);
    } catch (err) {
      git(['reset', '--hard', state.headSha], root);
      if (!tagExists) {
        throw new ReleaseError(
          `Versions-Commit konnte nicht auf ${branch} gepusht werden (${err.message}). Bitte Workflow erneut über Actions → Release → Run workflow starten.`,
        );
      }
      log(`::warning::Versions-Commit konnte nicht auf ${branch} gepusht werden (${err.message}). Das ZIP trägt dennoch Version ${version}.`);
      return { version, committed: false, tagAction: 'push-failed', sha: state.headSha };
    }
    committed = true;
    currentSha = newSha;
    log(`Versions-Commit ${currentSha.slice(0, 7)} (${version}) auf ${branch} gepusht.`);
  }

  if (!tagExists) {
    git(['tag', tag, currentSha], root);
    git(['push', 'origin', `refs/tags/${tag}`], root);
    tagAction = 'created';
    log(`Tag ${tag} auf ${currentSha.slice(0, 7)} erstellt und gepusht.`);
  } else if (state.tagSha !== currentSha) {
    if (state.tagObjectType === 'tag') {
      git(
        ['-c', `user.name=${BOT_NAME}`, '-c', `user.email=${BOT_EMAIL}`, 'tag', '-f', '-a', tag, '-m', state.tagAnnotation || tag, currentSha],
        root,
      );
    } else {
      git(['tag', '-f', tag, currentSha], root);
    }
    try {
      git(['push', 'origin', '--force', `refs/tags/${tag}`], root);
      tagAction = 'moved';
      log(`Tag ${tag} auf ${currentSha.slice(0, 7)} verschoben.`);
    } catch (err) {
      restoreLocalTag(root, tag, state);
      tagAction = 'move-failed';
      log(
        `::warning::${branch} wurde auf ${version} aktualisiert, aber Tag ${tag} konnte nicht verschoben werden (${err.message}). ` +
          `Für künftige Releases empfiehlt sich Actions → Release → Run workflow.`,
      );
    }
  }

  if (stepSummaryPath && (committed || tagAction === 'created' || tagAction === 'moved')) {
    const lines = [`### Version ${version} (${tag})`, ''];
    if (committed) lines.push(`- Versions-Commit \`${currentSha.slice(0, 7)}\` auf \`${branch}\` gepusht`);
    if (tagAction === 'created') lines.push(`- Tag \`${tag}\` auf \`${currentSha.slice(0, 7)}\` erstellt`);
    if (tagAction === 'moved') lines.push(`- Tag \`${tag}\` auf \`${currentSha.slice(0, 7)}\` verschoben`);
    fs.appendFileSync(stepSummaryPath, `${lines.join('\n')}\n`);
  }

  return { version, committed, tagAction, sha: currentSha };
}

async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const root = deps.root || ROOT;
  const log = deps.log || ((line) => console.log(line));
  const setIdx = argv.indexOf('--set');
  if (setIdx >= 0) {
    const version = argv[setIdx + 1];
    if (!version) throw new ReleaseError('--set braucht eine Versionsnummer, z. B. --set 1.2.3.');
    const res = syncVersionFiles(root, version);
    log(res.changed.length > 0 ? `Aktualisiert: ${res.changed.join(', ')}` : `Bereits auf ${version}.`);
    return res;
  }

  const tag = env.RELEASE_TAG;
  if (!tag) throw new ReleaseError('RELEASE_TAG muss gesetzt sein.');

  if (argv.includes('--prepare')) {
    return prepare({
      root,
      tag,
      eventName: env.GITHUB_EVENT_NAME || '',
      defaultBranch: env.DEFAULT_BRANCH || DEFAULT_BRANCH,
      fetchRemote: deps.fetchRemote !== undefined ? deps.fetchRemote : true,
      log,
    });
  }

  if (argv.includes('--publish')) {
    return publish({
      root,
      tag,
      defaultBranch: env.DEFAULT_BRANCH || DEFAULT_BRANCH,
      log,
      stepSummaryPath: env.GITHUB_STEP_SUMMARY,
    });
  }

  throw new ReleaseError('Erwartet --set <version>, --prepare oder --publish.');
}

module.exports = {
  VERSION_FILES,
  BOT_NAME,
  BOT_EMAIL,
  DEFAULT_BRANCH,
  compareVersions,
  syncVersionFiles,
  resolveGitState,
  prepare,
  publish,
  main,
};

if (require.main === module) {
  main().catch((e) => {
    if (e instanceof ReleaseError) {
      console.error(`::error::${e.message}`);
      if (e.hint) console.error(e.hint);
    } else {
      console.error(e);
    }
    process.exit(1);
  });
}
