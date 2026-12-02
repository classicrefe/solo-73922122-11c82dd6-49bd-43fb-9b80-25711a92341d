'use strict';
// 出题状态机的单元测试：用假时钟 + 假音频验证需求里的每条规则。
// 运行：npm test（先由 tsconfig.test.json 把 src/engine.ts 编译到 test/build/）

const assert = require('node:assert/strict');
const { Engine } = require('./build/engine.js');

/** 假时钟 + 记录所有音频/载入指令的世界 */
function makeWorld(questionNames, gapSeconds = 3) {
  const log = [];
  let now = 0;
  const timers = [];
  const deps = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const t = { fn, at: now + ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (h) => {
      h.cleared = true;
    },
    loadMain: (i, bust) => log.push(['loadMain', i, bust]),
    playMainFromStart: () => log.push(['playMain']),
    pauseMain: () => log.push(['pauseMain']),
    playInsert: (i) => log.push(['playInsert', i]),
    stopInsert: () => log.push(['stopInsert']),
    onChange: () => {},
  };
  const engine = new Engine(deps, questionNames, gapSeconds);
  return {
    log,
    engine,
    /** 推进假时钟，沿途触发到期的定时器 */
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = timers
          .filter((t) => !t.cleared && t.at <= target)
          .sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        now = due.at;
        due.cleared = true;
        due.fn();
      }
      now = target;
    },
    countLog(name) {
      return log.filter((e) => e[0] === name).length;
    },
  };
}

/** 把当前题完整出完（两遍 + 留白），进入下一题 loading */
function finishCurrent(w) {
  const e = w.engine;
  if (e.state.kind === 'loading') e.audioReady();
  e.pressPlay();
  e.mainEnded(); // 第一遍完 → 留白
  w.advance(3000); // 留白结束 → 第二遍
  e.mainEnded(); // 第二遍完 → 推进题号
}

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok -', name);
  } catch (err) {
    console.error('  FAIL -', name);
    throw err;
  }
}

// 1. 正常流程：两遍 + 留足秒数，播完两遍才推进题号
test('正常出题：两遍之间留足设定秒数，播完两遍才推进题号', () => {
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  assert.deepEqual(w.log[0], ['loadMain', 0, false]);
  assert.equal(e.state.kind, 'loading');
  e.audioReady();
  assert.equal(e.state.kind, 'ready');
  e.pressPlay();
  assert.deepEqual(
    w.log.filter((x) => x[0] === 'playMain').length,
    1,
  );
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 1);
  e.mainEnded();
  assert.equal(e.state.kind, 'gap');
  w.advance(2999);
  assert.equal(e.state.kind, 'gap', '留白没留足就不得开播第二遍');
  w.advance(1);
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 2);
  assert.equal(e.currentIndex, 0, '两遍没播完不得推进题号');
  e.mainEnded();
  assert.equal(e.currentIndex, 1, '两遍播完才推进题号');
  assert.ok(e.asked.has('01.wav'));
  assert.equal(e.state.kind, 'loading');
  assert.deepEqual(w.log.at(-1), ['loadMain', 1, false]);
});

// 2. 播音中插播：接回时从被打断的那一遍开头重播
test('播音中插播：接回后从那一遍开头重播，流程继续', () => {
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  finishCurrent(w); // 出完 01.wav
  e.audioReady();
  e.pressPlay(); // 02.wav 第一遍
  const playsBefore = w.countLog('playMain');
  e.pressInsert(0); // 插播 01.wav
  assert.equal(e.state.kind, 'inserting');
  assert.deepEqual(w.log.at(-2), ['pauseMain']);
  assert.deepEqual(w.log.at(-1), ['playInsert', 0]);
  e.insertEnded();
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 1, '打断的是第一遍，接回重播第一遍');
  assert.equal(w.countLog('playMain'), playsBefore + 1, '主音频从头重播');
  e.mainEnded();
  assert.equal(e.state.kind, 'gap');
  w.advance(3000);
  assert.equal(e.state.pass, 2);
  e.mainEnded();
  assert.equal(e.currentIndex, 2);
});

// 3. 第二遍被打断：接回重播第二遍，播完本题才结束
test('第二遍播音中插播：接回重播第二遍，播完才推进', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w);
  e.audioReady();
  e.pressPlay();
  e.mainEnded(); // 第一遍完
  w.advance(3000); // 留白完 → 第二遍
  assert.equal(e.state.pass, 2);
  e.pressInsert(0);
  e.insertEnded();
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 2, '接回重播第二遍');
  e.mainEnded();
  assert.equal(e.state.kind, 'done');
});

