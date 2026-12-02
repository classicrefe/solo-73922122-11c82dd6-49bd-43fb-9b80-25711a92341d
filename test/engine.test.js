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
  let mainToken = 0;
  let insertToken = 0;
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
    loadMain: (name, bust, token) => {
      mainToken = token;
      log.push(['loadMain', name, bust, token]);
    },
    playMainFromStart: (token) => {
      if (token !== mainToken) return; // 和真实实现一样：旧代际的播放指令作废
      log.push(['playMain', token]);
    },
    pauseMain: () => log.push(['pauseMain']),
    playInsert: (name, token) => {
      insertToken = token;
      log.push(['playInsert', name, token]);
    },
    stopInsert: () => log.push(['stopInsert']),
    onChange: () => {},
  };
  const engine = new Engine(deps, questionNames, gapSeconds);
  return {
    log,
    engine,
    mainToken: () => mainToken,
    insertToken: () => insertToken,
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
    lastLog(name) {
      const hits = log.filter((e) => e[0] === name);
      return hits.at(-1);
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
  e.mainEnded(); // 第二遍完 → 选下一题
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
  assert.deepEqual(w.log[0].slice(0, 3), ['loadMain', '01.wav', false]);
  assert.equal(e.state.kind, 'loading');
  e.audioReady();
  assert.equal(e.state.kind, 'ready');
  e.pressPlay();
  assert.equal(w.countLog('playMain'), 1);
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
  assert.equal(e.currentIndex, 1, '播完两遍才推进到下一题');
  assert.equal(e.currentName, '02.wav');
  assert.ok(e.asked.has('01.wav'));
  assert.equal(e.state.kind, 'loading');
  assert.deepEqual(w.lastLog('loadMain').slice(0, 2), ['loadMain', '02.wav']);
});

// 2. 播音中插播：接回时从被打断的那一遍开头重播
test('播音中插播：接回后从那一遍开头重播，流程继续', () => {
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  finishCurrent(w); // 出完 01.wav
  e.audioReady();
  e.pressPlay(); // 02.wav 第一遍
  const playsBefore = w.countLog('playMain');
  e.pressInsert('01.wav');
  assert.equal(e.state.kind, 'inserting');
  assert.equal(e.state.insertName, '01.wav');
  assert.deepEqual(w.log.at(-2), ['pauseMain']);
  assert.deepEqual(w.log.at(-1).slice(0, 2), ['playInsert', '01.wav']);
  e.insertEnded();
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 1, '打断的是第一遍，接回重播第一遍');
  assert.equal(w.countLog('playMain'), playsBefore + 1, '主音频从头重播');
  e.mainEnded();
  assert.equal(e.state.kind, 'gap');
  w.advance(3000);
  assert.equal(e.state.pass, 2);
  e.mainEnded();
  assert.equal(e.currentName, '03.wav');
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
  e.pressInsert('01.wav');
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
  e.pressInsert('01.wav'); // 插播，剩 1800ms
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
  e.pressInsert('01.wav'); // 第一次插播：快照 = 重播第一遍
  const pauses = w.countLog('pauseMain');
  w.advance(200);
  e.pressInsert('02.wav'); // 插播中改选 02.wav（即便 01 已播完也不触发接回）
  assert.equal(e.state.kind, 'inserting');
  assert.equal(e.state.insertName, '02.wav');
  assert.deepEqual(w.lastLog('playInsert').slice(0, 2), ['playInsert', '02.wav'], '立即切到新选的题');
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
  assert.equal(e.currentName, 'bad.wav', '停在本题，不推进');
  e.pressPlay(); // error 状态下播放键无效
  assert.equal(e.state.kind, 'error');
  e.retry(); // 老师换好文件后重试
  assert.deepEqual(w.lastLog('loadMain').slice(0, 2), ['loadMain', 'bad.wav'], '重试仍取本题');
  assert.equal(w.lastLog('loadMain')[2], true, '重试带 cache-bust 重新取文件');
  e.audioReady(w.lastLog('loadMain')[3]);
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
  e.audioReady(w.lastLog('loadMain')[3]);
  assert.equal(e.state.kind, 'playing', '重试成功直接开播，不用老师再点一次');
  assert.equal(e.state.pass, 1);
});

