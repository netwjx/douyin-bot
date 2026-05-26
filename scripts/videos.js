#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sendCommand } = require('./chrome-cdp-bridge');

const PAGE_READY_TIMEOUT_MS = 30000;
const FEED_RETRY_COUNT = 20;
const FEED_RETRY_DELAY_MS = 2000;
const RAW_LOG_FILE_NAME = 'videos-raw-latest.json';
const STATE_FILE_NAME = 'state.json';

let cachedState;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getTodayDateText() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function toTsvValue(value) {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value).replace(/[\t\r\n]+/g, ' ').trim();
}

function loadLatestRawFeedResult() {
  const rawLogPath = path.join(__dirname, RAW_LOG_FILE_NAME);
  if (!fs.existsSync(rawLogPath)) {
    throw new Error(`Latest raw file not found: ${rawLogPath}`);
  }

  let parsed;
  try {
    const raw = fs.readFileSync(rawLogPath, 'utf8');
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse latest raw file: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!parsed || !Array.isArray(parsed.awemeList)) {
    throw new Error(`Invalid latest raw feed result in ${rawLogPath}`);
  }

  return parsed;
}

function state(patch) {
  const statePath = path.join(__dirname, STATE_FILE_NAME);

  if (cachedState === undefined) {
    if (!fs.existsSync(statePath)) {
      cachedState = {};
    } else {
      try {
        const raw = fs.readFileSync(statePath, 'utf8');
        const parsed = JSON.parse(raw);
        cachedState = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        cachedState = {};
      }
    }
  }

  if (patch === undefined) {
    return cachedState;
  }

  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('state(patch) requires a plain object.');
  }

  cachedState = {
    ...cachedState,
    ...patch,
  };
  fs.writeFileSync(statePath, `${JSON.stringify(cachedState, null, 2)}\n`, 'utf8');
  return cachedState;
}

function isSameLocalDay(timestampMs, nowMs) {
  if (!Number.isFinite(timestampMs)) {
    return false;
  }

  const a = new Date(timestampMs);
  const b = new Date(nowMs);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}


function isTargetUrl(url, expectedUrl) {
  return typeof url === 'string' && typeof expectedUrl === 'string' && url.startsWith(expectedUrl);
}

async function evaluate(sessionId, expression) {
  const result = await sendCommand('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, { sessionId });

  if (result.exceptionDetails) {
    const description = result.exceptionDetails.text || JSON.stringify(result.exceptionDetails);
    throw new Error(`Runtime.evaluate failed: ${description}`);
  }

  if (!result.result) {
    return undefined;
  }

  if (Object.prototype.hasOwnProperty.call(result.result, 'value')) {
    return result.result.value;
  }

  if (result.result.type === 'undefined') {
    return undefined;
  }

  throw new Error(`Runtime.evaluate returned a non-serializable value (${result.result.type || 'unknown'}).`);
}

async function findOrCreateTarget(url, background = true) {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new Error('findOrCreateTarget requires a non-empty url.');
  }

  const targets = await sendCommand('Target.getTargets');
  const targetInfos = Array.isArray(targets.targetInfos) ? targets.targetInfos : [];
  const existing = targetInfos.find((targetInfo) => targetInfo.type === 'page' && isTargetUrl(targetInfo.url, url));

  if (existing) {
    if (!background) {
      await sendCommand('Target.activateTarget', { targetId: existing.targetId }).catch(() => {});
    }
    return { targetId: existing.targetId, existed: true };
  }

  const created = await sendCommand('Target.createTarget', {
    url,
    background,
  });
  if (!created || typeof created.targetId !== 'string' || created.targetId.trim() === '') {
    throw new Error('Target.createTarget did not return a targetId.');
  }

  return { targetId: created.targetId, existed: false };
}

