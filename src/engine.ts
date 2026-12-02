// 课堂听写台 —— 出题流程状态机。
// 纯逻辑，不碰 DOM / Audio / 真实定时器，全部通过 EngineDeps 注入，方便单测。
//
// 规则（来自需求）：
//  1. 每题播两遍，两遍之间留白至少 gapSeconds 秒；播完两遍才推进题号。
//  2. 出题中可插播一道“已出过的”题，插播只播一遍。
//  3. 插播结束接回原题：
//     - 打断的是播音 → 从被打断的那一遍开头重播；
//     - 打断的是留白 → 补完留白剩余时间再播第二遍。
//  4. 插播中另选一题 → 立即切到新选的题，接回位置仍按第一次插播前算。
//  5. 待出题的录音打不开 → 停在本题，老师换好文件后点“重试”。
//  6. 刷新题目列表时，题目身份一律按“文件名”对齐，不用数组下标：
//     - 本题仍在名单里 → 保持原状态继续（播音遍次 / 留白剩余时间都不变）；
//     - 本题已开播但文件被移走 → 继续用已载入的录音，播完两遍后按实际播的题记“已出”；
//     - 本题还没开播就被移走 → 按最新名单找第一道未出题出；
//     - 插播中断/切换时横幅和播放都以当前实际载入的插播文件名为准，接回位置不变；
//     - 下一题永远按最新名单里的第一道“未出”题来选（排在本题前的新文件也能出）。
//
// 所有异步音频回调都带一个代际令牌（token）：旧的载入/播放事件回来时直接丢弃，
// 避免刷新列表、切换插播后旧事件污染新状态。

export type Pass = 1 | 2;

export type EngineState =
  | { kind: 'loading' } // 正在载入本题录音
  | { kind: 'ready' } // 录音就绪，等老师点播
  | { kind: 'playing'; pass: Pass } // 正在播第几遍
  | { kind: 'gap' } // 两遍之间的留白中
  | { kind: 'inserting'; insertName: string } // 插播中（本题暂停），记实际载入的插播文件
  | { kind: 'error'; message: string; autoPlayOnRetry: boolean } // 本题录音打不开
  | { kind: 'done' }; // 全部出完（没有未出的题）

// 插播结束后要接回的位置（在第一次插播时拍快照，插播中再选题不改快照）
export type ResumePoint =
  | { kind: 'ready' } // 打断时本题还没开播 → 回到待播
  | { kind: 'replayPass'; pass: Pass } // 打断的是播音 → 那一遍从头重播
  | { kind: 'gap'; remainingMs: number } // 打断的是留白 → 补完剩余时间
  | { kind: 'error'; message: string; autoPlayOnRetry: boolean } // 打断时本题处于打不开状态
  | { kind: 'done' }; // 打断时已全部出完

export interface EngineDeps {
  /** 载入名为 name 的主音频；cacheBust 用于“换文件重试”时绕过缓存；token 用于丢弃旧回调 */
  loadMain(name: string, cacheBust: boolean, token: number): void;
  /** 主音频从头开始播；token 用于丢弃旧载入的播放指令 */
  playMainFromStart(token: number): void;
  pauseMain(): void;
  /** 播插播文件 name，只播一遍；token 用于识别切换后的旧事件 */
  playInsert(name: string, token: number): void;
  stopInsert(): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
  onChange(): void;
}

export class Engine {
  /** 题目（WAV 文件名），按出题顺序 */
  questions: string[] = [];
  /** 当前题文件名；全部出完时为 null。题目身份只认文件名，不认下标 */
  currentName: string | null = null;
  /** 已出过的题（按文件名记），只有它们能被插播 */
  asked: Set<string> = new Set();
  state: EngineState = { kind: 'loading' };
  /** 给界面看的临时提示（如“插播的录音打不开”） */
  notice: string | null = null;