// 7. 待播时插播：接回待播；插播文件坏了也能接回
test('待播时插播：接回待播状态；插播录音打不开也能接回', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w);
  e.audioReady(); // 02.wav 就绪未播
  e.pressInsert('01.wav');
  e.insertEnded();
  assert.equal(e.state.kind, 'ready');
  e.pressInsert('01.wav');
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
  e.refreshList(['01.wav']); // 02 被移走（尚未开播），且没有未出题
  assert.equal(e.state.kind, 'done', '没有未出题就进入全部出完');
  assert.equal(e.currentName, null);
  assert.ok(e.asked.has('01.wav'), '已出记录保留');
});

// 9. 全部出完后：状态 done；出完后补新题再刷新可继续
test('全部出完为 done；补题刷新后接着出', () => {
  const w = makeWorld(['01.wav']);
  const e = w.engine;
  finishCurrent(w);
  assert.equal(e.state.kind, 'done');
  e.refreshList(['01.wav', '02.wav']);
  assert.equal(e.state.kind, 'loading', '来了新题自动进入载入');
  assert.equal(e.currentName, '02.wav');
});

// ============ 刷新时的串题回归用例（本次修复重点） ============

// 10. 留白时本题被移走 → 不得跳到下一题
test('留白时把本题 WAV 移走再刷新：留在本题，补完留白并播第二遍', () => {
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出，当前 02
  e.audioReady();
  e.pressPlay();
  e.mainEnded(); // 02 第一遍完 → 留白
  w.advance(1000);
  assert.equal(e.state.kind, 'gap');
  e.refreshList(['01.wav', '03.wav']); // 老师把 02 移走了
  assert.equal(e.state.kind, 'gap', '仍在留白，不得跳到下一题');
  assert.equal(e.currentName, '02.wav', '本题仍按原录音');
  assert.equal(e.currentIndex, -1, '02 已不在名单里');
  assert.equal(e.gapRemainingMs, 2000, '留白剩余时间不变');
  w.advance(2000);
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 2, '继续播第二遍');
  e.mainEnded();
  assert.ok(e.asked.has('02.wav'), '按实际播的题（02）记已出');
  assert.equal(e.currentName, '03.wav', '下一题按最新名单找第一道未出题');
  assert.equal(e.state.kind, 'loading');
});

// 11. 播音中本题被移走：已载入录音播完这题，记实际播的题
test('播音中把本题 WAV 移走再刷新：用已载入录音播完，记实际播的题', () => {
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出，当前 02
  e.audioReady();
  e.pressPlay(); // 02 第一遍
  e.refreshList(['01.wav', '03.wav']);
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.currentName, '02.wav');
  e.mainEnded(); // 第一遍完
  assert.equal(e.state.kind, 'gap');
  w.advance(3000);
  assert.equal(e.state.pass, 2);
  e.mainEnded();
  assert.ok(e.asked.has('02.wav'), '只有两遍都播完才给实际播的题记已出');
  assert.ok(!e.asked.has('03.wav'), '没播过的下一题不得标已出');
  assert.equal(e.currentName, '03.wav');
});

// 12. 本题还没开播就被移走：选最新名单第一道未出题，不显示上一题
test('待播时把本题 WAV 移走再刷新：不跳到下一题，改为选第一道未出题', () => {
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出，02 载入完成但老师还没点播
  e.audioReady();
  assert.equal(e.state.kind, 'ready');
  e.refreshList(['01.wav', '03.wav']); // 02 被移走
  assert.equal(e.state.kind, 'loading', '没开播的题被移走，改为载入下一道未出题');
  assert.equal(e.currentName, '03.wav');
  assert.deepEqual(w.lastLog('loadMain').slice(0, 2), ['loadMain', '03.wav']);
  assert.ok(!e.asked.has('02.wav'), '没播过不得记已出');
  assert.ok(!e.asked.has('03.wav'), '没播过的下一题不得标已出');
});