async function withReadyTargetPage(options = {}, runBusiness) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('withReadyTargetPage requires an options object as first argument.');
  }

  if (typeof runBusiness !== 'function') {
    throw new Error('withReadyTargetPage requires a callback function as second argument.');
  }

  const { url } = options;
  if (typeof url !== 'string' || url.trim() === '') {
    throw new Error('withReadyTargetPage options.url is required and must be a non-empty string.');
  }

  const background = options.background === undefined ? true : Boolean(options.background);
  const { targetId, existed } = await findOrCreateTarget(url, background);
  const attachment = await sendCommand('Target.attachToTarget', {
    targetId,
    flatten: true,
  });

  if (!attachment || typeof attachment.sessionId !== 'string' || attachment.sessionId.trim() === '') {
    throw new Error('Target.attachToTarget did not return a sessionId.');
  }

  const { sessionId } = attachment;

  try {
    if(!existed){
      const startedAt = Date.now();
      while (Date.now() - startedAt < PAGE_READY_TIMEOUT_MS) {
        const pageState = await evaluate(
          sessionId,
          '({ href: globalThis.location ? globalThis.location.href : "", readyState: document.readyState })'
        );

        if (pageState && pageState.readyState === 'complete') {
          break;
        }

        await sleep(500);
      }
    }

    return await runBusiness({ sessionId, existed, targetId, url, background });
  } finally {
    await sendCommand('Target.detachFromTarget', { sessionId }).catch(() => {});
  }
}

function buildFeedExpression(refreshIndex) {
  const refreshIndexValue = Number.isInteger(refreshIndex) && refreshIndex > 0 ? refreshIndex : 1;

  return `
    (async () => {
      const chunk = globalThis.webpackChunkdouyin_web;
      if (!Array.isArray(chunk)) {
        throw new Error('webpackChunkdouyin_web is not available on this page.');
      }

      const mod = await new Promise((resolve, reject) => {
        const chunkId = 'copilot_feed_' + Date.now() + '_' + Math.random().toString(16).slice(2);

        try {
          chunk.push([[chunkId], {}, (require) => {
            try {
              resolve(require('167589'));
            } catch (error) {
              reject(error);
            }
          }]);
        } catch (error) {
          reject(error);
        }
      });

      if (!mod || typeof mod.fetchHomeModuleFeed !== 'function') {
        throw new Error('fetchHomeModuleFeed is not available.');
      }
      // https://www.douyin.com/aweme/v2/web/module/feed/
      const data = await mod.fetchHomeModuleFeed({
        moduleId: 3003101,
        referType: 10,
        count: 20,
        seoFlag: 0,
        refreshIndex: ${refreshIndexValue},
        liteType: 0,
        useV2: 1,
        discoverTaskOptimize: 0,
        tagId: '',
        activeId: '',
        isActiveTab: false,
        timeout: 0,
      });

      return data;
    })()
  `;
}

async function fetchVideos(sessionId, resumeFromToday) {
  let lastError = null;
  let { lastRefreshIndex = 0, lastRefreshIndexTime = 0 } = state();

  if (!resumeFromToday || !isSameLocalDay(lastRefreshIndexTime, Date.now())) {
    lastRefreshIndex = 0;
  }

  for (let attempt = 1; attempt <= FEED_RETRY_COUNT; attempt += 1) {
    try {
      lastRefreshIndex += 1;
      lastRefreshIndexTime = Date.now();
      state({ lastRefreshIndex, lastRefreshIndexTime });

      const expression = buildFeedExpression(lastRefreshIndex);
      const result = await evaluate(sessionId, expression);
      const rawLogPath = path.join(__dirname, RAW_LOG_FILE_NAME);
      fs.writeFileSync(rawLogPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

      return result;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt === FEED_RETRY_COUNT) {
        break;
      }
      await sleep(FEED_RETRY_DELAY_MS);
    }
  }

  throw new Error(`Failed to fetch feed from page. ${lastError ? lastError.message : 'Unknown error.'}`);
}