// 4. 留白中插播：补完剩余时间
test('留白中插播：接回后补完留白剩余时间再播第二遍', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w); // 01.wav 已出
  e.audioReady();
  e.pressPlay();
  e.mainEnded(); // 进入 3000ms 留白
  w.advance(1200); // 留白过了 1.2s
  e.pressInsert(0); // 插播，剩 1800ms
  assert.equal(e.state.kind, 'inserting');
  assert.equal(e.gapRemainingMs, 1800, '留白剩余被冻结');
  w.advance(5000); // 插播播了多久都不影响留白剩余
  e.insertEnded();
  assert.equal(e.state.kind, 'gap');
  assert.equal(e.gapRemainingMs, 1800, '接回后补的是剩余时间，不是重新留白');
  w.advance(1799);
  assert.equal(e.state.kind, 'gap');
  w.advance(1);
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 2);
});

// 5. 插播中另选一题：切到新选的，接回位置仍按第一次插播前算
test('插播中另选一题：切到新题，接回位置不变', () => {
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出
  finishCurrent(w); // 02 已出
  e.audioReady();
  e.pressPlay(); // 03 第一遍
  e.pressInsert(0); // 第一次插播：快照 = 重播第一遍
  const pauses = w.countLog('pauseMain');
  e.pressInsert(1); // 插播中改选 02.wav
  assert.equal(e.state.kind, 'inserting');
  assert.equal(e.state.insertIndex, 1);
  assert.deepEqual(w.log.at(-1), ['playInsert', 1], '立即切到新选的题');
  assert.equal(w.countLog('pauseMain'), pauses, '第二次插播不再碰主音频');
  e.insertEnded();
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 1, '接回位置仍按第一次插播前算');
});

// 6. 坏录音：停在本题；换文件后重试；点播意图下重试成功自动开播
test('待出题录音打不开：停在本题，换文件重试', () => {
  const w = makeWorld(['bad.wav', '02.wav']);
  const e = w.engine;
  e.audioLoadFailed('文件损坏或不是有效的 WAV');
  assert.equal(e.state.kind, 'error');
  assert.equal(e.currentIndex, 0, '停在本题，不推进');
  e.pressPlay(); // error 状态下播放键无效
  assert.equal(e.state.kind, 'error');
  e.retry(); // 老师换好文件后重试
  assert.deepEqual(w.log.at(-1), ['loadMain', 0, true], '重试带 cache-bust 重新取文件');
  e.audioReady();
  assert.equal(e.state.kind, 'ready');
  e.pressPlay();
  assert.equal(e.state.kind, 'playing');
});

test('点播后才发现打不开：重试成功自动开播', () => {
  const w = makeWorld(['bad.wav']);
  const e = w.engine;
  e.pressPlay(); // 载入中点播：载好即播
  e.audioLoadFailed('404');
  assert.equal(e.state.kind, 'error');
  assert.equal(e.state.autoPlayOnRetry, true);
  e.retry();
  e.audioReady();
  assert.equal(e.state.kind, 'playing', '重试成功直接开播，不用老师再点一次');
  assert.equal(e.state.pass, 1);
});

// 7. 待播时插播：接回待播；插播文件坏了也能接回
test('待播时插播：接回待播状态；插播录音打不开也能接回', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w);
  e.audioReady(); // 02.wav 就绪未播
  e.pressInsert(0);
  e.insertEnded();
  assert.equal(e.state.kind, 'ready');
  e.pressInsert(0);
  e.insertFailed(); // 插播的录音打不开
  assert.equal(e.state.kind, 'ready', '照样接回原题');
  assert.ok(e.notice, '给出提示');
});

// 8. 刷新列表：按文件名保住当前题与已出记录
test('刷新题目列表：当前题按文件名对齐，已出记录保留', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出，正在载 02
  e.refreshList(['01.wav', '插班.wav', '02.wav']);
  assert.equal(e.currentIndex, 2, '当前题按文件名对齐到新位置');
  assert.ok(e.asked.has('01.wav'));
  assert.equal(e.state.kind, 'loading');
  e.refreshList(['01.wav']); // 02 被拿走了
  assert.equal(e.currentIndex, 0);
  assert.deepEqual(w.log.at(-1), ['loadMain', 0, false], '当前题变了就重新载入');
});

// 9. 全部出完后：状态 done；出完后补新题再刷新可继续
test('全部出完为 done；补题刷新后接着出', () => {
  const w = makeWorld(['01.wav']);
  const e = w.engine;
  finishCurrent(w);
  assert.equal(e.state.kind, 'done');
  e.refreshList(['01.wav', '02.wav']);
  assert.equal(e.state.kind, 'loading', '来了新题自动进入载入');
  assert.equal(e.currentIndex, 1);
});

console.log(`\n${passed} 个用例全部通过`);