  private deps: EngineDeps;
  private gapMs: number;
  private resumePoint: ResumePoint | null = null;
  /** 载入完成后要做什么：就绪待命，还是直接开播（老师在载入中就点了播放/重试） */
  private afterLoad: 'ready' | 'play' = 'ready';
  private gapEndsAt = 0;
  private gapTimer: unknown = null;
  /** 主音频：每次载入递增；audioReady / audioLoadFailed / mainEnded 只认当前代际 */
  private mainToken = 0;
  /** 已成功载入的主音频文件名（播完两遍时按它记“已出”） */
  private loadedName: string | null = null;
  /** 本题是否已经至少播过一遍（决定“文件被移走”时是继续还是跳到下一题） */
  private everPlayed = false;
  /** 插播音频代际：切换插播后旧音频的 ended/error 回调作废 */
  private insertToken = 0;

  constructor(deps: EngineDeps, questions: string[], gapSeconds: number) {
    this.deps = deps;
    this.gapMs = Math.max(0, Math.round(gapSeconds * 1000));
    this.questions = questions.slice();
    if (this.questions.length === 0) {
      this.state = { kind: 'done' };
    } else {
      this.startNext();
    }
  }

  /** 当前题在最新名单里的位置；不在名单里（文件被移走）时为 -1 */
  get currentIndex(): number {
    return this.currentName == null ? -1 : this.questions.indexOf(this.currentName);
  }

  /** 插播快照（界面用来显示“结束后接回哪里”） */
  get resume(): ResumePoint | null {
    return this.resumePoint;
  }

  /** 留白剩余毫秒：留白中取实时值；插播打断留白时取快照里的剩余值 */
  get gapRemainingMs(): number {
    if (this.state.kind === 'gap') {
      return Math.max(0, this.gapEndsAt - this.deps.now());
    }
    if (this.state.kind === 'inserting' && this.resumePoint?.kind === 'gap') {
      return this.resumePoint.remainingMs;
    }
    return 0;
  }

  setGapSeconds(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    this.gapMs = Math.max(0, Math.round(seconds * 1000));
    this.changed();
  }

  /**
   * 刷新题目列表。当前题、插播题、接回位置全部按文件名对齐；
   * 只有“还没开播的当前题被移走”或“已出完来了新题”才立刻选下一题。
   * “已出”记录不清空：文件只是暂时被移走时，放回来仍是已出，不会被重复出题。
   */
  refreshList(names: string[]): void {
    this.questions = names.slice();
    const st = this.state;
    const name = this.currentName;

    switch (st.kind) {
      case 'done':
        this.startNext();
        break;

      // 当前题还没进入播音：仍在名单里就原地保持；被移走则按“是否开播过”决定
      case 'loading':
      case 'ready':
      case 'error': {
        if (name != null && names.includes(name)) break; // 原名仍在，继续原流程
        if (this.everPlayed) {
          // 已开播：保留当前状态。ready/error 下已载入的主录音还能继续用；
          // loading 会自然失败进入 error，老师可放回同名文件后重试。
          break;
        }
        // 还没开播：按最新名单找第一道未出题
        this.startNext();
        break;
      }

      // 本题正在播/留白：文件被移走也继续用已载入的录音播完，
      // 播完两遍后 completeQuestion 会按实际播的文件名记“已出”，再选下一道未出题。
      case 'playing':
      case 'gap':
        break;

      // 插播中：插播音频已经载入，继续播完；接回快照不动。
      // 当前题的继续/跳转规则由上面的 playing/gap 快照决定，这里不打断插播。
      case 'inserting':
        break;
    }

    this.changed();
  }

  /** 主音频载入成功（token 不是当前代际就忽略） */
  audioReady(token?: number): void {
    if (token != null && token !== this.mainToken) return;
    if (this.state.kind !== 'loading') return;
    this.loadedName = this.currentName;
    if (this.afterLoad === 'play') this.startPass(1);
    else this.state = { kind: 'ready' };
    this.changed();
  }