function createTsvObjectGenerator(items, defineColumns) {
  if (!Array.isArray(items)) {
    throw new Error('createTsvObjectGenerator(items, defineColumns) requires an array as first argument.');
  }
  if (typeof defineColumns !== 'function') {
    throw new Error('createTsvObjectGenerator(items, defineColumns) requires a function as second argument.');
  }

  const columns = [];
  const rows = [];

  for (let rowIndex = 0; rowIndex < items.length; rowIndex += 1) {
    const item = items[rowIndex];
    const rowValues = [];
    let colIndex = 0;

    const col = (header, key, value) => {
      if (typeof header !== 'string' || header.trim() === '') {
        throw new Error(`col(header, key, value): invalid header at row ${rowIndex + 1}.`);
      }
      if (typeof key !== 'string' || key.trim() === '') {
        throw new Error(`col(header, key, value): invalid key at row ${rowIndex + 1}.`);
      }

      if (rowIndex === 0) {
        columns.push({ header, key });
      } else {
        const expected = columns[colIndex];
        if (!expected || expected.header !== header || expected.key !== key) {
          throw new Error(
            `Column mismatch at row ${rowIndex + 1}, column ${colIndex + 1}. Expected (${expected ? `${expected.header}, ${expected.key}` : 'none'}), got (${header}, ${key}).`
          );
        }
      }

      rowValues.push(value);
      colIndex += 1;
    };
    const opt = { skipLine: false };
    defineColumns(item, col, opt, rowIndex);
    if(opt.skipLine) {
      continue
    }

    if (rowIndex > 0 && colIndex !== columns.length) {
      throw new Error(`Column count mismatch at row ${rowIndex + 1}. Expected ${columns.length}, got ${colIndex}.`);
    }

    rows.push(rowValues);
  }

  return {
    getColumns() {
      return columns.map((c) => c.header).join('\t');
    },
    getRows() {
      return rows.map((rowValues) => rowValues.map((value) => toTsvValue(value)).join('\t'));
    },
    getArray() {
      return rows.map((rowValues) => {
        const obj = {};
        for (let i = 0; i < columns.length; i += 1) {
          obj[columns[i].key] = rowValues[i];
        }
        return obj;
      });
    },
    get length(){
      return rows.length;
    }
  };
}

function appendVideosToDailyTsv(columns, rows) {
  const dataDir = path.join(__dirname, '..', 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const filePath = path.join(dataDir, `videos-${getTodayDateText()}.tsv`);
  const dataRows = Array.isArray(rows) ? rows : [];

  const hasFile = fs.existsSync(filePath);
  const existingSize = hasFile ? fs.statSync(filePath).size : 0;
  const chunks = [];

  if ((!hasFile || existingSize === 0) && typeof columns === 'string' && columns.length > 0) {
    chunks.push(`${columns}\n`);
  }

  if (dataRows.length > 0) {
    chunks.push(`${dataRows.join('\n')}\n`);
  }

  if (chunks.length > 0) {
    fs.appendFileSync(filePath, chunks.join(''), 'utf8');
  }

  return filePath;
}

async function main() {
  const useLatest = process.argv.includes('--latest');

  await withReadyTargetPage({
    url: 'https://www.douyin.com/jingxuan',
    background: true,
  }, async ({ sessionId, existed }) => {
    const result = useLatest
      ? loadLatestRawFeedResult()
      : await fetchVideos(sessionId, existed);
    const awemeList = Array.isArray(result?.awemeList) ? result.awemeList : [];
    const tsv = createTsvObjectGenerator(awemeList, (v, col, opt, i) => {
      if(v.cellRoom) {
        opt.skipLine = true;
        return;
      }
      col('标题', 'title', v.itemTitle || v.desc?.replace(/#.+/, ''));
      col('简介', 'desc', v.chapterInfo?.chapterAbstract);
      col('作者', 'author', v.authorInfo?.nickname);
      col(
        '标签',
        'videoTag',
        String(v.caption || '').split(/\s*#/).concat(
          (Array.isArray(v.videoTag) ? v.videoTag : []).map((t) => t.tagName)
        ).filter((t) => t).join()
      );
      col('时长', 'duration', v.video?.duration);
      col('发布时间', 'createTime', v.createTime);
      col('点赞数', 'diggCount', v.stats?.diggCount);
      col('评论数', 'commentCount', v.stats?.commentCount);
      col('分享数', 'shareCount', v.stats?.shareCount);
      col('收藏数', 'collectCount', v.stats?.collectCount);
      col('转发数', 'forwardCount', v.stats?.forwardCount);
      col('推荐数', 'recommendCount', v.stats?.recommendCount);
      col('下载数', 'downloadCount', v.stats?.downloadCount);
      col('id', 'id', v.awemeId);
    });
    const columns = tsv.getColumns();
    const rows = tsv.getRows();
    const tsvPath = appendVideosToDailyTsv(columns, rows);
    console.log(columns);
    console.log(rows.join('\n'));
    console.log('');
    console.log(`获取成功, 共${tsv.length} 条视频, 已记录到历史文件 ${tsvPath}`);
  });
  process.exit(0);
}

module.exports = {
  withReadyTargetPage,
  evaluate,
  state,
  createTsvObjectGenerator,
  toTsvValue,
};

if (require.main === module) {
  main().catch((err) => {
    console.error('[videos] Failed:', err instanceof Error ? err.stack || err.message : String(err));
    process.exit(1);
  });
}