// 13. 本题开播后文件被移走，刷新时载入失败：停在本题提示放回同名文件
test('开播后本题被移走且刷新触发载入失败：停在本题等放回同名文件', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出
  e.pressPlay(); // 02 载入中点播（之后刷新会重载）
  // 确保开播：先载好并播放第一遍
  e.audioReady();
  e.pressPlay();
  assert.equal(e.state.kind, 'playing');
  // 老师移走 02 后刷新：播音中继续，已载入的录音可播完
  e.refreshList(['01.wav', '03.wav']);
  assert.equal(e.currentName, '02.wav');
  e.mainEnded();
  assert.equal(e.state.kind, 'gap');
  e.refreshList(['01.wav', '03.wav', '04.wav']);
  assert.equal(e.state.kind, 'gap', '刷新不影响进行中的留白');
  // 若此时已载入的音频出错（例如文件真的没了），停在本题
  e.audioLoadFailed('404');
  assert.equal(e.state.kind, 'error');
  assert.equal(e.currentName, '02.wav', '停在原题，提示放回同名文件');
  e.retry();
  assert.deepEqual(w.lastLog('loadMain').slice(0, 2), ['loadMain', '02.wav']);
  assert.equal(w.lastLog('loadMain')[2], true, '重试带 cache-bust');
});

// 14. 插播中刷新：横幅与实际录音一致；刷新后仍接回首次打断的位置
test('插播中刷新列表：横幅按实际插播文件，接回位置仍按首次打断', () => {
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出
  e.audioReady();
  e.pressPlay(); // 02 第一遍
  e.mainEnded(); // 留白
  w.advance(800); // 剩 2200
  e.pressInsert('01.wav'); // 打断留白，剩 2200
  assert.equal(e.state.insertName, '01.wav');
  assert.equal(e.gapRemainingMs, 2200);
  // 刷新：在 01 前面插入新文件（新文件未出，不影响已出名单）
  e.refreshList(['00.wav', '01.wav', '02.wav', '03.wav']);
  assert.equal(e.state.kind, 'inserting');
  assert.equal(e.state.insertName, '01.wav', '横幅仍是实际载入的插播文件');
  assert.equal(e.gapRemainingMs, 2200, '接回位置仍按第一次插播前的留白剩余');
  assert.equal(e.resume.kind, 'gap');
  e.insertEnded();
  assert.equal(e.state.kind, 'gap');
  assert.equal(e.gapRemainingMs, 2200);
  w.advance(2200);
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 2);
});

// 15. 插播中刷新把插播文件移走：横幅仍显示实际播的文件，不串成别的题
test('插播中把插播文件移走再刷新：横幅仍显示实际录音，播完接回不变', () => {
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出
  finishCurrent(w); // 02 已出
  e.audioReady();
  e.pressPlay(); // 03 第一遍
  e.pressInsert('01.wav');
  assert.equal(e.state.insertName, '01.wav');
  e.refreshList(['02.wav', '03.wav']); // 把插播用的 01 移走
  assert.equal(e.state.kind, 'inserting', '插播继续播完');
  assert.equal(e.state.insertName, '01.wav', '横幅不会指向别的文件');
  assert.equal(e.resume.kind, 'replayPass');
  e.insertEnded();
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 1, '接回首次打断的第 1 遍');
});