  /** 主音频打不开（载入失败或播音中途出错）：停在本题，等老师换文件重试 */
  audioLoadFailed(message: string, token?: number): void {
    if (token != null && token !== this.mainToken) return;
    this.loadedName = null;
    const st = this.state;
    if (st.kind === 'loading') {
      this.state = { kind: 'error', message, autoPlayOnRetry: this.afterLoad === 'play' };
    } else if (st.kind === 'playing' || st.kind === 'gap') {
      this.clearGapTimer();
      this.state = { kind: 'error', message, autoPlayOnRetry: false };
    } else {
      return;
    }
    this.changed();
  }

  /** 老师点“播放本题” */
  pressPlay(): void {
    const st = this.state;
    if (st.kind === 'ready') {
      this.notice = null;
      this.startPass(1);
    } else if (st.kind === 'loading') {
      this.afterLoad = 'play'; // 载好即播
    } else {
      return;
    }
    this.changed();
  }

  /** 主音频一遍播完 */
  mainEnded(token?: number): void {
    if (token != null && token !== this.mainToken) return;
    const st = this.state;
    if (st.kind !== 'playing') return;
    if (st.pass === 1) this.beginGap(this.gapMs);
    else this.completeQuestion();
    this.changed();
  }

  /** 老师点某道已出题的“插播”（按文件名，不用会变的下标） */
  pressInsert(name: string): void {
    if (!this.questions.includes(name) || !this.asked.has(name)) return; // 只能插播名单里已出过的题
    const st = this.state;

    if (st.kind === 'inserting') {
      // 插播中另选/重播：切到新选的；接回位置不动，仍按第一次插播前算
      this.startInsert(name);
      return;
    }

    let resume: ResumePoint;
    switch (st.kind) {
      case 'ready':
        resume = { kind: 'ready' };
        break;
      case 'playing':
        this.deps.pauseMain();
        resume = { kind: 'replayPass', pass: st.pass };
        break;
      case 'gap': {
        const remainingMs = Math.max(0, this.gapEndsAt - this.deps.now());
        this.clearGapTimer();
        resume = { kind: 'gap', remainingMs };
        break;
      }
      case 'error':
        resume = { kind: 'error', message: st.message, autoPlayOnRetry: st.autoPlayOnRetry };
        break;
      case 'done':
        resume = { kind: 'done' };
        break;
      default:
        return; // loading 中不响应插播
    }

    this.resumePoint = resume;
    this.startInsert(name);
  }

  /** 插播一遍播完：接回原题（只认当前插播代际） */
  insertEnded(token?: number): void {
    if (token != null && token !== this.insertToken) return;
    if (this.state.kind !== 'inserting') return;
    this.insertToken += 1; // 先作废迟到事件，再停音频
    this.deps.stopInsert();
    this.resumeOriginal();
    this.changed();
  }

  /** 插播的录音打不开：提示一下，照样接回原题 */
  insertFailed(token?: number): void {
    if (token != null && token !== this.insertToken) return;
    if (this.state.kind !== 'inserting') return;
    this.insertToken += 1;
    this.deps.stopInsert();
    this.notice = '插播的录音打不开，已接回原题。';
    this.resumeOriginal();
    this.changed();
  }

  /** 老师换好文件后点“重试” */
  retry(): void {
    const st = this.state;
    if (st.kind !== 'error') return;
    this.notice = null;
    this.beginLoad(this.currentName, st.autoPlayOnRetry, true);
    this.changed();
  }

  /** 浏览器拦下程序播放（极少见）：回到待播，请老师再点一次 */
  playBlocked(token?: number): void {
    if (token != null && token !== this.mainToken) return;
    if (this.state.kind !== 'playing') return;
    this.notice = '浏览器拦下了自动播放，请再点一次「播放本题」。';
    this.state = { kind: 'ready' };
    this.changed();
  }

  // ---- 内部 ----

  /** 按最新名单选下一题：第一道未出过的题；没有就进入 done */
  private startNext(): void {
    const next = this.questions.find((n) => !this.asked.has(n)) ?? null;
    if (next == null) {
      this.currentName = null;
      this.loadedName = null;
      this.state = { kind: 'done' };
      return;
    }
    this.beginLoad(next, false, false);
  }

