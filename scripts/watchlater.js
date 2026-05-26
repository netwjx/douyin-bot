#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { withReadyTargetPage, evaluate } = require('./videos');

const MIN_DELAY_MS = 2000;
const MAX_DELAY_MS = 4000;
const RECENT_TSV_FILE_LIMIT = 10;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomIntInclusive(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function listRecentTsvPaths(limit = RECENT_TSV_FILE_LIMIT) {
  const dataDir = path.join(__dirname, '..', 'data');
  if (!fs.existsSync(dataDir)) {
    return [];
  }

  const entries = fs.readdirSync(dataDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .map((name) => {
      const match = /^videos-(\d{4}-\d{2}-\d{2})\.tsv$/.exec(name);
      return match ? { name, date: match[1] } : null;
    })
    .filter((item) => item)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, limit)
    .map((item) => path.join(dataDir, item.name));

  return files;
}

function loadRecentTsvStores(limit = RECENT_TSV_FILE_LIMIT) {
  const paths = listRecentTsvPaths(limit);
  const stores = [];

  for (const filePath of paths) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }

    const header = lines[0] || '';
    const columns = header ? header.split('\t') : [];
    const idColumnIndex = columns.findIndex((name) => name.trim().toLowerCase() === 'id');
    stores.push({
      filePath,
      lines,
      idColumnIndex,
    });
  }

  return stores;
}

function removeIdFromRecentTsvStores(videoId, stores) {
  if (!Array.isArray(stores) || stores.length === 0) {
    return { filePath: '', removed: 0, reason: 'no-recent-files' };
  }

  for (const store of stores) {
    if (!Array.isArray(store.lines) || store.lines.length === 0) {
      continue;
    }
    if (!Number.isInteger(store.idColumnIndex) || store.idColumnIndex < 0) {
      continue;
    }

    let matchedRowIndex = -1;
    for (let i = 1; i < store.lines.length; i += 1) {
      const line = store.lines[i];
      if (!line) {
        continue;
      }

      if (store.idColumnIndex === 0) {
        if (line.startsWith(`${videoId}\t`)) {
          matchedRowIndex = i;
          break;
        }
      } else if (line.includes(`\t${videoId}`)) {
        matchedRowIndex = i;
        break;
      }
    }

    if (matchedRowIndex > 0) {
      store.lines.splice(matchedRowIndex, 1);
      fs.writeFileSync(store.filePath, `${store.lines.join('\n')}\n`, 'utf8');
      return { filePath: store.filePath, removed: 1, reason: 'ok' };
    }
  }

  return { filePath: '', removed: 0, reason: 'id-not-found' };
}

function normalizeIds(args) {
  if (!Array.isArray(args)) {
    return [];
  }

  const dedup = new Set();
  for (const raw of args) {
    if (typeof raw !== 'string') {
      continue;
    }

    const id = raw.trim();
    if (!/^\d+$/.test(id)) {
      throw new Error(`Invalid video id: ${raw}`);
    }

    dedup.add(id);
  }

  return [...dedup];
}

async function addToWatchLater(sessionId, videoId) {
  const expression = `
    (async () => {
      const chunk = globalThis.webpackChunkdouyin_web;
      if (!Array.isArray(chunk)) {
        throw new Error('webpackChunkdouyin_web is not available on this page.');
      }

      const mod = await new Promise((resolve, reject) => {
        const chunkId = 'copilot_watchlater_' + Date.now() + '_' + Math.random().toString(16).slice(2);
        try {
          chunk.push([[chunkId], {}, (require) => {
            try {
              resolve(require('920721'));
            } catch (error) {
              reject(error);
            }
          }]);
        } catch (error) {
          reject(error);
        }
      });

      const api = mod && typeof mod.ih === 'function'
        ? mod
        : mod && mod.default && typeof mod.default.ih === 'function'
          ? mod.default
          : null;

      if (!api || typeof api.ih !== 'function') {
        throw new Error('Module 920721.ih is not available.');
      }

      const payload = {
        actionType: 1,
        itemToPlayinfo: {
          [${JSON.stringify(videoId)}]: {
            play_duration: 0,
            loop_status: 0,
          },
        },
      };
      // https://www-hj.douyin.com/aweme/v1/web/watchlater/upsert/
      const ret = await api.ih(payload);
      return {
        ok: true,
        videoId: ${JSON.stringify(videoId)},
        response: ret,
      };
    })()
  `;
  return evaluate(sessionId, expression);
}

async function main() {
  const ids = normalizeIds(process.argv.slice(2));
  if (ids.length === 0) {
    throw new Error('Usage: node scripts/watchlater.js <videoId...>');
  }

  await withReadyTargetPage({
    url: 'https://www.douyin.com/jingxuan',
    background: true,
  }, async ({ sessionId }) => {
    let addedCount = 0;
    let removedCount = 0;
    const recentTsvStores = loadRecentTsvStores(RECENT_TSV_FILE_LIMIT);

    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      await addToWatchLater(sessionId, id);
      addedCount += 1;
      console.log(`已添加到稍后再看: ${id}`);

      const removed = removeIdFromRecentTsvStores(id, recentTsvStores);
      removedCount += removed.removed;

      if (i < ids.length - 1) {
        const delay = randomIntInclusive(MIN_DELAY_MS, MAX_DELAY_MS);
        await sleep(delay);
      }
    }
    console.log('');
    console.log(`处理完成: 成功添加 ${addedCount} 条, 成功移除 ${removedCount} 条历史`);
  });

  process.exit(0);
}

module.exports = {
  normalizeIds,
  addToWatchLater,
  listRecentTsvPaths,
  loadRecentTsvStores,
  removeIdFromRecentTsvStores,
};

if (require.main === module) {
  main().catch((err) => {
    console.error('[watchlater] Failed:', err instanceof Error ? err.stack || err.message : String(err));
    process.exit(1);
  });
}