// 16. 插播中刷新把插播文件移走，插播音频随后出错：接回首次打断位置
test('插播音频在刷新后出错：接回首次打断的位置', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出
  e.audioReady();
  e.pressPlay();
  e.mainEnded();
  w.advance(1200); // 留白剩 1800
  e.pressInsert('01.wav');
  e.refreshList(['02.wav']);
  assert.equal(e.state.kind, 'inserting');
  e.insertFailed(); // 插播文件已被移走，播放出错
  assert.equal(e.state.kind, 'gap');
  assert.equal(e.gapRemainingMs, 1800, '接回首次打断的留白剩余');
  assert.ok(e.notice);
});

// 17. 下一题按最新名单找第一道未出题：排到本题前的新文件也能出
test('下一题按最新名单找第一道未出题：排到前面的新文件也能出', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出
  // 在 01 前插入新题 00.wav
  e.refreshList(['00.wav', '01.wav', '02.wav']);
  assert.equal(e.currentName, '02.wav', '当前题仍是 02（还没开播，名字不变）');
  // 播完这道当前题（02）时应按最新名单选第一道未出题 → 00.wav
  e.audioReady();
  e.pressPlay();
  e.mainEnded();
  w.advance(3000);
  e.mainEnded();
  assert.ok(e.asked.has('02.wav'));
  assert.equal(e.currentName, '00.wav', '排在本题前的新文件也能出');
});

// 18. 迟到事件不能串题：旧载入的 token 事件被丢弃
test('旧载入的迟到事件按令牌丢弃，不污染新题', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  const oldToken = w.mainToken();
  finishCurrent(w); // 01 已出，loadMain(02) 换了新令牌
  assert.notEqual(w.mainToken(), oldToken);
  e.audioReady(oldToken); // 旧载入迟到成功回调
  assert.equal(e.state.kind, 'loading', '旧代际事件被丢弃');
  assert.equal(e.currentName, '02.wav');
  e.audioReady(w.mainToken());
  assert.equal(e.state.kind, 'ready');
  // 迟到的“播完”也不能推进/记已出
  e.pressPlay();
  e.mainEnded(oldToken);
  assert.equal(e.state.kind, 'playing', '旧代际 ended 被丢弃');
  e.mainEnded(w.mainToken());
  assert.equal(e.state.kind, 'gap');
});

// 19. 两遍中间刷新不打断留白计时
test('留白中反复刷新：状态与剩余时间不变，刷新后照常接第二遍', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w);
  e.audioReady();
  e.pressPlay();
  e.mainEnded();
  w.advance(500); // 剩 2500
  e.refreshList(['01.wav', '02.wav', '03.wav']);
  assert.equal(e.state.kind, 'gap');
  assert.equal(e.gapRemainingMs, 2500);
  e.refreshList(['01.wav', '02.wav']);
  assert.equal(e.state.kind, 'gap');
  assert.equal(e.gapRemainingMs, 2500);
  w.advance(2500);
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 2);
});

// 20. 本题改名后刷新（旧名消失）：还没开播 → 按最新名单选第一道未出题
test('本题改名后刷新：旧名消失且未开播，按最新名单选第一道未出题', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出，当前 02 待播
  e.audioReady();
  e.refreshList(['01.wav', '02-改名.wav']);
  assert.equal(e.state.kind, 'loading');
  assert.equal(e.currentName, '02-改名.wav', '最新名单里第一道未出题');
});

// 21. 已出记录不因文件暂时移走而丢失：放回来仍是已出
test('已出题暂时移走再放回：刷新后仍记已出，不重复出题', () => {
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出，当前 02
  e.audioReady();
  e.pressPlay();
  e.mainEnded();
  w.advance(3000);
  e.mainEnded(); // 02 已出，当前 03
  e.refreshList(['02.wav', '03.wav']); // 01 暂时移走
  assert.ok(e.asked.has('01.wav'), '暂时移走不丢已出记录');
  assert.equal(e.currentName, '03.wav');
  e.refreshList(['01.wav', '02.wav', '03.wav']); // 01 放回
  assert.ok(e.asked.has('01.wav'));
  assert.equal(e.currentName, '03.wav', '不会回到已出题');
});