  /** 载入某个文件（name 为 null 时说明题目已不存在，直接进 done） */
  private beginLoad(name: string | null, autoPlay: boolean, cacheBust: boolean): void {
    this.clearGapTimer();
    this.afterLoad = autoPlay ? 'play' : 'ready';
    if (name == null) {
      this.currentName = null;
      this.loadedName = null;
      this.state = { kind: 'done' };
      return;
    }
    // 换题/重载：旧的主录音不再可用，旧回调作废
    this.mainToken += 1;
    this.loadedName = null;
    // 重载的是同一道题（如重试）时保留“已开播”事实，刷新时才不会误判为没开播
    if (name !== this.currentName) this.everPlayed = false;
    this.currentName = name;
    this.state = { kind: 'loading' };
    this.deps.loadMain(name, cacheBust, this.mainToken);
  }

  private startInsert(name: string): void {
    this.insertToken += 1;
    this.state = { kind: 'inserting', insertName: name };
    this.deps.playInsert(name, this.insertToken);
    this.changed();
  }

  private startPass(pass: Pass): void {
    this.everPlayed = true;
    this.state = { kind: 'playing', pass };
    this.deps.playMainFromStart(this.mainToken);
  }

  private beginGap(ms: number): void {
    this.clearGapTimer();
    this.gapEndsAt = this.deps.now() + ms;
    this.state = { kind: 'gap' };
    this.gapTimer = this.deps.setTimeout(() => {
      this.gapTimer = null;
      this.startPass(2);
      this.changed();
    }, ms);
  }

  /** 两遍都播完：给“实际播的那道题”（已载入的文件名）记“已出”，再选下一道未出题 */
  private completeQuestion(): void {
    const played = this.loadedName ?? this.currentName;
    if (played != null) this.asked.add(played);
    this.startNext();
  }

  private resumeOriginal(): void {
    const r = this.resumePoint;
    this.resumePoint = null;
    // 让任何迟到的旧插播回调失效
    this.insertToken += 1;

    switch (r?.kind) {
      case 'ready':
        // 原名仍在名单里，或本题已开播（已载入的录音还能用）→ 回到待播；
        // 否则（没开播且文件被移走）→ 按最新名单选第一道未出题
        if (this.keepCurrentOrNext()) this.state = { kind: 'ready' };
        break;
      case 'replayPass':
        this.startPass(r.pass); // 打断的是播音：从那一遍开头播（已载入的录音可继续）
        break;
      case 'gap':
        this.beginGap(r.remainingMs); // 打断的是留白：补完剩余时间
        break;
      case 'error':
        // 已开播过的题录音坏了，就停在原题等老师放回同名文件；
        // 没开播且文件被移走，则按最新名单选第一道未出题
        if (this.keepCurrentOrNext()) {
          this.state = { kind: 'error', message: r.message, autoPlayOnRetry: r.autoPlayOnRetry };
        }
        break;
      case 'done':
        this.startNext(); // 打断时已出完；若期间来了新题就接着出，否则保持 done
        break;
      default:
        this.state = { kind: 'ready' };
        break;
    }
  }

  /**
   * 接回时是否保留原题：原名仍在最新名单里，或本题已开播（已载入的录音还能继续用）。
   * 返回 false 时已按最新名单选好下一道未出题。
   */
  private keepCurrentOrNext(): boolean {
    const name = this.currentName;
    // 仍在名单里，或本题已开播过 → 留在原题（已载入的录音可继续播完，或停在原题等修复）
    if (name != null && this.questions.includes(name)) return true;
    if (this.everPlayed) return true;
    this.startNext();
    return false;
  }

  private clearGapTimer(): void {
    if (this.gapTimer !== null) {
      this.deps.clearTimeout(this.gapTimer);
      this.gapTimer = null;
    }
  }

  private changed(): void {
    this.deps.onChange();
  }
}