// 22. 插播中本题被移走：已开播过的题接回原题继续，未开播的按最新名单选下一题
test('插播中本题被移走再刷新：已开播的接回原题，未开播的改为选第一道未出题', () => {
  // 已开播（留白中）→ 插播 → 刷新移走本题 → 接回原题留白
  const w = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出，当前 02
  e.audioReady();
  e.pressPlay();
  e.mainEnded(); // 02 第一遍完，留白 3s
  w.advance(1000); // 剩 2s
  e.pressInsert('01.wav');
  assert.equal(e.gapRemainingMs, 2000);
  e.refreshList(['01.wav', '03.wav']); // 02 被移走
  assert.equal(e.state.kind, 'inserting');
  assert.equal(e.state.insertName, '01.wav');
  e.insertEnded();
  assert.equal(e.state.kind, 'gap', '已开播的题接回原题，不跳到下一题');
  assert.equal(e.currentName, '02.wav');
  assert.equal(e.gapRemainingMs, 2000, '补完首次打断的留白剩余');
  w.advance(2000);
  assert.equal(e.state.kind, 'playing');
  assert.equal(e.state.pass, 2);
  e.mainEnded();
  assert.ok(e.asked.has('02.wav'));
  assert.equal(e.currentName, '03.wav', '播完后按最新名单选下一道未出题');

  // 未开播（ready）→ 插播 → 刷新移走本题 → 接回时按最新名单选下一题
  const w2 = makeWorld(['01.wav', '02.wav', '03.wav']);
  const e2 = w2.engine;
  finishCurrent(w2); // 01 已出，当前 02
  e2.audioReady(); // 02 就绪未播
  e2.pressInsert('01.wav');
  e2.refreshList(['01.wav', '03.wav']); // 02 被移走
  assert.equal(e2.state.kind, 'inserting');
  e2.insertEnded();
  assert.equal(e2.state.kind, 'loading', '没开播且被移走 → 改为载入下一道未出题');
  assert.equal(e2.currentName, '03.wav');
  assert.ok(!e2.asked.has('02.wav'), '没播过不得记已出');
});

// 23. 已开播的题重试失败后再刷新：仍停在原题，不会误跳到下一题
test('已开播的题重试又失败：刷新时仍停在原题（保留已开播事实）', () => {
  const w = makeWorld(['01.wav', '02.wav']);
  const e = w.engine;
  finishCurrent(w); // 01 已出
  e.audioReady();
  e.pressPlay(); // 02 第一遍开始（已开播）
  e.mainEnded(); // 留白
  w.advance(3000);
  e.mainEnded(); // 02 播完 → 03 之类，这里 02 是最后一题
  assert.equal(e.state.kind, 'done');
  // 重新构造：已开播后重试失败
  const w2 = makeWorld(['bad.wav', '02.wav']);
  const e2 = w2.engine;
  e2.audioReady();
  e2.pressPlay();
  e2.mainEnded(); // 第一遍播完，进入留白（已开播）
  w2.advance(3000);
  e2.mainEnded(); // 第二遍播完 → 已出
  // 让“本题已出、下一题载入失败、重试再失败”的路径不适用；改为直接测中途坏
  const w3 = makeWorld(['01.wav', '02.wav']);
  const e3 = w3.engine;
  finishCurrent(w3); // 01 已出，02 载入中
  e3.audioReady();
  e3.pressPlay(); // 02 第一遍（已开播）
  e3.audioLoadFailed('中途坏了');
  assert.equal(e3.state.kind, 'error');
  e3.retry(); // 重试又失败
  e3.audioLoadFailed('还是坏');
  assert.equal(e3.state.kind, 'error');
  e3.refreshList(['01.wav', '02.wav', '03.wav']);
  assert.equal(e3.state.kind, 'error', '已开播的题刷新后仍停在原题');
  assert.equal(e3.currentName, '02.wav');
});

console.log(`\n${passed} 个用例全部通过`);
